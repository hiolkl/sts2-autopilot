using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Merchant;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Models;
using RandomForeseer.Common;
using RandomForeseer.OutOfCombat;
using RandomForeseer.OutOfCombat.Mirrors;

namespace STS2_MCP;

public static partial class McpMod
{
    private static string? merchantSequenceKey;
    private static Dictionary<string, object?>? merchantSequence;
    private static readonly MethodInfo merchantMemberwiseClone = typeof(object).GetMethod("MemberwiseClone", BindingFlags.Instance | BindingFlags.NonPublic)!;
    private static readonly JsonSerializerOptions merchantJson = new() { IncludeFields = true };

    private sealed class MerchantPreview
    {
        public required RunPredictionContext Context;
        public required MerchantInventory Inventory;
        public required List<RelicModel> Acquired;
        public int Gold;
        public int PotionCount;
        public string? StopReason;
    }

    private static MerchantPreview CloneMerchantPreview(MerchantPreview source)
    {
        var inventory = new MerchantInventory(source.Inventory.Player);
        foreach (var name in new[] { "_characterCardEntries", "_colorlessCardEntries", "_relicEntries", "_potionEntries" }) {
            var field = typeof(MerchantInventory).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!;
            var target = (System.Collections.IList)field.GetValue(inventory)!;
            foreach (var entry in (System.Collections.IEnumerable)field.GetValue(source.Inventory)!) target.Add(merchantMemberwiseClone.Invoke(entry, null));
        }
        if (source.Inventory.CardRemovalEntry is { } removal)
            typeof(MerchantInventory).GetProperty("CardRemovalEntry")!.SetValue(inventory, merchantMemberwiseClone.Invoke(removal, null));
        return new() { Context = source.Context.Clone(), Inventory = inventory, Acquired = source.Acquired.ToList(),
            Gold = source.Gold, PotionCount = source.PotionCount, StopReason = source.StopReason };
    }

    private static int MerchantPreviewPrice(MerchantPreview state, MerchantEntry entry)
    {
        decimal cost = HookMirrors.ModifyMerchantPrice(state.Context.RunState, state.Context.Player, entry, entry._cost);
        foreach (var relic in state.Acquired) cost = relic.ModifyMerchantPrice(state.Context.Player, entry, cost);
        return (int)cost;
    }

    private static Dictionary<string, object?> MerchantPreviewItem(MerchantPreview state, int slot)
    {
        var entry = state.Inventory.AllEntries.ElementAt(slot);
        var item = new Dictionary<string, object?> { ["index"] = slot, ["price"] = MerchantPreviewPrice(state, entry), ["is_stocked"] = entry.IsStocked };
        if (entry is MerchantCardEntry card) {
            item["category"] = "card";
            if (card.CreationResult?.Card is { } model) {
                var data = BuildCardInfo(model);
                foreach (var field in new[] { "id", "name", "type", "cost", "star_cost", "rarity", "description", "card_pool", "is_upgraded", "upgrades", "enchantments" })
                    item[field == "card_pool" ? field : "card_" + field] = data.GetValueOrDefault(field);
            }
            item["on_sale"] = card.IsOnSale;
        } else if (entry is MerchantRelicEntry relic) {
            item["category"] = "relic";
            if (relic.Model is { } model) { item["relic_id"] = model.Id.Entry; item["relic_name"] = SafeGetText(() => model.Title); item["relic_description"] = SafeGetText(() => model.DynamicDescription); }
        } else if (entry is MerchantPotionEntry potion) {
            item["category"] = "potion";
            if (potion.Model is { } model) { item["potion_id"] = model.Id.Entry; item["potion_name"] = SafeGetText(() => model.Title); item["potion_description"] = SafeGetText(() => model.DynamicDescription); }
        } else item["category"] = "card_removal";
        return item;
    }

    private static string MerchantPreviewKey(MerchantPreview state) => JsonSerializer.Serialize(new object?[] {
        state.Gold, state.PotionCount, state.StopReason,
        state.Context.Rng.Shops.ToSerializable(), state.Context.Rng.Rewards.ToSerializable(), state.Context.SharedRng.Niche.ToSerializable(),
        state.Context.RelicGrabBag.ToSerializable(), state.Context.CardRarityOdds.CurrentValue, state.Context.PotionRewardOdds.CurrentValue,
        state.Context.Deck.Cards.Select(card => card.Preview.ToSerializable()).ToArray(), state.Acquired.Select(relic => relic.Id.Entry).ToArray(),
        state.Inventory.AllEntries.Select((entry, slot) => entry.IsStocked ? MerchantPreviewItem(state, slot) : new() { ["index"] = slot, ["is_stocked"] = false }).ToArray()
    }, merchantJson);

