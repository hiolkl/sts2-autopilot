using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;

namespace STS2_MCP;

/// <summary>按首笔购买轮流展开隔离状态，不按商品强弱筛选；每个已展开前缀均可作为离店方案。</summary>
public static class MerchantSequencePlanner
{
    public const int DefaultMaxPlans = 192;
    public const int DefaultMaxSteps = 6;
    public const int DefaultBudgetMs = 200;
    public sealed record Transition<TState, TStep>(TState State, TStep Step, string? StopReason = null);
    public sealed record Plan<TStep>(TStep[] Steps, string? StopReason);
    public sealed record Result<TStep>(List<Plan<TStep>> Plans, bool Exhaustive, int Failed);

    public static Result<TStep> Search<TState, TStep>(TState initial, Func<TState, int[]> available,
        Func<TState, int, Transition<TState, TStep>> purchase, Func<TState, string> key,
        int maxPlans = DefaultMaxPlans, int maxSteps = DefaultMaxSteps, int budgetMs = DefaultBudgetMs)
    {
        var clock = Stopwatch.StartNew();
        var plans = new List<Plan<TStep>>();
        var seen = new HashSet<string> { key(initial) };
        var lanes = new Queue<Stack<(TState State, TStep[] Steps, int Slot)>>();
        foreach (var slot in available(initial)) {
            var lane = new Stack<(TState, TStep[], int)>();
            lane.Push((initial, Array.Empty<TStep>(), slot)); lanes.Enqueue(lane);
        }
        var exhaustive = true;
        var failed = 0;
        while (lanes.Count > 0) {
            if (plans.Count >= maxPlans || clock.ElapsedMilliseconds >= budgetMs) { exhaustive = false; break; }
            var lane = lanes.Dequeue();
            var next = lane.Pop();
            try {
                var result = purchase(next.State, next.Slot);
                var steps = next.Steps.Append(result.Step).ToArray();
                if (seen.Add(key(result.State))) {
                    plans.Add(new(steps, result.StopReason));
                    if (result.StopReason == null) {
                        var slots = available(result.State);
                        if (steps.Length >= maxSteps) { if (slots.Length > 0) exhaustive = false; }
                        else foreach (var slot in slots.AsEnumerable().Reverse()) lane.Push((result.State, steps, slot));
                    } else exhaustive = false;
                }
            } catch { failed++; exhaustive = false; }
            if (lane.Count > 0) lanes.Enqueue(lane);
        }
        return new(plans, exhaustive, failed);
    }
}
