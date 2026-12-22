using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;

namespace STS2_MCP;

/// <summary>枚举合法实例顺序；每个分支交给隔离的原生预测器，不按卡名或收益筛选。</summary>
public static class TransformSequencePlanner
{
    public sealed record Plan<T>(int[] Order, T[] Replacements);
    public sealed record SearchResult<T>(List<Plan<T>> Plans, bool Exhaustive, int Failed);

    public static SearchResult<T> Search<T>(int[] available, int[] prefix, int required,
        Func<int[], T[]> predict, int maxPlans = 512, int budgetMs = 150)
    {
        var plans = new List<Plan<T>>();
        if (required < 1 || prefix.Length > required || available.Distinct().Count() != available.Length
            || prefix.Distinct().Count() != prefix.Length || prefix.Any(i => !available.Contains(i))
            || required > available.Length) return new(plans, false, 0);
        var clock = Stopwatch.StartNew();
        var path = prefix.ToList();
        var exhaustive = true;
        var failed = 0;
        var attempted = 0;
        void Visit()
        {
            if (attempted >= maxPlans || clock.ElapsedMilliseconds >= budgetMs) { exhaustive = false; return; }
            if (path.Count == required)
            {
                attempted++;
                try
                {
                    var order = path.ToArray();
                    var results = predict(order);
                    if (results.Length != required) { failed++; return; }
                    plans.Add(new(order, results));
                }
                catch { failed++; }
                return;
            }
            foreach (var index in available)
            {
                if (path.Contains(index)) continue;
                path.Add(index); Visit(); path.RemoveAt(path.Count - 1);
                if (!exhaustive) break;
            }
        }
        Visit();
        return new(plans, exhaustive && failed == 0, failed);
    }
}