    private static string MerchantRandomKey(MerchantPreview state) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
        JsonSerializer.Serialize(new object?[] {state.Context.Rng.Shops.ToSerializable(),state.Context.Rng.Rewards.ToSerializable(),
            state.Context.SharedRng.Niche.ToSerializable(),state.Context.RelicGrabBag.ToSerializable(),
            state.Context.CardRarityOdds.CurrentValue,state.Context.PotionRewardOdds.CurrentValue},merchantJson))));

    private static bool MerchantHookChanged(AbstractModel model, string method) => model.GetType().GetMethods()
        .Any(info => info.Name == method && info.GetBaseDefinition().DeclaringType != info.DeclaringType);

    private static MerchantSequencePlanner.Transition<MerchantPreview, Dictionary<string, object?>> PreviewMerchantPurchase(MerchantPreview source, int slot)
    {
        var state = CloneMerchantPreview(source);
        var randomBefore = MerchantRandomKey(state);
        var entry = state.Inventory.AllEntries.ElementAt(slot);
        var item = MerchantPreviewItem(state, slot);
        var price = MerchantPreviewPrice(state, entry);
        if (!entry.IsStocked || price < 0 || price > state.Gold) throw new InvalidOperationException("Unavailable merchant purchase.");
        var before = state.Gold;
        state.Gold -= price;
        var player = state.Context.Player;
        var listeners = player.RunState.IterateHookListeners(null).Concat(state.Acquired).ToArray();
        string? stop = listeners.Any(model => MerchantHookChanged(model, "AfterItemPurchased")) ? "purchase_hook_not_simulated" : null;
        if (entry is MerchantCardRemovalEntry) stop = "card_removal_target_required";
        if (entry is MerchantCardEntry card && card.CreationResult?.Card is { } boughtCard) {
            if (listeners.Any(model => new[] { "TryModifyCardBeingAddedToDeck", "TryModifyCardBeingAddedToDeckLate", "ShouldAddToDeck", "AfterCardChangedPiles" }
                .Any(method => MerchantHookChanged(model, method)))) stop = "card_acquisition_hook_not_simulated";
            state.Context.Deck.Add(PredictedCard.FromGenerated(boughtCard));
        }
        if (entry is MerchantPotionEntry) state.PotionCount++;
        if (entry is MerchantRelicEntry relic && relic.Model is { } boughtRelic) {
            // 适配 RandomForeseer 0.16.1：直接克隆可变遗物实例并绑定持有者
            var acquired = boughtRelic.IsMutable
                ? (RelicModel)boughtRelic.ClonePreservingMutability()
                : boughtRelic.ToMutable();
            acquired.Owner = player;
            state.Acquired.Add(acquired);
            if (acquired.HasUponPickupEffect || MerchantHookChanged(acquired, "AfterObtained")
                || new[] { "ModifyMerchantCardPool", "ModifyMerchantCardRarity", "ModifyMerchantCardCreationResults" }.Any(method => MerchantHookChanged(acquired, method)))
                stop = "relic_acquisition_not_simulated";
        }
        if (stop == null) {
            var refill = HookMirrors.ShouldRefillMerchantEntry(player.RunState, entry, player)
                || state.Acquired.Any(relic => relic.ShouldRefillMerchantEntry(entry, player));
            MerchantRestockOracle.Result? result = refill ? MerchantRestockOracle.Predict(state.Context, entry, state.Inventory) : null;
            if (entry is MerchantCardEntry cardEntry) {
                typeof(MerchantCardEntry).GetProperty("CreationResult")!.SetValue(cardEntry, result?.Model is CardModel nextCard ? new CardCreationResult(nextCard) : null);
                typeof(MerchantCardEntry).GetProperty("IsOnSale")!.SetValue(cardEntry, false);
            } else if (entry is MerchantRelicEntry relicEntry) {
                RelicModel? nextRelicModel = null;
                if (result?.Model is RelicModel nextRelic) {
                    nextRelicModel = nextRelic.IsMutable
                        ? (RelicModel)nextRelic.ClonePreservingMutability()
                        : nextRelic.ToMutable();
                    nextRelicModel.Owner = player;
                }
                typeof(MerchantRelicEntry).GetProperty("Model")!.SetValue(relicEntry, nextRelicModel);
            } else if (entry is MerchantPotionEntry potionEntry) {
                PotionModel? nextPotionModel = null;
                if (result?.Model is PotionModel nextPotion) {
                    nextPotionModel = nextPotion.IsMutable
                        ? (PotionModel)nextPotion.ClonePreservingMutability()
                        : nextPotion.ToMutable();
                    nextPotionModel.Owner = player;
                }
                typeof(MerchantPotionEntry).GetProperty("Model")!.SetValue(potionEntry, nextPotionModel);
            }
            if (result != null) entry._cost = result.RawCost;
        }
        state.StopReason = stop;
        var step = new Dictionary<string, object?> { ["slot"] = slot, ["item"] = item, ["price"] = price,
            ["gold_before"] = before, ["gold_after"] = stop == null ? state.Gold : null,
            ["rng_before"] = randomBefore, ["rng_after"] = stop == null ? MerchantRandomKey(state) : null,
            ["stock_after"] = stop == null && entry.IsStocked ? MerchantPreviewItem(state, slot) : null,
            ["stock_after_known"] = stop == null };
        return new(state, step, stop);
    }

    private static Dictionary<string, object?>? ReadMerchantSequence(MerchantInventory inventory)
    {
        try {
            // 使用原预测开关和真实补货Hook；没有补货的商店沿用普通购买计划。
            if (!inventory.AllEntries.Any(entry => HookMirrors.ShouldRefillMerchantEntry(inventory.Player.RunState,entry,inventory.Player))) return null;
            var initial = new MerchantPreview { Context = new(inventory.Player), Inventory = inventory, Acquired = new(),
                Gold = inventory.Player.Gold, PotionCount = inventory.Player.Potions.Count() };
            var randomKey = MerchantRandomKey(initial);
            if (!inventory.AllEntries.Any(entry => entry.IsStocked && entry.EnoughGold && MerchantRestockOracle.GetHoverTips(entry).Count > 0))
                return new() { ["status"] = "unavailable", ["reason"] = "prediction_disabled_or_no_affordable_restock",
                    ["source"] = "RandomForeseer.MerchantRestockPrediction", ["current_rng_key"] = randomKey };
            var root = MerchantPreviewKey(initial) + RuntimeHelpers.GetHashCode(inventory)
                + JsonSerializer.Serialize(RandomForeseer.Data.ModData.Settings, merchantJson)
                + JsonSerializer.Serialize(inventory.Player.Relics.Select(relic => relic.ToSerializable()).ToArray(), merchantJson);
            var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root)));
            if (key == merchantSequenceKey) return merchantSequence;
            var result = MerchantSequencePlanner.Search(initial,
                state => state.Inventory.AllEntries.Select((entry, slot) => (entry, slot)).Where(pair => pair.entry.IsStocked
                    && MerchantPreviewPrice(state, pair.entry) >= 0 && MerchantPreviewPrice(state, pair.entry) <= state.Gold
                    && (pair.entry is not MerchantCardRemovalEntry || state.Context.Deck.Cards.Any(card => card.Preview.IsRemovable))
                    && (pair.entry is not MerchantPotionEntry || state.PotionCount < state.Context.Player.PotionSlots.Count))
                    .Select(pair => pair.slot).ToArray(), PreviewMerchantPurchase, MerchantPreviewKey);
            var definitions = new Dictionary<string, object>();
            var definitionRefs = new Dictionary<string, string>();
            string Define(object item) {
                var json = JsonSerializer.Serialize(item, merchantJson);
                if (definitionRefs.TryGetValue(json, out var existing)) return existing;
                var reference = "m" + definitions.Count;
                definitionRefs[json] = reference;
                definitions[reference] = item; return reference;
            }
            var plans = result.Plans.Select((plan, index) => new { index, steps = plan.Steps.Select(step => new {
                slot = step["slot"], item_ref = Define(step["item"]!), price = step["price"], gold_before = step["gold_before"], gold_after = step["gold_after"],
                rng_before = step["rng_before"], rng_after = step["rng_after"],
                stock_after_ref = step["stock_after"] is { } stock ? Define(stock) : null, stock_after_known = step["stock_after_known"]
            }).ToArray(), terminal = plan.StopReason == null ? "leave" : "reassess", stop_reason = plan.StopReason }).ToArray();
            merchantSequenceKey = key;
            return merchantSequence = new() { ["status"] = "ready", ["source"] = "RandomForeseer.MerchantRestockPrediction",
                ["state_key"] = key, ["current_rng_key"] = randomKey, ["coverage"] = result.Exhaustive ? "exhaustive" : "bounded", ["failed_branches"] = result.Failed,
                ["max_steps"] = MerchantSequencePlanner.DefaultMaxSteps, ["max_plans"] = MerchantSequencePlanner.DefaultMaxPlans,
                ["budget_ms"] = MerchantSequencePlanner.DefaultBudgetMs, ["plans"] = plans, ["items"] = definitions };
        } catch (Exception error) {
            return new() { ["status"] = "unavailable", ["reason"] = error.GetType().Name, ["source"] = "RandomForeseer.MerchantRestockPrediction" };
        }
    }
}
