using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Godot;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Entities.Relics;
using MegaCrit.Sts2.Core.Events;
using MegaCrit.Sts2.Core.Extensions;
using MegaCrit.Sts2.Core.HoverTips;
using MegaCrit.Sts2.Core.Localization;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Models.CardPools;
using MegaCrit.Sts2.Core.Models.Events;
using MegaCrit.Sts2.Core.Models.Relics;
using MegaCrit.Sts2.Core.Random;
using MegaCrit.Sts2.Core.Runs;
using RandomForeseer.Common;
using RandomForeseer.OutOfCombat;

namespace STS2_MCP;

public static partial class McpMod
{
    private static readonly HashSet<string> AncientRngPickupIds = new(StringComparer.Ordinal)
    {
        "DUSTY_TOME", "BEAUTIFUL_BRACELET", "PHIAL_HOLSTER",
        "ALCHEMICAL_COFFER", "SAND_CASTLE", "DISTINGUISHED_CAPE",
        // These Ancient choices reveal a transform result only after the
        // target is selected in vanilla UI.  Export the source/result pairs
        // at the parent page as well, so the decision layer can evaluate the
        // actual consequences before committing the Ancient choice.
        "NEW_LEAF", "PANDORAS_BOX",
        // Neow's Bones uses two native streams: PlayerRng.Rewards for the
        // offered relics and RunState.Rng.Niche for the generated curse.
        "NEOWS_BONES",
    };

    private static bool TryGetAncientRngOracle(Player player, RelicModel relic,
        out string source, out object? rng, out int capacityDelta, out string? unavailableReason)
    {
        source = string.Empty;
        rng = null;
        capacityDelta = 0;
        unavailableReason = null;
        var relicId = SafeGetText(() => relic.Id.Entry)?.ToUpperInvariant() ?? string.Empty;
        if (!AncientRngPickupIds.Contains(relicId))
        {
            unavailableReason = "ORACLE_RESULT_NOT_AVAILABLE";
            return false;
        }
        switch (relicId)
        {
            case "DUSTY_TOME":
                source = "PlayerRng.Rewards";
                rng = player.PlayerRng.Rewards;
                break;
            case "PHIAL_HOLSTER":
                source = "CombatPotionGeneration";
                rng = player.RunState.Rng.CombatPotionGeneration;
                capacityDelta = 1;
                break;
            case "ALCHEMICAL_COFFER":
                source = "CombatPotionGeneration";
                rng = player.RunState.Rng.CombatPotionGeneration;
                capacityDelta = 4;
                break;
            case "NEOWS_BONES":
                source = "PlayerRng.Rewards + RunState.Rng.Niche";
                rng = player.PlayerRng.Rewards;
                break;
            case "NEW_LEAF":
            case "PANDORAS_BOX":
                source = "PlayerRng.Transformations";
                rng = player.PlayerRng.Transformations;
                break;
            default:
                source = "RunState.Rng.Niche";
                rng = player.RunState.Rng.Niche;
                break;
        }
        if (rng == null)
            unavailableReason = "ORACLE_SOURCE_UNSAFE";
        return rng != null;
    }

    private static string? NeowsBonesOracleFingerprint(Player player, object? rewardsRng)
    {
        // Do not reproduce either RNG algorithm here.  Hash the exact native
        // pre-invocation serializations used by NeowsBones.AfterObtained and
        // RandomForeseer.PredictNeowsBonesTips, preserving both stream inputs.
        try
        {
            return NativeDualStreamFingerprint(rewardsRng, player.RunState.Rng.Niche);
        }
        catch { return null; }
    }

