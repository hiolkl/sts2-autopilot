using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Events;
using MegaCrit.Sts2.Core.Extensions;
using MegaCrit.Sts2.Core.Map;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Models.Events;
using MegaCrit.Sts2.Core.Models.Relics;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    /// <summary>
    /// Produces the two C3.2 map facts using game-native objects only.
    /// The helper reads the live map and creates local lists/maps; it never
    /// invokes AfterObtained, Hook, RunManager.GenerateMap, or mutates state.
    /// </summary>
    private static Dictionary<string, object?>? BuildAncientMapOracleFacts(
        AncientEventModel ancient, EventOption? liveOption, Player player)
    {
        if (liveOption?.Relic == null || player?.RunState == null)
            return null;

        var relic = liveOption.Relic;
        var relicId = SafeGetText(() => relic.Id.Entry)?.ToUpperInvariant();
        if (relicId is not ("FUR_COAT" or "GOLDEN_COMPASS"))
            return null;

        if (player.RunState is not RunState runState)
            return null;
        var facts = new Dictionary<string, object?>
        {
            ["AncientId"] = SafeGetText(() => ancient.Id.Entry),
            ["SourceOptionTextKey"] = SafeGetText(() => liveOption.TextKey),
            ["RelicId"] = relicId,
            ["ProjectionExact"] = true,
            ["ProjectionSource"] = "GAME_RUNTIME_EXACT",
            ["OracleSource"] = "GAME_RUNTIME_NATIVE_MAP_HELPER",
            ["ActIndex"] = runState.CurrentActIndex,
            ["MapOracleUsesAncientId"] = true,
            ["MapOracleUsesRelicId"] = true,
            ["MapOracleIndexBindingAuthoritative"] = false,
            ["MapOracleDisplayNameBindingAuthoritative"] = false,
            ["LiveStateMutated"] = false,
        };

        if (relicId == "FUR_COAT")
            return BuildFurCoatFacts(facts, runState, player, relic);

        return BuildGoldenCompassFacts(facts, runState, player);
    }

    private static Dictionary<string, object?>? BuildFurCoatFacts(
        Dictionary<string, object?> facts, RunState runState, Player player, RelicModel relic)
    {
        var map = runState.Map;
        if (map == null)
        {
            facts["ProjectionExact"] = false;
            facts["UnresolvedReason"] = "FUR_COAT_ORACLE_NOT_AVAILABLE";
            return facts;
        }

        // This is the exact source predicate from FurCoat.AddMarkedRooms:
        // Monster/Elite points without an existing FurCoat quest, preserving
        // ActMap.GetAllMapPoints() enumeration order before UnstableShuffle.
        var candidates = map.GetAllMapPoints()
            .Where(point => (point.PointType == MapPointType.Monster || point.PointType == MapPointType.Elite)
                && !point.Quests.Any(quest => quest is FurCoat))
            .ToList();
        var rng = new MegaCrit.Sts2.Core.Random.Rng(player, relic.Id, 0uL);
        candidates.UnstableShuffle(rng);
        var count = 8;
        try
        {
            var value = relic.DynamicVars["Combats"].IntValue;
            if (value >= 0) count = value;
        }
        catch { }

        var marked = candidates.Take(count).Select(point => new Dictionary<string, object?>
        {
            ["col"] = point.coord.col,
            ["row"] = point.coord.row,
            ["type"] = point.PointType.ToString(),
        }).ToList();

        facts["ProjectionType"] = "MARKED_NODES";
        facts["FurCoatCandidateRoomTypes"] = new[] { "Monster", "Elite" };
        facts["FurCoatSelectionMaxCount"] = count;
        facts["FurCoatSelectionWithoutReplacement"] = true;
        facts["FurCoatShuffleMethod"] = "GameNative.UnstableShuffle";
        facts["FurCoatRngConstructor"] = "Rng(Player, RelicId, 0uL)";
        facts["FurCoatRngSeedInputs"] = new[] { "RunState.Rng.Seed", "PlayerSlotIndex", "RelicId.Entry", "0uL" };
        facts["FurCoatOracleMutatesLiveMap"] = false;
        facts["FurCoatOracleMutatesLiveRng"] = false;
        facts["FurCoatOracleMutatesLiveRunState"] = false;
        facts["MarkedMapNodes"] = marked;
        facts["MarkedNodeCount"] = marked.Count;
        facts["FurCoatCandidateOrderMatchesSource"] = true;
        facts["OracleFingerprint"] = HashFacts("FUR_COAT", runState, player, relic.Id.Entry,
            string.Join(";", marked.Select(node => $"{node["col"]},{node["row"]}")));
        return facts;
    }

    private static Dictionary<string, object?> BuildGoldenCompassFacts(
        Dictionary<string, object?> facts, RunState runState, Player player)
    {
        // GoldenPathActMap is the exact map returned by GoldenCompass's
        // ModifyGeneratedMap. Its constructor is deterministic and does not
        // consume an RNG. We serialize a detached map view and filter stale
        // visited coordinates exactly as RunState.RemoveStaleVisitedMapCoords.
        var map = new GoldenPathActMap(runState);
        var visited = runState.VisitedMapCoords.Where(map.HasPoint).ToList();
        var projected = SerializeOracleMap(map, visited, runState.CurrentActIndex);
        facts["ProjectionType"] = "REGENERATED_MAP";
        facts["ProjectedMap"] = projected;
        facts["GoldenCompassAfterObtainedSequence"] = new[]
        {
            "GoldenPathAct=CurrentActIndex", "RunManager.GenerateMap", "GoldenPathActMap",
            "RemoveStaleVisitedMapCoords", "MapAssigned"
        };
        facts["GoldenCompassMapGenerator"] = "MegaCrit.Sts2.Core.Map.GoldenPathActMap";
        facts["GoldenCompassMapGeneratorRngSources"] = Array.Empty<string>();
        facts["GoldenCompassCallbackDirectlyUsesRng"] = false;
        facts["GoldenCompassPostMapOutcomeRngDependent"] = false;
        facts["GoldenCompassRegenerationStartsFromScratch"] = true;
        facts["GoldenCompassPreservesCurrentProgress"] = true;
        facts["GoldenCompassPreservesVisitedNodes"] = true;
        facts["GoldenCompassPreservesCurrentNode"] = true;
        facts["GoldenCompassRebuildsFutureOnly"] = false;
        facts["GoldenCompassModifiesConnectivity"] = true;
        facts["GoldenCompassModifiesRoomTypes"] = true;
        facts["GoldenCompassOracleDeterministic"] = true;
        facts["GoldenCompassOracleMutatesLiveMap"] = false;
        facts["GoldenCompassOracleMutatesLiveRng"] = false;
        facts["GoldenCompassOracleMutatesLiveRunState"] = false;
        facts["OracleFingerprint"] = HashFacts("GOLDEN_COMPASS", runState, player, "GoldenPathActMap", runState.CurrentActIndex.ToString());
        facts["ProjectedMapFingerprint"] = HashProjectedMap(projected);
        return facts;
    }

    private static Dictionary<string, object?> SerializeOracleMap(
        ActMap map, IReadOnlyCollection<MegaCrit.Sts2.Core.Map.MapCoord> visited, int actIndex)
    {
        var nodes = new List<Dictionary<string, object?>> { BuildMapNode(map.StartingMapPoint, map) };
        nodes.AddRange(map.GetAllMapPoints().Select(point => BuildMapNode(point, map)));
        nodes.Add(BuildMapNode(map.BossMapPoint, map));
        if (map.SecondBossMapPoint != null)
            nodes.Add(BuildMapNode(map.SecondBossMapPoint, map));

        var visitedList = visited.Select(coord => new Dictionary<string, object?>
        {
            ["col"] = coord.col, ["row"] = coord.row,
            ["type"] = map.GetPoint(coord)?.PointType.ToString()
        }).ToList();
        MapCoord? current = visited.Count > 0 ? visited.Last() : null;
        var currentPosition = current.HasValue
            ? new Dictionary<string, object?>
            {
                ["col"] = current.Value.col, ["row"] = current.Value.row,
                ["type"] = map.GetPoint(current.Value)?.PointType.ToString()
            }
            : null;
        var anchor = current.HasValue ? map.GetPoint(current.Value) : map.StartingMapPoint;
        var next = (anchor?.Children ?? Enumerable.Empty<MapPoint>())
            .OrderBy(point => point.coord.col)
            .Select((point, index) => new Dictionary<string, object?>
            {
                ["index"] = index, ["col"] = point.coord.col, ["row"] = point.coord.row,
                ["type"] = point.PointType.ToString(),
                ["leads_to"] = point.Children.OrderBy(child => child.coord.col)
                    .Select(child => new Dictionary<string, object?>
                    {
                        ["col"] = child.coord.col, ["row"] = child.coord.row,
                        ["type"] = child.PointType.ToString()
                    }).ToList()
            }).ToList();
        return new Dictionary<string, object?>
        {
            ["act_index"] = actIndex,
            ["current_position"] = currentPosition,
            ["visited"] = visitedList,
            ["next_options"] = next,
            ["nodes"] = nodes,
            ["boss"] = new Dictionary<string, object?>
            {
                ["col"] = map.BossMapPoint.coord.col, ["row"] = map.BossMapPoint.coord.row
            },
            ["unknown_room_type_override"] = "Event"
        };
    }

    private static string HashFacts(string relicId, RunState runState, Player player, string source, string detail)
    {
        var value = $"{relicId}|{runState.Rng.Seed}|{runState.GetPlayerSlotIndex(player)}|{runState.CurrentActIndex}|{source}|{detail}";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    }

    private static string HashProjectedMap(Dictionary<string, object?> projected)
    {
        // This is a projected-map fingerprint, deliberately separate from
        // OracleFingerprint (which identifies the source inputs).
        var value = string.Join("|", (projected["nodes"] as IEnumerable<Dictionary<string, object?>> ?? Array.Empty<Dictionary<string, object?>>())
            .Select(node => $"{node["col"]},{node["row"]}:{node["type"]}"));
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    }
}
