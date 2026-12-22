using System;
using System.Collections.Generic;
using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Merchant;
using MegaCrit.Sts2.Core.Factories;
using MegaCrit.Sts2.Core.HoverTips;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Rooms;
using MegaCrit.Sts2.Core.Runs;
using RandomForeseer.Common;
using RandomForeseer.HoverTips;
using RandomForeseer.Data;
using RandomForeseer.OutOfCombat.Mirrors;

using RandomForeseer.OutOfCombat;

#if STS2_MCP_MERCHANT_PREDICTION
namespace STS2_MCP;
internal static class MerchantRestockOracle
#else
namespace RandomForeseer.OutOfCombat;
internal static class MerchantRestockPrediction
#endif
{
    public static IReadOnlyList<IHoverTip> GetHoverTips(MerchantEntry entry)
    {
        var settings = ModData.Settings;
        if (!settings.IsPredictionEnabled || !settings.MerchantRestockPredictionEnabled ||
            entry is not { IsStocked: true, EnoughGold: true } ||
            entry._player is not { RunState.CurrentRoom: MerchantRoom room } player ||
            RunManager.Instance.MerchantSynchronizer.GetInventoryFor(player) is not { } inventory ||
            !HookMirrors.ShouldRefillMerchantEntry(player.RunState, entry, player))
        {
            return [];
        }

        var context = new RunPredictionContext(player);
        var result = Predict(context, entry, inventory);
        return [CreateTextTip(result.Model switch {
            CardModel card => card.Title,
            RelicModel relic => relic.Title.GetFormattedText(),
            PotionModel potion => potion.Title.GetFormattedText(),
            _ => throw new InvalidOperationException("Unsupported merchant prediction model.")
        }, result.Cost), result.Model switch {
            CardModel card => PredictionHoverTipFactory.Card(card),
            RelicModel relic => PredictionHoverTipFactory.Relic(relic),
            PotionModel potion => PredictionHoverTipFactory.Potion(potion),
            _ => throw new InvalidOperationException("Unsupported merchant prediction model.")
        }];
    }

    internal sealed record Result(AbstractModel Model, int RawCost, int Cost);

    internal static Result Predict(RunPredictionContext context, MerchantEntry entry, MerchantInventory inventory) => entry switch {
        MerchantCardEntry card => PredictCard(context, card, inventory),
        MerchantPotionEntry potion => PredictPotion(context, potion, inventory),
        MerchantRelicEntry relic => PredictRelic(context, relic, inventory),
        _ => throw new InvalidOperationException("Unsupported merchant entry.")
    };

    private static Result PredictCard(
        RunPredictionContext context,
        MerchantCardEntry entry,
        MerchantInventory inventory)
    {
        var player = context.Player;
        var blacklist = inventory.CardEntries
            .Select(other => other.CreationResult?.Card.CanonicalInstance)
            .OfType<CardModel>()
            .ToHashSet();

        var options = entry._cardPool.Except(blacklist);
        options = HookMirrors.ModifyMerchantCardPool(player.RunState, player, options);
        options = options.Where(card => card.Rarity != CardRarity.Basic);
        options = options.Where(card => card.IsAllowedInRun(player.RunState));

        var filteredOptions = options.ToArray();

        IEnumerable<CardModel> candidates;
        if (entry._cardType is { } cardType)
        {
            var cardRarity = context.CardRarityOdds.RollWithoutChangingFutureOdds(CardRarityOddsType.Shop);
            cardRarity = HookMirrors.ModifyMerchantCardRarity(player.RunState, player, cardRarity);
            cardRarity = CardFactory.GetNextAllowedRarity(
                cardRarity,
                rarity => filteredOptions.Any(card => card.Rarity == rarity && card.Type == cardType));
            if (cardRarity == CardRarity.None)
            {
                throw new InvalidOperationException(
                    $"Could not predict a merchant card rarity for type {cardType}.");
            }

            candidates = filteredOptions.Where(card => card.Rarity == cardRarity && card.Type == cardType);
        }
        else if (entry._cardRarity is { } cardRarity)
        {
            cardRarity = HookMirrors.ModifyMerchantCardRarity(player.RunState, player, cardRarity);
            candidates = filteredOptions.Where(card => card.Rarity == cardRarity);
        }
        else
        {
            throw new InvalidOperationException("Merchant card entry has neither a card type nor a card rarity.");
        }

        var canonicalCard = context.Rng.Shops.NextItem(candidates)
            ?? throw new InvalidOperationException("Could not predict a merchant restock card.");
        var result = new CardCreationResult(CardPreviewUtils.CreateCard(canonicalCard, player));

        // Mirrors CardFactory.CreateForMerchant. Vanilla always consumes this Rewards roll even though its
        // -999999999 base chance normally prevents a merchant card from being upgraded by this roll.
        CardRewardPrediction.RollForUpgrade(player, result.Card, -999999999m, context.Rng.Rewards);
        HookMirrors.ModifyMerchantCardCreationResults(context, [result]);

        var cost = MerchantCardEntry.GetCost(result.Card);
        cost = Mathf.RoundToInt(cost * context.Rng.Shops.NextFloat(0.95f, 1.05f));
        var rawCost = cost;
        cost = (int)HookMirrors.ModifyMerchantPrice(context.RunState, player, entry, cost);

        return new(result.Card, rawCost, cost);
    }

    private static Result PredictPotion(
        RunPredictionContext context,
        MerchantPotionEntry entry,
        MerchantInventory inventory)
    {
        _ = inventory;

        // Mirrors MerchantPotionEntry.RestockAfterPurchase. Vanilla computes a current-inventory blacklist but
        // accidentally passes an empty blacklist to FillSlot, so duplicate potions remain possible.
        var potion = PotionFactory.CreateRandomPotionOutOfCombat(context.Player, context.Rng.Shops, []);

        var cost = MerchantPotionEntry.GetCost(potion.Rarity);
        cost = (int)Mathf.Round(cost * context.Rng.Shops.NextFloat(0.95f, 1.05f));
        var rawCost = cost;
        cost = (int)HookMirrors.ModifyMerchantPrice(context.RunState, context.Player, entry, cost);

        return new(potion, rawCost, cost);
    }

    private static Result PredictRelic(
        RunPredictionContext context,
        MerchantRelicEntry entry,
        MerchantInventory inventory)
    {
        var player = context.Player;
        // 适配 RandomForeseer 0.16.1：PredictionUtils.CreateRelic 已移除，改为直接克隆可变遗物实例并绑定持有者
        var obtainedRelic = entry.Model!.IsMutable
            ? (RelicModel)entry.Model.ClonePreservingMutability()
            : entry.Model.ToMutable();
        obtainedRelic.Owner = player;
        RelicPickupPrediction.FastForwardRelicPickup(context, obtainedRelic);

        var rarity = RelicFactory.RollRarity(context.Rng.Rewards);
        var blacklist = inventory.RelicEntries
            .Select(other => other.Model?.CanonicalInstance)
            .OfType<RelicModel>()
            .ToHashSet();

        var relic = context.RelicGrabBag.PullFromBack(
            rarity,
            relic => !blacklist.Contains(relic) && relic.IsAllowedInShops,
            context.RunState) ?? RelicFactory.FallbackRelic;

        var cost = (int)Math.Round(relic.MerchantCost * context.Rng.Shops.NextFloat(0.85f, 1.15f));
        var rawCost = cost;
        cost = (int)HookMirrors.ModifyMerchantPrice(context.RunState, player, entry, cost);
        cost = (int)obtainedRelic.ModifyMerchantPrice(player, entry, cost);

        return new(relic, rawCost, cost);
    }

    private static IHoverTip CreateTextTip(string modelName, int cost)
    {
        return PredictionHoverTipFactory.Text("merchant_restock", description =>
        {
            description.Add("Model", modelName);
            description.Add("Cost", cost);
        });
    }
}