    private static string? NativeDualStreamFingerprint(object? rewardsRng, object? nicheRng)
    {
        try
        {
            var rewards = rewardsRng?.GetType()
                .GetMethod("ToSerializable", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                ?.Invoke(rewardsRng, null)?.ToString();
            var niche = nicheRng?.GetType()
                .GetMethod("ToSerializable", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
                ?.Invoke(nicheRng, null)?.ToString();
            if (string.IsNullOrWhiteSpace(rewards) || string.IsNullOrWhiteSpace(niche))
                return null;
            var bytes = Encoding.UTF8.GetBytes("PlayerRng.Rewards=" + rewards +
                "\nRunState.Rng.Niche=" + niche);
            return Convert.ToHexString(SHA256.HashData(bytes));
        }
        catch { return null; }
    }

    private static string? OracleFingerprint(object? rng)
    {
        try
        {
            var serializable = rng?.GetType().GetMethod("ToSerializable", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)?.Invoke(rng, null);
            if (serializable == null) return null;
            var bytes = Encoding.UTF8.GetBytes(serializable.ToString() ?? string.Empty);
            return Convert.ToHexString(SHA256.HashData(bytes));
        }
        catch { return null; }
    }

    private static Dictionary<string, object?>? BuildAncientRngFacts(
        Player player, RelicModel relic, string optionTextKey,
        List<Dictionary<string, object?>> structured)
    {
        if (!TryGetAncientRngOracle(player, relic, out var stream, out var rng,
                                    out var capacityDelta, out var unavailableReason))
            return new Dictionary<string, object?>
            {
                ["PredictionExact"] = false, ["FactStatus"] = "UNAVAILABLE",
                ["UnresolvedReason"] = unavailableReason ?? "ORACLE_RESULT_NOT_AVAILABLE",
                ["EvidenceSource"] = "RandomForeseer",
            };

        var relicId = SafeGetText(() => relic.Id.Entry)?.ToUpperInvariant() ?? string.Empty;

        // 新叶（仅选 1 张，每张候选独立使用变换流起点）与潘多拉魔盒（按牌组顺序连续变换）
        // 在本体均消耗 PlayerRng.Transformations。
        if (relicId is "NEW_LEAF" or "PANDORAS_BOX")
        {
            if (player.RunState is not RunState runState || rng is not Rng transformRng)
                return new Dictionary<string, object?>
                {
                    ["PredictionExact"] = false, ["FactStatus"] = "PARTIAL",
                    ["EvidenceSource"] = "RandomForeseer",
                    ["UnresolvedReason"] = "RUN_STATE_IDENTITY_UNAVAILABLE",
                };
            var sourceCards = PileType.Deck.GetPile(player).Cards
                .Where(card => card.Type != CardType.Quest
                               && card.IsTransformable
                               && (relicId != "PANDORAS_BOX"
                                   || (card.IsBasicStrikeOrDefend && card.IsRemovable)))
                .ToList();
            var pairs = new List<Dictionary<string, object?>>();
            var batchRng = transformRng.Clone();
            foreach (var source in sourceCards)
            {
                if (!TryGetMasterDeckCardInstanceId(runState, source, out var sourceInstanceId))
                    continue;
                CardModel replacement;
                try
                {
                    var cardRng = relicId == "NEW_LEAF" ? transformRng.Clone() : batchRng;
                    replacement = TransformPrediction.PredictResult(source, cardRng, isInCombat: false);
                }
                catch
                {
                    return new Dictionary<string, object?>
                    {
                        ["PredictionExact"] = false, ["FactStatus"] = "PARTIAL",
                        ["EvidenceSource"] = "RandomForeseer",
                        ["UnresolvedReason"] = "TRANSFORM_RESULT_PREDICTION_FAILED",
                    };
                }
                var snapshot = SerializeCardRewardSnapshot(replacement, optionTextKey);
                pairs.Add(new Dictionary<string, object?>
                {
                    ["SourceCardInstanceId"] = sourceInstanceId,
                    ["SourceCanonicalCardId"] = SafeGetText(() => source.Id.Entry),
                    ["SourceCardName"] = SafeGetText(() => source.Title),
                    ["TransformResultSnapshot"] = snapshot,
                    ["TransformSelectionOrder"] = pairs.Count,
                });
            }
            var fingerprint = OracleFingerprint(transformRng);
            var pairExact = sourceCards.Count > 0 && pairs.Count == sourceCards.Count
                        && !string.IsNullOrWhiteSpace(fingerprint);
            return new Dictionary<string, object?>
            {
                ["AncientId"] = null,
                ["SourceOptionTextKey"] = optionTextKey,
                ["RelicId"] = relicId,
                ["PredictionExact"] = pairExact,
                ["FactStatus"] = pairExact ? "EXACT" : "PARTIAL",
                ["PredictionProvenance"] = "RandomForeseer.PredictionUtils.PredictTransformResult",
                ["OracleSource"] = "RANDOM_FORESEER",
                ["OracleMethod"] = "PredictionUtils.PredictTransformResult",
                ["RngSource"] = stream,
                ["OracleFingerprint"] = fingerprint,
                ["RngStateFingerprint"] = fingerprint,
                ["PredictionMutatesLiveRng"] = false,
                ["PredictionMutatesLiveRunState"] = false,
                ["TransformPairs"] = pairs,
                ["Results"] = pairs.Select(pair => pair["TransformResultSnapshot"]).ToList(),
                ["ConcreteEffects"] = pairs,
                ["ConcreteEffectCount"] = pairs.Count,
                ["SourceTargetPairingAvailable"] = pairExact,
                ["PairingStatus"] = pairExact ? "SourceCardInstanceBound" : "ExplicitUnresolved",
                ["UnresolvedReason"] = pairExact ? null : "TRANSFORM_SOURCE_RESULT_PAIR_INCOMPLETE",
            };
        }
        var results = new List<Dictionary<string, object?>>();
        var curseResults = new List<Dictionary<string, object?>>();
        foreach (var entry in structured)
        {
            var predictionType = entry.TryGetValue("PredictionType", out var rawType)
                ? rawType?.ToString() : null;
            if (string.Equals(predictionType, "PotionResult", StringComparison.Ordinal))
            {
                if (entry.TryGetValue("PotionId", out var potionId) && !string.IsNullOrWhiteSpace(potionId?.ToString()))
                    results.Add(new Dictionary<string, object?>
                    {
                        ["PredictionType"] = "PotionResult",
                        ["PotionId"] = potionId,
                    });
                continue;
            }
            if (string.Equals(predictionType, "CardResult", StringComparison.Ordinal))
            {
                var card = entry.TryGetValue("Card", out var rawCard) && rawCard is Dictionary<string, object?> cardMap
                    ? cardMap : null;
                var cardId = entry.TryGetValue("CardId", out var rawCardId) ? rawCardId?.ToString() : null;
                if (string.IsNullOrWhiteSpace(cardId) && card != null && card.TryGetValue("id", out var nestedId))
                    cardId = nestedId?.ToString();
                if (!string.IsNullOrWhiteSpace(cardId))
                {
                    var fact = new Dictionary<string, object?>
                    {
                        ["PredictionType"] = "CardResult", ["CardId"] = cardId,
                    };
                    if (card != null)
                    {
                        var snapshot = new Dictionary<string, object?>
                        {
                            ["CanonicalCardId"] = cardId,
                            ["RuntimeCardId"] = card.TryGetValue("RuntimeCardId", out var runtime) ? runtime : cardId,
                            ["Name"] = card.TryGetValue("name", out var name) ? name : null,
                            ["CardType"] = card.TryGetValue("type", out var type) ? type : null,
                            ["Cost"] = card.TryGetValue("cost", out var cost) ? cost : null,
                            ["UpgradeState"] = new Dictionary<string, object?>
                            {
                                ["IsUpgraded"] = card.TryGetValue("is_upgraded", out var upgraded) && upgraded is bool b && b,
                                ["UpgradeLevel"] = card.TryGetValue("is_upgraded", out var upgraded2) && upgraded2 is bool b2 && b2 ? 1 : 0,
                            },
                            ["Enchantments"] = card.TryGetValue("enchantments", out var enchants) ? enchants : new List<object?>(),
                            ["CardPool"] = card.TryGetValue("card_pool", out var pool) ? pool : null,
                            ["Description"] = card.TryGetValue("description", out var description) ? description : null,
                            ["SourceOptionId"] = optionTextKey,
                        };
                        fact["CardSnapshot"] = snapshot;
                    }
                    results.Add(fact);
                    if (relicId == "NEOWS_BONES" && fact.ContainsKey("CardSnapshot"))
                        curseResults.Add(fact);
                }
                continue;
            }
            if (string.Equals(predictionType, "RelicResult", StringComparison.Ordinal)
                && entry.TryGetValue("RelicId", out var predictedRelic)
                && !string.IsNullOrWhiteSpace(predictedRelic?.ToString()))
            {
                results.Add(new Dictionary<string, object?>
                {
                    ["PredictionType"] = "RelicResult",
                    ["RelicId"] = predictedRelic,
                    ["SequenceIndex"] = entry.GetValueOrDefault("SequenceIndex"),
                });
            }
        }

        var expected = relicId switch
        {
            "PHIAL_HOLSTER" => 2,
            "ALCHEMICAL_COFFER" => 4,
            "DISTINGUISHED_CAPE" => 5,
            _ => 0,
        };
        var exact = false;
        string reason;
        if (relicId is "PHIAL_HOLSTER" or "ALCHEMICAL_COFFER")
        {
            exact = results.Count == expected && results.All(x => x.ContainsKey("PotionId"));
            reason = exact ? string.Empty : "ORACLE_RESULT_PARTIAL";
        }
        else if (relicId == "DISTINGUISHED_CAPE")
        {
            exact = results.Count == expected && results.All(x => x.ContainsKey("CardSnapshot"));
            reason = exact ? string.Empty : "GENERATED_SNAPSHOT_INCOMPLETE";
        }
        else if (relicId == "NEOWS_BONES")
        {
            var relicCount = results.Count(x => string.Equals(x.GetValueOrDefault("PredictionType")?.ToString(), "RelicResult", StringComparison.Ordinal));
            var curseCount = curseResults.Count;
            exact = relicCount == 2 && curseCount == 1
                && curseResults.All(x => x.ContainsKey("CardSnapshot"));
            reason = exact ? string.Empty : "NEOWS_BONES_RESULT_PARTIAL";
        }
        else if (relicId == "BEAUTIFUL_BRACELET" || relicId == "SAND_CASTLE")
        {
            exact = false;
            reason = "TARGET_INSTANCE_UNRESOLVED";
        }
        else
        {
            exact = false;
            reason = "ORACLE_RESULT_NOT_AVAILABLE";
        }
        if (exact && capacityDelta > 0)
        {
            var slots = player.PotionSlots.Select((potion, index) => (potion, index)).ToList();
            var capacity = player.MaxPotionCount + capacityDelta;
            var free = Enumerable.Range(0, capacity)
                .Where(index => index >= slots.Count || slots[index].potion == null)
                .ToList();
            if (free.Count < expected)
            {
                exact = false;
                reason = "ORACLE_RESULT_PARTIAL";
            }
            else
            {
                for (var i = 0; i < results.Count; i++)
                {
                    // AlchemicalCoffer.cs passes originalSlotCount + i to
                    // TryToProcure, while PhialHolster.cs uses the normal
                    // first-free-slot path. Preserve that source distinction
                    // so the exact payload cannot reorder generated potions.
                    results[i]["DestinationSlot"] = relicId == "ALCHEMICAL_COFFER"
                        ? player.MaxPotionCount + i
                        : free[i];
                }
            }
        }
        var oracleFingerprint = relicId == "NEOWS_BONES"
            ? NeowsBonesOracleFingerprint(player, rng)
            : OracleFingerprint(rng);
        if (string.IsNullOrWhiteSpace(oracleFingerprint))
        {
            exact = false;
            reason = "ORACLE_FINGERPRINT_UNAVAILABLE";
        }
        return new Dictionary<string, object?>
        {
            ["AncientId"] = null,
            ["SourceOptionTextKey"] = optionTextKey,
            ["RelicId"] = relicId,
            ["PredictionExact"] = exact,
            ["FactStatus"] = exact ? "EXACT" : "PARTIAL",
            ["PredictionProvenance"] = "RandomForeseer.RelicPickupPrediction.GetHoverTips",
            ["OracleSource"] = "RANDOM_FORESEER",
            ["OracleMethod"] = "RelicPickupPrediction.GetHoverTips",
            ["RngSource"] = stream,
            ["OracleFingerprint"] = oracleFingerprint,
            ["RngStateFingerprint"] = oracleFingerprint,
            ["PredictionMutatesLiveRng"] = false,
            ["PredictionMutatesLiveRunState"] = false,
            ["Results"] = results,
            ["ConcreteEffects"] = results,
            ["ConcreteEffectCount"] = results.Count,
            ["CurseResults"] = curseResults,
            ["CurseResultCount"] = curseResults.Count,
            ["MaxPotionCountDelta"] = capacityDelta > 0 ? capacityDelta : null,
            ["UnresolvedReason"] = exact ? null : reason,
        };
    }

    /// <summary>
    /// Predicts what choosing an event option will yield (RandomForeseer) and, for
    /// Both are RNG-cloned
    /// predictions that never advance the real game RNG.
    /// </summary>
    private static void AddEventOptionPrediction(Dictionary<string, object?> optData, EventModel eventModel, EventOption opt, string? pageToken = null)
    {
        try
        {
            // RandomForeseer changed this API between workshop versions.  Use
            // reflection here so an unavailable optional prediction method
            // cannot break the entire MCP state endpoint (especially Neow).
            var type = Type.GetType("RandomForeseer.OutOfCombat.EventOptionPrediction, RandomForeseer")
                ?? AppDomain.CurrentDomain.GetAssemblies()
                    .Select(a => a.GetType("RandomForeseer.OutOfCombat.EventOptionPrediction", throwOnError: false))
                    .FirstOrDefault(t => t != null);
            // RandomForeseer 的实际接口是 GetHoverTips(EventOption)。
            // 旧代码按 (EventModel, EventOption) 调用，会在每次涅奥/事件
            // 状态导出时触发 Parameter count mismatch，导致预测字段始终为空。
            var method = type?.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                .FirstOrDefault(m => m.Name == "GetHoverTips"
                    && m.GetParameters().Length == 1
                    && typeof(EventOption).IsAssignableFrom(m.GetParameters()[0].ParameterType));
            if (method == null) return;

            // RandomForeseer normally fills this table from its Harmony patch on
            // EventModel.SetEventState. MCP can nevertheless see the same option
            // through the UI before that patch has run (or when another mod
            // materializes the option list), so register the association here too.
            // Without it GetHoverTips returns an empty list silently.
            var mapType = type?.Assembly.GetType(
                "RandomForeseer.OutOfCombat.EventOptionEventModelMap",
                throwOnError: false);
            var register = mapType?.GetMethod(
                "Register", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static,
                binder: null, types: new[] { typeof(EventOption), typeof(EventModel) }, modifiers: null);
            register?.Invoke(null, new object?[] { opt, eventModel });

            var tips = method.Invoke(null, new object?[] { opt }) as System.Collections.IEnumerable;
            if (tips == null) return;

            var list = new List<string>();
            var structured = new List<Dictionary<string, object?>>();
            foreach (var rawTip in tips)
            {
                if (rawTip is not IHoverTip tip) continue;
                // EventOption.HoverTips may contain the vanilla option effect as
                // well as RandomForeseer output.  Only serialize tips explicitly
                // marked as prediction-owned; otherwise the MCP field `predicted`
                // silently becomes e.g. "Potion: lose 8 HP and gain a random
                // potion", which is the option text rather than the revealed item.
                if (!IsRandomForeseerPredictionTip(tip)) continue;
                var text = ExtractTipText(tip);
                if (!string.IsNullOrEmpty(text)) list.Add(text);
                var entry = BuildPredictionEntry(tip, structured.Count);
                if (entry != null) structured.Add(entry);
            }

            // Neow 的初始选项有时还没有挂上 EventModel.Owner。此时
            // EventOptionPrediction 会提前返回，导致遗物的后续奖励预测
            // 丢失；但 RelicPickupPrediction 只需要当前玩家和遗物本身，
            // 可以安全地用当前运行玩家补齐上下文。
            if (list.Count == 0 && opt.Relic != null)
            {
                var relicType = type?.Assembly.GetType(
                    "RandomForeseer.OutOfCombat.RelicPickupPrediction",
                    throwOnError: false);
                var relicMethod = relicType?.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                    .FirstOrDefault(m => m.Name == "GetHoverTips"
                        && m.GetParameters().Length == 2
                        && typeof(Player).IsAssignableFrom(m.GetParameters()[0].ParameterType)
                        && typeof(RelicModel).IsAssignableFrom(m.GetParameters()[1].ParameterType));
                var predictionPlayer = GetPredictionPlayer();
                if (relicMethod != null && predictionPlayer != null)
                {
                    var relicTips = relicMethod.Invoke(null, new object?[] { predictionPlayer, opt.Relic }) as System.Collections.IEnumerable;
                    if (relicTips != null)
                    {
                        foreach (var rawTip in relicTips)
                        {
                            if (rawTip is not IHoverTip tip) continue;
                            if (!IsRandomForeseerPredictionTip(tip)) continue;
                            var text = ExtractTipText(tip);
                            if (!string.IsNullOrEmpty(text)) list.Add(text);
                            var entry = BuildPredictionEntry(tip, structured.Count);
                            if (entry != null) structured.Add(entry);
                        }
                    }
                }
            }
            if (list.Count > 0) optData["predicted"] = list;
            if (structured.Count > 0)
            {
                foreach (var entry in structured)
                    entry["SourceOptionTextKey"] = SafeGetText(() => opt.TextKey);
                // Keep the old display list for compatibility, but do not make
                // the decision layer reconstruct a process from that list.
                // A transform result set is explicitly marked as unpaired when
                // RandomForeseer itself did not expose the source card.
                optData["predicted_structured"] = structured;
                optData["prediction_structure"] = "ordered_result_entries";
                optData["prediction_option_text_key"] = SafeGetText(() => opt.TextKey);
            }
            if (eventModel is AncientEventModel && opt.Relic != null
                && AncientRngPickupIds.Contains((SafeGetText(() => opt.Relic.Id.Entry) ?? string.Empty).ToUpperInvariant()))
            {
                // This is an additive bridge over the existing RF result list.
                // It does not run RNG itself: the fingerprint is taken from
                // the live pre-invocation stream state and the concrete models
                // are the objects returned by RF.
                var oraclePlayer = GetPredictionPlayer();
                if (oraclePlayer != null)
                    optData["ancient_rng_facts"] = BuildAncientRngFacts(
                        oraclePlayer, opt.Relic, SafeGetText(() => opt.TextKey) ?? string.Empty, structured);
            }
            if (eventModel is AncientEventModel
                && CardRewardFamilySpecs.ContainsKey(
                    (SafeGetText(() => opt.Relic?.Id.Entry) ?? string.Empty).ToUpperInvariant()))
            {
                var followup = BuildCardRewardFamilyFollowupOracle(
                    GetPredictionPlayer(), eventModel, opt, pageToken);
                if (followup != null)
                {
                    optData["followup_oracle"] = followup;
                    optData["ancient_followup_oracle"] = followup;
                }
            }
            if (eventModel is AncientEventModel && RelicPackageFollowupIds.Contains(
                    (SafeGetText(() => opt.Relic?.Id.Entry) ?? string.Empty).ToUpperInvariant()))
            {
                var followup = BuildRelicPackageFollowupOracle(GetPredictionPlayer(), eventModel, opt, pageToken, structured);
                if (followup != null)
                {
                    optData["followup_oracle"] = followup;
                    optData["ancient_followup_oracle"] = followup;
                }
            }
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Event option prediction failed: {ex.Message}");
        }
    }

    private sealed record CardRewardFamilySpec(
        string SourceMethod, string RewardFactory, string Generator, string Pool,
        string RarityRule, int ExpectedCount, bool Skippable, string RngSource,
        string Stage, string PendingType, int StageIndex, string InteractionShape,
        bool RequiresPlayerCount, bool RequiresSpecialPoolProvider);

    private static readonly HashSet<string> RelicPackageFollowupIds = new(StringComparer.Ordinal)
    {
        "SMALL_CAPSULE", "TOY_BOX", "CALLING_BELL", "NEOWS_BONES", "SCROLL_BOXES",
    };

    // One source-backed specification table drives every family member.  The
    // producer below only dispatches these specifications into the existing
    // RandomForeseer CardRewardPrediction primitive; it contains no RNG
    // algorithm or per-relic random selection implementation.
    private static readonly Dictionary<string, CardRewardFamilySpec> CardRewardFamilySpecs = new(StringComparer.Ordinal)
    {
        ["HEFTY_TABLET"] = new("HeftyTablet.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "Character.CardPool", "Uniform:Rare", 3, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SINGLE_PAGE", false, false),
        ["LEAD_PAPERWEIGHT"] = new("LeadPaperweight.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "ColorlessCardPool", "RegularEncounter", 2, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SINGLE_PAGE", false, true),
        ["MASSIVE_SCROLL"] = new("MassiveScroll.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "Character.CardPool+ColorlessCardPool", "RegularEncounter:MultiplayerOnly", 3, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SINGLE_PAGE", true, true),
        ["SEA_GLASS"] = new("SeaGlass.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "SeaGlass.Character.CardPool", "Uniform:Common+Uncommon+Rare", 15, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SINGLE_PAGE", false, true),
        ["KALEIDOSCOPE"] = new("Kaleidoscope.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "OtherCharacterCardPools", "RegularEncounter", 3, true, "RunState.Rng.Niche+PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SEQUENTIAL", false, true),
        ["LOST_COFFER"] = new("LostCoffer.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "Character.CardPool", "RegularEncounter", 3, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SEQUENTIAL", false, false),
        ["GLASS_EYE"] = new("GlassEye.cs:AfterObtained", "CardFactory.CreateForReward", "PredictCards", "Character.CardPool", "Uniform:Common", 3, true, "PlayerRng.Rewards", "stage1", "PendingCardChoice", 0, "SEQUENTIAL", false, false),
    };

    private static Dictionary<string, object?> SerializeCardRewardSnapshot(CardModel card, string sourceOptionId)
    {
        var info = BuildCardInfo(card);
        return new Dictionary<string, object?>
        {
            ["CanonicalCardId"] = SafeGetText(() => card.Id.Entry),
            ["RuntimeCardId"] = SafeGetText(() => card.Id.Entry),
            ["Name"] = SafeGetText(() => card.Title),
            ["CardType"] = card.Type.ToString(),
            ["Cost"] = GetCostDisplay(card),
            ["UpgradeState"] = new Dictionary<string, object?>
            {
                ["IsUpgraded"] = card.IsUpgraded,
                ["UpgradeLevel"] = card.CurrentUpgradeLevel,
            },
            ["Enchantments"] = info.GetValueOrDefault("enchantments") ?? new List<Dictionary<string, object?>>(),
            ["CardPool"] = info.GetValueOrDefault("card_pool"),
            ["Description"] = SafeGetCardDescription(card),
            ["SourceOptionId"] = sourceOptionId,
        };
    }

    private static IReadOnlyList<CardModel>? InvokeCardRewardFamilyGenerator(
        Player player, RelicModel relic, string relicId, RunPredictionContext context)
    {
        switch (relicId)
        {
            case "HEFTY_TABLET":
                return CardRewardPrediction.PredictCards(context, 3,
                    new CardCreationOptions([player.Character.CardPool], CardCreationSource.Other,
                        CardRarityOddsType.Uniform, card => card.Rarity == CardRarity.Rare)
                    .WithFlags(CardCreationFlags.NoUpgradeRoll));
            case "LEAD_PAPERWEIGHT":
                return CardRewardPrediction.PredictCards(context, 2,
                    new CardCreationOptions([ModelDb.CardPool<ColorlessCardPool>()],
                        CardCreationSource.Other, CardRarityOddsType.RegularEncounter));
            case "MASSIVE_SCROLL":
                if (player.RunState.Players.Count <= 1) return null;
                return CardRewardPrediction.PredictCards(context, 3,
                    new CardCreationOptions([player.Character.CardPool, ModelDb.CardPool<ColorlessCardPool>()],
                        CardCreationSource.Other, CardRarityOddsType.RegularEncounter,
                        card => card.MultiplayerConstraint == CardMultiplayerConstraint.MultiplayerOnly));
            case "LOST_COFFER":
                return CardRewardPrediction.PredictCards(context, 3,
                    new CardCreationOptions([player.Character.CardPool], CardCreationSource.Other,
                        CardRarityOddsType.RegularEncounter));
            case "SEA_GLASS":
            case "KALEIDOSCOPE":
            case "GLASS_EYE":
                // These source methods orchestrate multiple native
                // PredictCards calls.  Invoke the already-implemented
                // RandomForeseer orchestration so pool selection and RNG
                // consumption remain native rather than reimplemented here.
                var type = Type.GetType("RandomForeseer.OutOfCombat.RelicPickupPrediction, RandomForeseer");
                var methodName = relicId switch
                {
                    "SEA_GLASS" => "PredictSeaGlassBundles",
                    "KALEIDOSCOPE" => "PredictKaleidoscopeBundles",
                    _ => "PredictGlassEyeBundles",
                };
                var method = type?.GetMethod(methodName, BindingFlags.Static | BindingFlags.NonPublic);
                if (method == null) return null;
                var args = relicId == "SEA_GLASS" ? new object?[] { context, relic } : new object?[] { context };
                if (method.Invoke(null, args) is not System.Collections.IEnumerable stages) return null;
                var flattened = new List<CardModel>();
                foreach (var stage in stages)
                {
                    if (stage is not System.Collections.IEnumerable cards) continue;
                    foreach (var card in cards)
                        if (card is CardModel model) flattened.Add(model);
                    if (relicId is "KALEIDOSCOPE" or "GLASS_EYE") break;
                }
                return flattened;
            default:
                return null;
        }
    }

    private static Dictionary<string, object?>? BuildCardRewardFamilyFollowupOracle(
        Player? player, EventModel eventModel, EventOption opt, string? pageToken)
    {
        if (player == null || string.IsNullOrWhiteSpace(pageToken)) return null;
        try
        {
            var sourceOptionId = SafeGetText(() => opt.TextKey) ?? string.Empty;
            if (string.IsNullOrWhiteSpace(sourceOptionId)) return null;
            var relicId = (SafeGetText(() => opt.Relic?.Id.Entry) ?? string.Empty).ToUpperInvariant();
            if (!CardRewardFamilySpecs.TryGetValue(relicId, out var spec)) return null;
            if (spec.RequiresPlayerCount && player.RunState.Players.Count <= 1) return null;

            var context = new RunPredictionContext(player);
            var oracleFingerprint = OracleFingerprint(context.Rng.Rewards);
            if (string.IsNullOrWhiteSpace(oracleFingerprint)) return null;
            var cards = InvokeCardRewardFamilyGenerator(player, opt.Relic!, relicId, context);
            if (cards == null || cards.Count != spec.ExpectedCount) return null;

            var serialized = new List<Dictionary<string, object?>>();
            foreach (var card in cards)
            {
                var snapshot = SerializeCardRewardSnapshot(card, sourceOptionId);
                if (snapshot.Values.Any(value => value == null
                    || value is string text && string.IsNullOrWhiteSpace(text))) return null;
                serialized.Add(snapshot);
            }

            var orderedIds = string.Join("|", serialized.Select(card =>
                card["CanonicalCardId"]?.ToString() ?? string.Empty));
            var candidateFingerprint = Convert.ToHexString(
                SHA256.HashData(Encoding.UTF8.GetBytes(orderedIds)));
            var rewardSpecText = string.Join("|", new[]
            {
                relicId, spec.SourceMethod, spec.RewardFactory, spec.Generator,
                spec.Pool, spec.RarityRule, spec.ExpectedCount.ToString(),
                spec.Skippable.ToString(), spec.RngSource, spec.Stage,
                spec.PendingType, spec.StageIndex.ToString(), spec.InteractionShape,
            });
            var rewardSpecFingerprint = Convert.ToHexString(
                SHA256.HashData(Encoding.UTF8.GetBytes(rewardSpecText)));
            var binding = new Dictionary<string, object?>
            {
                ["AncientId"] = SafeGetText(() => eventModel.Id.Entry),
                ["PageToken"] = pageToken,
                ["SourceOptionTextKey"] = sourceOptionId,
                ["RelicId"] = relicId,
                ["PendingType"] = spec.PendingType,
                ["StageIndex"] = 0,
            };
            return new Dictionary<string, object?>
            {
                ["ContractVersion"] = "SharedPendingOpportunityV1",
                ["C5_2OracleBridge"] = true,
                ["CandidateSetStatus"] = "EXACT",
                ["PredictionExact"] = true,
                ["OracleSource"] = "RANDOM_FORESEER_DETACHED_CARD_REWARD",
                ["OracleMethod"] = "CardRewardPrediction.PredictCards",
                ["OracleFingerprint"] = oracleFingerprint,
                ["Binding"] = binding,
                ["RelicId"] = relicId,
                ["PendingType"] = spec.PendingType,
                ["StageIndex"] = spec.StageIndex,
                ["CandidateKind"] = "CARD",
                ["Candidates"] = serialized,
                ["CandidateSetFingerprint"] = candidateFingerprint,
                ["RewardSpecFingerprint"] = rewardSpecFingerprint,
                ["OracleCandidateCount"] = spec.ExpectedCount,
                ["SerializedCandidateCount"] = serialized.Count,
                ["AcceptedCandidateCount"] = serialized.Count,
                ["Skippable"] = spec.Skippable,
                ["Mandatory"] = false,
                ["SourceMethod"] = spec.SourceMethod,
                ["RewardFactory"] = spec.RewardFactory,
                ["Generator"] = spec.Generator,
                ["Pool"] = spec.Pool,
                ["RarityRule"] = spec.RarityRule,
                ["ExpectedCandidateCount"] = spec.ExpectedCount,
                ["RngSource"] = spec.RngSource,
                ["SequentialStage"] = spec.Stage,
                ["InteractionShape"] = spec.InteractionShape,
                ["RequiresPlayerCount"] = spec.RequiresPlayerCount,
                ["RequiresSpecialPoolProvider"] = spec.RequiresSpecialPoolProvider,
                ["SequentialSecondStagePrecommitted"] = false,
                ["SequentialStage1WinnerCommitted"] = false,
                ["RecursiveFollowupLookahead"] = false,
                ["SimulationOnly"] = true,
                ["SimulationCandidateIdentity"] = "SimulationCandidateId",
                ["FollowupOracleMutatesLiveState"] = false,
                ["FollowupOracleMutatesLiveRng"] = false,
                ["FollowupOracleMutatesLiveMap"] = false,
                ["RealRewardPageCreated"] = false,
                ["LiveRewardRngAdvanced"] = false,
                ["LLMUsedForCandidateTruth"] = false,
            };
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] card-reward family detached oracle failed: {ex.Message}");
            return null;
        }
    }

    private static Dictionary<string, object?> SerializeRelicRewardSnapshot(RelicModel relic)
    {
        var id = SafeGetText(() => relic.Id.Entry) ?? string.Empty;
        return new Dictionary<string, object?>
        {
            ["RelicId"] = id,
            ["RuntimeRelicId"] = id,
            ["RelicType"] = relic.GetType().Name,
            ["Rarity"] = SafeGetText(() => relic.Rarity),
            ["InitialRelicState"] = new Dictionary<string, object?> { ["Counter"] = null, ["ChargeStatus"] = null },
        };
    }

    private static IReadOnlyList<RelicModel>? InvokeRelicRewardFamilyGenerator(
        Player player, RelicModel source, string relicId, RunPredictionContext context)
    {
        return relicId switch
        {
            "SMALL_CAPSULE" => OutOfCombatPredictionUtils.PredictRelicRewards(context, 1),
            "CALLING_BELL" => OutOfCombatPredictionUtils.PredictRelicRewards(
                player, new[] { RelicRarity.Common, RelicRarity.Uncommon, RelicRarity.Rare }),
            "TOY_BOX" => InvokeToyBoxRelics(context, source),
            _ => null,
        };
    }

    private static IReadOnlyList<RelicModel>? InvokeToyBoxRelics(RunPredictionContext context, RelicModel source)
    {
        try
        {
            var type = Type.GetType("RandomForeseer.OutOfCombat.RelicPickupPrediction, RandomForeseer");
            var method = type?.GetMethod("PredictToyBoxRelics", BindingFlags.Static | BindingFlags.NonPublic);
            var count = source.DynamicVars["Relics"].IntValue;
            return method?.Invoke(null, new object?[] { context, count }) as IReadOnlyList<RelicModel>;
        }
        catch { return null; }
    }

    private static IReadOnlyList<Dictionary<string, object?>>? InvokeScrollBoxGenerator(RunPredictionContext context)
    {
        try
        {
            var type = Type.GetType("RandomForeseer.OutOfCombat.RelicPickupPrediction, RandomForeseer");
            var method = type?.GetMethod("PredictScrollBoxes", BindingFlags.Static | BindingFlags.NonPublic);
            if (method?.Invoke(null, new object?[] { context }) is not System.Collections.IEnumerable bundles)
                return null;
            var result = new List<Dictionary<string, object?>>();
            foreach (var rawBundle in bundles)
            {
                if (rawBundle is not System.Collections.IEnumerable cards) return null;
                var serialized = new List<Dictionary<string, object?>>();
                foreach (var rawCard in cards)
                    if (rawCard is CardModel card)
                        serialized.Add(SerializeCardRewardSnapshot(card, "SCROLL_BOXES"));
                if (serialized.Count != 3) return null;
                result.Add(new Dictionary<string, object?>
                {
                    ["PackageId"] = $"SCROLL_BOXES:{result.Count}",
                    ["Cards"] = serialized,
                });
            }
            return result.Count == 2 ? result : null;
        }
        catch { return null; }
    }

    private static Dictionary<string, object?>? BuildNeowsBonesNestedFollowups(
        Player player, EventModel eventModel, string sourceOptionId, string pageToken,
        IReadOnlyList<Dictionary<string, object?>> relicCandidates)
    {
        // This is deliberately limited to the existing NeowsBones child
        // opportunity.  Candidate relics use the native Neow source sequence;
        // nested card stages are delegated to RandomForeseer.
        try
        {
            var context = new RunPredictionContext(player);
            var validRelics = ModelDb.Event<Neow>().AllPossibleOptions
                .Select(option => option.Relic)
                .OfType<RelicModel>()
                .Where(relic => relic.IsAllowedAtNeow(context.Player) && relic is not NeowsBones)
                .ToList();
            var nonCombatRng = context.Rng.NonCombatGeneration;
            validRelics.UnstableShuffle(nonCombatRng);
            var nativeRelics = validRelics.Take(2).ToList();
            var nested = new Dictionary<string, object?>(StringComparer.Ordinal);
            var unsupportedCandidates = new List<string>();
            var comparedCandidates = new List<string>();
            var rngConsumingCandidates = new List<string>();
            var probeRelicType = Type.GetType("RandomForeseer.OutOfCombat.RelicPickupPrediction, RandomForeseer")
                ?? AppDomain.CurrentDomain.GetAssemblies()
                    .Select(assembly => assembly.GetType(
                        "RandomForeseer.OutOfCombat.RelicPickupPrediction", false))
                    .FirstOrDefault(type => type != null);
            var probeFastForward = probeRelicType?.GetMethod("FastForwardRelicPickup",
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
            if (probeFastForward != null)
            {
                foreach (var relic in nativeRelics)
                {
                    var probe = context.Clone();
                    var beforeProbe = NativeDualStreamFingerprint(probe.Rng.Rewards, probe.SharedRng.Niche);
                    try { probeFastForward.Invoke(null, new object?[] { probe, relic }); }
                    catch { continue; }
                    var afterProbe = NativeDualStreamFingerprint(probe.Rng.Rewards, probe.SharedRng.Niche);
                    if (!string.Equals(beforeProbe, afterProbe, StringComparison.Ordinal))
                    {
                        var id = SafeGetText(() => relic.Id.Entry);
                        if (!string.IsNullOrWhiteSpace(id)) rngConsumingCandidates.Add(id);
                    }
                }
            }
            foreach (var candidate in relicCandidates)
            {
                var candidateId = candidate.GetValueOrDefault("RelicId")?.ToString();
                if (string.IsNullOrWhiteSpace(candidateId)) return null;
                var nativeRelic = nativeRelics.FirstOrDefault(relic =>
                    string.Equals(SafeGetText(() => relic.Id.Entry), candidateId, StringComparison.Ordinal));
                if (nativeRelic == null) return null;
                if (!string.Equals(candidateId, "KALEIDOSCOPE", StringComparison.Ordinal))
                {
                    // The order still remains part of the native RNG branch,
                    // but this child family has no complete strategic
                    // CandidateState consumer here.  Keep it explicit so the
                    // production plugin can fail closed instead of scoring a
                    // partial sequence.
                    // Known reward-package relics consume RNG and also have a
                    // child result whose strategic value is not represented
                    // by this focused Bones order consumer.  Their presence
                    // makes a whole-order comparison incomplete.
                    if (RelicPackageFollowupIds.Contains(candidateId)
                        || rngConsumingCandidates.Contains(candidateId, StringComparer.Ordinal))
                        unsupportedCandidates.Add(candidateId);
                    continue;
                }

                var relicType = Type.GetType("RandomForeseer.OutOfCombat.RelicPickupPrediction, RandomForeseer")
                    ?? AppDomain.CurrentDomain.GetAssemblies()
                        .Select(assembly => assembly.GetType(
                            "RandomForeseer.OutOfCombat.RelicPickupPrediction", false))
                        .FirstOrDefault(type => type != null);
                var predictor = relicType?.GetMethod("PredictKaleidoscopeBundles",
                    BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);

                // NeowsBones.cs offers both relics in one RewardsSet and only
                // then adds the curse.  Either relic may be picked first.  A
                // Kaleidoscope picked second starts after the first relic's
                // native AfterObtained RNG consumption; using the direct
                // Kaleidoscope entry point from the post-shuffle state alone
                // would therefore be biased for RNG-consuming siblings.
                var orderBranches = new List<Dictionary<string, object?>>();
                var orders = new[]
                {
                    new[] { nativeRelics[0], nativeRelics[1] },
                    new[] { nativeRelics[1], nativeRelics[0] },
                };
                var fastForward = relicType?.GetMethod("FastForwardRelicPickup",
                    BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
                if (fastForward == null) return null;
                foreach (var order in orders)
                {
                    var branch = context.Clone();
                    var firstId = SafeGetText(() => order[0].Id.Entry) ?? string.Empty;
                    var secondId = SafeGetText(() => order[1].Id.Entry) ?? string.Empty;
                    var candidateIsSecond = !string.Equals(firstId, candidateId, StringComparison.Ordinal)
                        && string.Equals(secondId, candidateId, StringComparison.Ordinal);
                    if (candidateIsSecond && fastForward == null)
                        return null;
                    if (candidateIsSecond)
                    {
                        fastForward.Invoke(null, new object?[] { branch, order[0] });
                    }
                    if (string.Equals(firstId, candidateId, StringComparison.Ordinal)
                        || string.Equals(secondId, candidateId, StringComparison.Ordinal))
                    {
                        var stages = new List<Dictionary<string, object?>>();
                        if (predictor?.Invoke(null, new object?[] { branch }) is not System.Collections.IEnumerable rawStages)
                            return null;
                        var stageIndex = 0;
                        foreach (var rawStage in rawStages)
                        {
                            if (rawStage is not System.Collections.IEnumerable rawCards) return null;
                            var cards = new List<Dictionary<string, object?>>();
                            foreach (var rawCard in rawCards)
                            {
                                if (rawCard is not CardModel card) return null;
                                var snapshot = SerializeCardRewardSnapshot(card, sourceOptionId);
                                if (snapshot.Values.Any(value => value == null
                                    || value is string text && string.IsNullOrWhiteSpace(text))) return null;
                                cards.Add(snapshot);
                            }
                            if (cards.Count != 3) return null;
                            stages.Add(new Dictionary<string, object?>
                            {
                                ["StageIndex"] = stageIndex++,
                                ["CandidateKind"] = "CARD",
                                ["Candidates"] = cards,
                                ["CandidateCount"] = cards.Count,
                                ["Optional"] = true,
                            });
                        }
                        if (stages.Count != 2) return null;

                        // Neow's Bones generates its curse only after the two
                        // relic pickups.  Include that exact post-order
                        // result as a mandatory final stage so order values
                        // account for both the child reward and curse.
                        if (string.Equals(firstId, candidateId, StringComparison.Ordinal)
                            && fastForward != null)
                        {
                            fastForward.Invoke(null, new object?[] { branch, order[1] });
                        }
                        var cursePredictor = relicType?.GetMethod("PredictCurses",
                            BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
                        var curseCount = ModelDb.AllRelics.OfType<NeowsBones>().FirstOrDefault()
                            ?.DynamicVars["Curses"].IntValue ?? 1;
                        if (cursePredictor?.Invoke(null, new object?[] { branch, curseCount })
                            is not System.Collections.IEnumerable rawCurses)
                            return null;
                        var curses = new List<Dictionary<string, object?>>();
                        foreach (var rawCurse in rawCurses)
                        {
                            if (rawCurse is not CardModel curse) return null;
                            var snapshot = SerializeCardRewardSnapshot(curse, sourceOptionId);
                            if (snapshot.Values.Any(value => value == null
                                || value is string text && string.IsNullOrWhiteSpace(text))) return null;
                            curses.Add(snapshot);
                        }
                        if (curses.Count != curseCount) return null;
                        stages.Add(new Dictionary<string, object?>
                        {
                            ["StageIndex"] = stageIndex,
                            ["CandidateKind"] = "CARD",
                            ["Candidates"] = curses,
                            ["CandidateCount"] = curses.Count,
                            ["Optional"] = false,
                            ["Mandatory"] = true,
                            ["Source"] = "NeowsBones.cs:post-relic curse",
                        });
                        var nestedFingerprint = NativeDualStreamFingerprint(
                            branch.Rng.Rewards, branch.SharedRng.Niche);
                        if (string.IsNullOrWhiteSpace(nestedFingerprint)) return null;
                        orderBranches.Add(new Dictionary<string, object?>
                        {
                            ["FirstRelicId"] = firstId,
                            ["SecondRelicId"] = secondId,
                            ["CandidateRelicId"] = candidateId,
                            ["CandidatePickupIndex"] = string.Equals(firstId, candidateId, StringComparison.Ordinal) ? 0 : 1,
                            ["CandidateKind"] = "CARD",
                            ["Stages"] = stages,
                            ["StageCount"] = stages.Count,
                            ["OracleFingerprint"] = nestedFingerprint,
                        });
                    }
                }
                if (orderBranches.Count != 2) return null;
                comparedCandidates.Add(candidateId);
                var firstStages = orderBranches[0]["Stages"];
                nested[candidateId] = new Dictionary<string, object?>
                {
                    ["ContractVersion"] = "SharedPendingOpportunityV1",
                    ["CandidateSetStatus"] = "EXACT",
                    ["PredictionExact"] = true,
                    ["OracleSource"] = "RANDOM_FORESEER_NEOWS_BONES_CHILD",
                    ["OracleMethod"] = "RelicPickupPrediction.PredictKaleidoscopeBundles+PredictCurses",
                    ["OracleFingerprint"] = orderBranches[0]["OracleFingerprint"],
                    ["Binding"] = new Dictionary<string, object?>
                    {
                        ["AncientId"] = SafeGetText(() => eventModel.Id.Entry),
                        ["PageToken"] = pageToken,
                        ["SourceOptionTextKey"] = sourceOptionId,
                        ["RelicId"] = candidateId,
                        ["PendingType"] = "PendingCardChoice",
                        ["StageIndex"] = 0,
                        ["ParentRelicId"] = "NEOWS_BONES",
                    },
                    ["RelicId"] = candidateId,
                    ["PendingType"] = "PendingCardChoice",
                    ["CandidateKind"] = "CARD",
                    // Stages is retained as a compatibility view for a
                    // single-page consumer; authoritative data is the two
                    // order-isolated branches below.
                    ["Stages"] = firstStages,
                    ["StageCount"] = 3,
                    ["OrderBranches"] = orderBranches,
                    ["OrderBranchCount"] = orderBranches.Count,
                    ["RngOrderDependent"] = true,
                    ["SimulationOnly"] = true,
                    ["RealFollowupActionCreated"] = false,
                    ["RealFollowupTargetCommitted"] = false,
                    ["LLMUsedForCandidateTruth"] = false,
                };
            }
            nested["__OrderMetadata"] = new Dictionary<string, object?>
            {
                ["OrderComparisonComplete"] = comparedCandidates.Count > 0
                    && unsupportedCandidates.Count == 0,
                ["OrderComparisonScope"] = comparedCandidates.Count > 0
                    ? (unsupportedCandidates.Count == 0
                        ? "SUPPORTED_NESTED_CANDIDATE_WITH_POST_PICKUP_CURSE"
                        : "INCOMPLETE_UNSUPPORTED_RNG_CHILD")
                    : "NONE",
                ["ComparedCandidateIds"] = comparedCandidates,
                ["RngConsumingCandidateIds"] = rngConsumingCandidates,
                ["UnsupportedCandidateIds"] = unsupportedCandidates,
                ["RngOrderDependent"] = true,
                ["SimulationOnly"] = true,
                ["RealActionCreated"] = false,
                ["RealTargetCommitted"] = false,
            };
            return nested;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] NeowsBones nested followup oracle failed: {ex.Message}");
            return null;
        }
    }

    private static Dictionary<string, object?>? BuildRelicPackageFollowupOracle(
        Player? player, EventModel eventModel, EventOption opt, string? pageToken,
        IReadOnlyList<Dictionary<string, object?>>? structured = null)
    {
        if (player == null || string.IsNullOrWhiteSpace(pageToken) || opt.Relic == null) return null;
        try
        {
            var relicId = (SafeGetText(() => opt.Relic.Id.Entry) ?? string.Empty).ToUpperInvariant();
            var sourceOptionId = SafeGetText(() => opt.TextKey) ?? string.Empty;
            if (!RelicPackageFollowupIds.Contains(relicId) || string.IsNullOrWhiteSpace(sourceOptionId)) return null;
            var context = new RunPredictionContext(player);
            var oracleFingerprint = OracleFingerprint(context.Rng.Rewards);
            if (string.IsNullOrWhiteSpace(oracleFingerprint)) return null;
            var pendingType = relicId == "SCROLL_BOXES" ? "PendingCardPackage" : "PendingRelicChoice";
            var candidateKind = relicId == "SCROLL_BOXES" ? "CARD_PACKAGE" : "RELIC";
            object? candidates;
            if (relicId == "SCROLL_BOXES") candidates = InvokeScrollBoxGenerator(context);
            else if (relicId == "NEOWS_BONES")
            {
                // The native NeowsBones predictor already returned the exact
                // ordered relic models as structured result entries.  Reuse
                // those canonical IDs; never infer a relic from display
                // position or localized text at this boundary.
                var relicEntries = (structured ?? [])
                    .Where(entry => string.Equals(entry.GetValueOrDefault("PredictionType")?.ToString(), "RelicResult", StringComparison.Ordinal))
                    .OrderBy(entry => entry.GetValueOrDefault("SequenceIndex") is int index ? index : int.MaxValue)
                    .ToList();
                if (relicEntries.Count != 2) return null;
                var snapshots = new List<Dictionary<string, object?>>();
                foreach (var entry in relicEntries)
                {
                    var id = entry.GetValueOrDefault("RelicId")?.ToString();
                    var model = ModelDb.AllRelics.FirstOrDefault(candidate =>
                        string.Equals(SafeGetText(() => candidate.Id.Entry), id, StringComparison.Ordinal));
                    if (model == null) return null;
                    snapshots.Add(SerializeRelicRewardSnapshot(model));
                }
                candidates = snapshots;
            }
            else
            {
                var generated = InvokeRelicRewardFamilyGenerator(player, opt.Relic, relicId, context);
                candidates = generated?.Select(SerializeRelicRewardSnapshot).ToList();
            }
            if (candidates is not System.Collections.IEnumerable enumerable) return null;
            var list = enumerable.Cast<object>().ToList();
            var expected = relicId switch { "SMALL_CAPSULE" => 1, "TOY_BOX" => 5, "CALLING_BELL" => 3, "NEOWS_BONES" => 2, _ => 2 };
            if (list.Count != expected) return null;
            Dictionary<string, object?>? nestedFollowups = null;
            if (relicId == "NEOWS_BONES")
            {
                nestedFollowups = BuildNeowsBonesNestedFollowups(
                    player, eventModel, sourceOptionId, pageToken,
                    list.OfType<Dictionary<string, object?>>().ToList());
            }
            var binding = new Dictionary<string, object?>
            {
                ["AncientId"] = SafeGetText(() => eventModel.Id.Entry), ["PageToken"] = pageToken,
                ["SourceOptionTextKey"] = sourceOptionId, ["RelicId"] = relicId,
                ["PendingType"] = pendingType, ["StageIndex"] = 0,
            };
            var ordered = string.Join("|", list.Select(item => item is Dictionary<string, object?> map
                ? (map.GetValueOrDefault("RelicId") ?? map.GetValueOrDefault("PackageId"))?.ToString() ?? string.Empty : item.ToString()));
            return new Dictionary<string, object?>
            {
                ["ContractVersion"] = "SharedPendingOpportunityV1", ["C5_2OracleBridge"] = true,
                ["CandidateSetStatus"] = "EXACT", ["PredictionExact"] = true,
                ["OracleSource"] = relicId == "NEOWS_BONES"
                    ? "RANDOM_FORESEER_NEOWS_BONES_NATIVE_RESULT"
                    : "RANDOM_FORESEER_DETACHED_REWARD",
                ["OracleMethod"] = relicId switch
                {
                    "SCROLL_BOXES" => "RelicPickupPrediction.PredictScrollBoxes",
                    "NEOWS_BONES" => "RelicPickupPrediction.PredictNeowsBonesTips",
                    _ => "OutOfCombatPredictionUtils.PredictRelicRewards",
                },
                ["OracleFingerprint"] = relicId == "NEOWS_BONES"
                    ? NeowsBonesOracleFingerprint(player, context.Rng.Rewards)
                    : oracleFingerprint,
                ["Binding"] = binding,
                ["RelicId"] = relicId, ["PendingType"] = pendingType, ["StageIndex"] = 0,
                ["CandidateKind"] = candidateKind, ["Candidates"] = list,
                ["NestedFollowupByCandidate"] = nestedFollowups ?? new Dictionary<string, object?>(),
                ["CandidateSetFingerprint"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(ordered))),
                ["OracleCandidateCount"] = list.Count, ["SerializedCandidateCount"] = list.Count,
                ["AcceptedCandidateCount"] = list.Count, ["Skippable"] = true, ["Mandatory"] = false,
                ["SourceMethod"] = $"{relicId}.cs:AfterObtained", ["SimulationOnly"] = true,
                ["SimulationCandidateIdentity"] = "SimulationCandidateId",
                ["FollowupOracleMutatesLiveState"] = false, ["FollowupOracleMutatesLiveRng"] = false,
                ["FollowupOracleMutatesLiveMap"] = false, ["RealRewardPageCreated"] = false,
                ["RealFollowupActionCreated"] = false, ["RealFollowupTargetCommitted"] = false,
                ["LLMUsedForCandidateTruth"] = false,
            };
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] relic/package followup oracle failed: {ex.Message}");
            return null;
        }
    }

    // Compatibility name retained for the C5.2.1 source contract and older
    // diagnostics.  The implementation is now the shared family producer;
    // no separate HEFTY_TABLET algorithm is maintained.
    private static Dictionary<string, object?>? BuildHeftyTabletFollowupOracle(
        Player? player, EventModel eventModel, EventOption opt, string? pageToken)
        => BuildCardRewardFamilyFollowupOracle(player, eventModel, opt, pageToken);

    internal static Player? GetPredictionPlayer()
    {
        try
        {
            var runState = RunManager.Instance?.IsInProgress == true
                ? RunManager.Instance.DebugOnlyGetState()
                : null;
            if (runState == null) return null;

            try
            {
                var me = LocalContext.GetMe(runState);
                if (me != null) return me;
            }
            catch { }

            var players = runState.Players;
            return players != null && players.Count > 0 ? players[0] : null;
        }
        catch { return null; }
    }

    private static bool IsRandomForeseerPredictionTip(IHoverTip tip)
    {
        try
        {
            if (tip.Id.StartsWith("RandomForeseer:Prediction", StringComparison.Ordinal))
                return true;
        }
        catch { }

        // Keep compatibility with older RandomForeseer prediction tip classes
        // that did not expose the stable ID prefix.
        return tip.GetType().Name.Contains("Prediction", StringComparison.OrdinalIgnoreCase);
    }

    private static string ExtractTipText(IHoverTip tip)
    {
        try
        {
            // RandomForeseer 的卡牌预测提示继承自 CardHoverTip，但自身类型是
            // internal，不能用静态类型直接引用。这里从基类读取 Card，并把
            // bundle 的 Cards 展开，否则反射失败后 ToString() 只会输出
            // PredictionCardHoverTip/PredictionCardBundleHoverTip 类型名。
            var tipType = tip.GetType();
            PropertyInfo? FindProperty(string name)
            {
                for (var current = tipType; current != null; current = current.BaseType)
                {
                    var property = current.GetProperty(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                    if (property != null) return property;
                }
                return null;
            }

            var cardsProperty = FindProperty("Cards");
            if (cardsProperty?.GetValue(tip) is System.Collections.IEnumerable cards)
            {
                var names = cards.Cast<object>()
                    .OfType<CardModel>()
                    .Select(card => SafeGetText(() => card.Title))
                    .Where(name => !string.IsNullOrWhiteSpace(name))
                    .ToList();
                if (names.Count > 0)
                    return "卡牌：" + string.Join("、", names);
            }

            var cardProperty = FindProperty("Card");
            if (cardProperty?.GetValue(tip) is CardModel predictedCard)
            {
                var name = SafeGetText(() => predictedCard.Title);
                var description = SafeGetCardDescription(predictedCard);
                if (!string.IsNullOrWhiteSpace(name) && !string.IsNullOrWhiteSpace(description))
                    return name + "：" + description;
                if (!string.IsNullOrWhiteSpace(name))
                    return name;
            }

            // IHoverTip 的实际 HoverTip 实现经常通过接口暴露 Title/Description，
            // 具体类型本身不一定有可反射的公开属性。优先读取接口字段，避免
            // 回退到对象的 ToString()，否则会把类型名注入成预测内容。
            if (tip is HoverTip hoverTip)
            {
                if (!string.IsNullOrWhiteSpace(hoverTip.Description))
                    return StripRichTextTags(hoverTip.Description);
                if (!string.IsNullOrWhiteSpace(hoverTip.Title))
                    return StripRichTextTags(hoverTip.Title);
            }

            var t = tip.GetType();
            foreach (var propName in new[] { "Title", "Header", "Text" })
            {
                var prop = t.GetProperty(propName);
                if (prop == null) continue;
                var val = prop.GetValue(tip);
                switch (val)
                {
                    case LocString ls:
                        return SafeGetText(() => ls);
                    case string s when !string.IsNullOrEmpty(s):
                        return s;
                    case null:
                        continue;
                    default:
                        return val.ToString() ?? "";
                }
            }
            var fallback = tip.ToString() ?? "";
            return fallback.Contains("Prediction", StringComparison.OrdinalIgnoreCase) ? "" : fallback;
        }
        catch { return ""; }
    }

    /// <summary>
    /// Preserve the typed prediction object shape in addition to the legacy
    /// display string.  RandomForeseer exposes transform predictions as an
    /// ordered list of CardHoverTips/CardBundleHoverTips, but those tips do not
    /// contain a source-card identity.  We therefore retain the order and
    /// result cards while explicitly refusing to invent source/result pairs.
    /// </summary>
    private static Dictionary<string, object?>? BuildPredictionEntry(IHoverTip tip, int sequenceIndex)
    {
        try
        {
            var tipType = tip.GetType();
            PropertyInfo? FindProperty(string name)
            {
                for (var current = tipType; current != null; current = current.BaseType)
                {
                    var property = current.GetProperty(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                    if (property != null) return property;
                }
                return null;
            }

            var cardsProperty = FindProperty("Cards");
            if (cardsProperty?.GetValue(tip) is System.Collections.IEnumerable cards)
            {
                var models = cards.Cast<object>().OfType<CardModel>().ToList();
                if (models.Count > 0)
                {
                    var kind = FindProperty("Kind")?.GetValue(tip)?.ToString();
                    var serialized = models.Select(card =>
                    {
                        var info = BuildCardInfo(card);
                        info["PredictionSequenceIndex"] = sequenceIndex;
                        return (object?)info;
                    }).ToList();
                    return new Dictionary<string, object?>
                    {
                        ["PredictionType"] = kind != null && kind.Contains("Transform", StringComparison.OrdinalIgnoreCase)
                            ? "TransformResultSet" : "CardBundle",
                        ["SequenceIndex"] = sequenceIndex,
                        ["Cards"] = serialized,
                        ["CardIds"] = models.Select(card => card.Id.Entry).ToList(),
                        ["CardNames"] = models.Select(card => SafeGetText(() => card.Title)).ToList(),
                        ["PredictionKind"] = kind,
                        ["PredictionTipId"] = tip.Id,
                        ["PredictionTipType"] = tipType.FullName,
                        ["EvidenceSource"] = "RandomForeseer",
                        ["SourceTargetPairingAvailable"] = false,
                        ["PairingStatus"] = "ResultSetOnly",
                        ["ProcessMeaning"] = "按RandomForeseer导出的结果顺序；源牌尚未绑定"
                    };
                }
            }

            var cardProperty = FindProperty("Card");
            if (cardProperty?.GetValue(tip) is CardModel cardModel)
            {
                var info = BuildCardInfo(cardModel);
                info["PredictionSequenceIndex"] = sequenceIndex;
                return new Dictionary<string, object?>
                {
                    ["PredictionType"] = "CardResult",
                    ["SequenceIndex"] = sequenceIndex,
                    ["Card"] = info,
                    ["CardId"] = cardModel.Id.Entry,
                    ["CardName"] = SafeGetText(() => cardModel.Title),
                    ["PredictionTipId"] = tip.Id,
                    ["PredictionTipType"] = tipType.FullName,
                    ["EvidenceSource"] = "RandomForeseer",
                    ["SourceTargetPairingAvailable"] = false,
                    ["PairingStatus"] = "ResultOnly"
                };
            }

            // RandomForeseer creates relic/potion prediction tips by wrapping
            // the model's HoverTip.  That wrapper deliberately clears
            // CanonicalModel, so the old bridge saw only the localized
            // description and emitted PredictionText.  The description is
            // not an identity source: it can be shared by multiple models
            // and the Python evaluator consequently could not score the
            // concrete result.  Recover the model only when the localized
            // title maps to exactly one canonical game model.
            var modelEntry = BuildModelPredictionEntry(tip, sequenceIndex);
            if (modelEntry != null)
                return modelEntry;

            var text = ExtractTipText(tip);
            if (string.IsNullOrWhiteSpace(text)) return null;
            return new Dictionary<string, object?>
            {
                ["PredictionType"] = "PredictionText",
                ["SequenceIndex"] = sequenceIndex,
                ["Text"] = text,
                ["PredictionTipId"] = tip.Id,
                ["PredictionKey"] = GetPredictionKey(tip.Id),
                ["PredictionTipType"] = tipType.FullName,
                ["EvidenceSource"] = "RandomForeseer",
                ["SourceTargetPairingAvailable"] = false,
                ["PairingStatus"] = "TextOnly"
            };
        }
        catch { return null; }
    }

    private static string GetPredictionKey(string? tipId)
    {
        const string prefix = "RandomForeseer:Prediction:";
        if (tipId != null && tipId.StartsWith(prefix, StringComparison.Ordinal))
            return tipId[prefix.Length..];
        return tipId ?? string.Empty;
    }

    private static Dictionary<string, object?>? BuildModelPredictionEntry(IHoverTip tip, int sequenceIndex)
    {
        if (tip is not HoverTip hoverTip)
            return null;

        var title = StripRichTextTags(hoverTip.Title ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(title))
            return null;

        var description = StripRichTextTags(hoverTip.Description ?? string.Empty).Trim();
        var relics = ModelDb.AllRelics
            .Where(model => string.Equals(
                StripRichTextTags(SafeGetText(() => model.Title) ?? string.Empty).Trim(),
                title, StringComparison.Ordinal))
            .ToList();
        if (relics.Count == 1)
        {
            var relic = relics[0];
            return new Dictionary<string, object?>
            {
                ["PredictionType"] = "RelicResult",
                ["SequenceIndex"] = sequenceIndex,
                ["RelicId"] = SafeGetText(() => relic.Id.Entry),
                ["RelicName"] = SafeGetText(() => relic.Title),
                ["RelicDescription"] = SafeGetText(() => relic.DynamicDescription),
                ["Description"] = description,
                ["PredictionTipId"] = tip.Id,
                ["PredictionTipType"] = tip.GetType().FullName,
                ["EvidenceSource"] = "RandomForeseer",
                ["IdentityEvidence"] = "CanonicalModelCatalogExactTitle",
                ["SourceTargetPairingAvailable"] = false,
                ["PairingStatus"] = "ResultOnly"
            };
        }

        var potions = ModelDb.AllPotions
            .Where(model => string.Equals(
                StripRichTextTags(SafeGetText(() => model.Title) ?? string.Empty).Trim(),
                title, StringComparison.Ordinal))
            .ToList();
        if (potions.Count == 1)
        {
            var potion = potions[0];
            return new Dictionary<string, object?>
            {
                ["PredictionType"] = "PotionResult",
                ["SequenceIndex"] = sequenceIndex,
                ["PotionId"] = SafeGetText(() => potion.Id.Entry),
                ["PotionName"] = SafeGetText(() => potion.Title),
                ["PotionDescription"] = SafeGetText(() => potion.DynamicDescription),
                ["Description"] = description,
                ["PredictionTipId"] = tip.Id,
                ["PredictionTipType"] = tip.GetType().FullName,
                ["EvidenceSource"] = "RandomForeseer",
                ["IdentityEvidence"] = "CanonicalModelCatalogExactTitle",
                ["SourceTargetPairingAvailable"] = false,
                ["PairingStatus"] = "ResultOnly"
            };
        }

        // Ambiguous or non-model prediction text remains text-only.  Do not
        // guess an entity merely because the title happens to look useful.
        return null;
    }
}
