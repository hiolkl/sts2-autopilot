using System;
using System.Collections.Generic;
using System.Linq;
using MegaCrit.Sts2.Core.Map;
using MegaCrit.Sts2.Core.Models.Relics;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    // 与NMapScreen的末行/双Boss分支一致；其他节点交给原生MapTravel。
    private static IEnumerable<MapPoint> GetNativeMapTargets(RunState run, MapPoint from)
    {
        if (from.coord == run.Map.BossMapPoint.coord && run.Map.SecondBossMapPoint is { } second) return new[] { second };
        if (from.coord.row == run.Map.GetRowCount() - 1) return new[] { run.Map.BossMapPoint };
        return MapTravel.GetTravelablePointsFrom(run, from);
    }

    private static IEnumerable<MapPoint> GetOrdinaryMapTargets(ActMap map, MapPoint from)
    {
        if (from.coord == map.BossMapPoint.coord && map.SecondBossMapPoint is { } second) return new[] { second };
        if (from.coord.row == map.GetRowCount() - 1) return new[] { map.BossMapPoint };
        return from.Children;
    }

    private sealed record MapTraversalSnapshot(int? RemainingUses, Dictionary<string, object?> Facts,
        HashSet<(MapCoord From, MapCoord To)> ExtraEdges);

    private static MapTraversalSnapshot? ReadMapTraversal(RunState run)
    {
        var listeners = run.IterateHookListeners(null).ToArray();
        var boots = listeners.OfType<WingedBoots>().ToArray();
        var active = listeners.Where(model => model.ShouldAllowFreeTravel()).ToArray();
        if (boots.Length == 0 && active.Length == 0) return null;
        // 未知Mod的消耗规则不能推断为无限或与靴子共用预算。
        int? remaining = active.Any(model => model is not WingedBoots) || boots.Length > 1
            ? null : boots.Sum(model => Math.Max(0, model.DisplayAmount));
        var providers = boots.Select(model => new Dictionary<string, object?>
        {
            ["id"] = model.Id.Entry, ["name"] = SafeGetText(() => model.Title),
            ["remaining_uses"] = Math.Max(0, model.DisplayAmount)
        }).ToList();
        foreach (var model in active.Where(model => model is not WingedBoots))
            providers.Add(new Dictionary<string, object?> { ["id"] = model.Id.Entry, ["remaining_uses"] = null });
        var extra = new HashSet<(MapCoord From, MapCoord To)>();
        if (active.Length > 0)
            foreach (var from in run.Map.GetAllMapPoints().Prepend(run.Map.StartingMapPoint).Distinct())
                foreach (var to in GetNativeMapTargets(run, from))
                    if (!GetOrdinaryMapTargets(run.Map, from).Any(child => child.coord == to.coord)) extra.Add((from.coord, to.coord));
        var facts = new Dictionary<string, object?>
        {
            ["source"] = "MapTravel.GetTravelablePointsFrom",
            ["free_travel"] = new Dictionary<string, object?>
            {
                ["remaining_uses"] = remaining, ["scope"] = "run",
                ["consumption"] = "non_connected_transition", ["providers"] = providers
            },
            ["extra_edges"] = extra.OrderBy(edge => edge.From.row).ThenBy(edge => edge.From.col).ThenBy(edge => edge.To.col)
                .Select(edge => new { from = new[] { edge.From.col, edge.From.row }, to = new[] { edge.To.col, edge.To.row } }).ToArray()
        };
        return new MapTraversalSnapshot(remaining, facts, extra);
    }
}
