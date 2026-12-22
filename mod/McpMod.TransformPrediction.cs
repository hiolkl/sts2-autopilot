using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Random;

namespace STS2_MCP;

public static partial class McpMod
{
    /// <summary>
    /// 适配新旧两版 RandomForeseer 的变牌顺序预测器。
    /// 新版（0.17.0+）通过 _prediction.PredictNext(card, realRng.Clone()) 无副作用推演；
    /// 旧版通过 Reset() + PredictNext(card) 推演。
    /// </summary>
    private static bool TryCreateTransformOrderEvaluator(
        object predictorTarget,
        out Func<CardModel[], CardModel[]> evaluateOrder,
        out Action resetAfter,
        out string sourceLabel)
    {
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        var predictorType = predictorTarget.GetType();

        // 新版 RandomForeseer：DeckTransformPreviewPredictor 内部持有 _prediction 与 <realRng>P（或 Rng 字段）
        var predictionField = predictorType.GetField("_prediction", flags);
        var predictionObj = predictionField?.GetValue(predictorTarget);
        var rngField = predictorType.GetField("<realRng>P", flags)
            ?? predictorType.GetFields(flags).FirstOrDefault(f => f.FieldType == typeof(Rng));
        var realRng = rngField?.GetValue(predictorTarget) as Rng;
        var predictionPredictNext = predictionObj?.GetType().GetMethod(
            "PredictNext", flags, null, new[] { typeof(CardModel), typeof(Rng) }, null);

        if (predictionObj != null && realRng != null && predictionPredictNext != null)
        {
            evaluateOrder = path =>
            {
                var clonedRng = new Rng(realRng.ToSerializable());
                return path.Select(source =>
                    predictionPredictNext.Invoke(predictionObj, new object[] { source, clonedRng }) as CardModel
                    ?? throw new InvalidOperationException("变牌预测未返回完整替换结果"))
                    .ToArray();
            };
            resetAfter = static () => { };
            sourceLabel = "RandomForeseer.DeckTransformPreviewPredictor._prediction.PredictNext";
            return true;
        }

        // 旧版 RandomForeseer 回退：Reset() + PredictNext(CardModel)
        var resetMethod = predictorType.GetMethod("Reset", flags);
        var predictNextMethod = predictorType.GetMethod("PredictNext", flags, null, new[] { typeof(CardModel) }, null)
            ?? predictorType.GetMethod("PredictNext", flags);
        if (resetMethod != null && predictNextMethod != null)
        {
            evaluateOrder = path =>
            {
                resetMethod.Invoke(predictorTarget, null);
                return path.Select(source => predictNextMethod.Invoke(predictorTarget, new object[] { source }))
                    .Select(value => value?.GetType().GetProperty("Replacement")?.GetValue(value) as CardModel
                        ?? throw new InvalidOperationException("变牌预测未返回完整替换结果"))
                    .ToArray();
            };
            resetAfter = () => resetMethod.Invoke(predictorTarget, null);
            sourceLabel = "RandomForeseer.DeckTransformPreviewPredictor.Reset/PredictNext";
            return true;
        }

        evaluateOrder = static _ => Array.Empty<CardModel>();
        resetAfter = static () => { };
        sourceLabel = "RandomForeseerUnavailable";
        return false;
    }

    private static Dictionary<string, object?> BuildTransformSequencePrediction(
        Dictionary<int, CardModel> targets, int[] prefix, int required,
        Func<CardModel[], CardModel[]> evaluateOrder, Action resetAfter, string sourceLabel)
    {
        var cards = new List<Dictionary<string, object?>>();
        var cardRefs = new Dictionary<string, int>(StringComparer.Ordinal);
        var groups = new Dictionary<string, Dictionary<string, object?>>(StringComparer.Ordinal);
        int Ref(CardModel card)
        {
            var snapshot = BuildCardInfo(card);
            var key = System.Text.Json.JsonSerializer.Serialize(snapshot);
            if (cardRefs.TryGetValue(key, out var existing)) return existing;
            var index = cards.Count;
            snapshot["prediction_ref"] = index;
            cards.Add(snapshot); cardRefs[key] = index;
            return index;
        }
        try
        {
            var result = TransformSequencePlanner.Search(targets.Keys.ToArray(), prefix, required,
                order => evaluateOrder(order.Select(index => targets[index]).ToArray()));
            foreach (var plan in result.Plans)
            {
                var refs = plan.Replacements.Select(Ref).ToArray();
                var key = string.Join(",", refs);
                if (!groups.TryGetValue(key, out var group))
                {
                    group = new Dictionary<string, object?> { ["result_refs"] = refs, ["orders"] = new List<int[]>() };
                    groups[key] = group;
                }
                ((List<int[]>)group["orders"]!).Add(plan.Order);
            }
            return new()
            {
                ["status"] = result.Plans.Count > 0 ? "ready" : "unavailable",
                ["coverage"] = result.Exhaustive ? "complete" : "bounded",
                ["required_count"] = required, ["selected_prefix"] = prefix,
                ["source"] = sourceLabel,
                ["mutates_live_rng"] = false, ["failed_branches"] = result.Failed,
                ["result_cards"] = cards, ["outcome_groups"] = groups.Values.ToList(),
                ["meaning"] = "orders是当前页面源牌索引的完整有序列表，包含已选前缀；result_refs逐步对应替换结果。每组选择一个顺序，不把各组结果全部取得。"
            };
        }
        finally { resetAfter(); }
    }
}
