using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Text.Json;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Map;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    private sealed record MapRouteDrawing(string RunSessionId, string Seed, int Act, MapCoord[] Route);
    private static NMapDrawings? _routeDrawingOwner;
    private static Line2D? _routeDrawingLine;
    private static string? _routeDrawingKey;

    private static MapRouteDrawing? ReadMapRouteDrawing(HttpListenerRequest request)
    {
        if (!request.HasEntityBody) return null;
        if (request.ContentLength64 < 0 || request.ContentLength64 > 8192)
            throw new InvalidOperationException("Invalid map route request size");
        using var document = JsonDocument.Parse(new StreamReader(request.InputStream).ReadToEnd());
        var root = document.RootElement;
        var id = root.GetProperty("run_session_id").GetString();
        var seed = root.GetProperty("seed").GetString();
        var act = root.GetProperty("act").GetInt32();
        var route = root.GetProperty("route").EnumerateArray()
            .Select(point => new MapCoord(point.GetProperty("x").GetInt32(), point.GetProperty("y").GetInt32())).ToArray();
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(seed) || act < 1 || act > 3
            || route.Length < 1 || route.Length > 64 || route.Distinct().Count() != route.Length)
            throw new InvalidOperationException("Invalid map route identity or path");
        return new MapRouteDrawing(id, seed, act, route);
    }

    private static void ApplyMapRouteDrawing(MapRouteDrawing request)
    {
        var run = RunManager.Instance.DebugOnlyGetState();
        if (run == null || IsMultiplayerRun() || CombatManager.Instance.IsInProgress
            || GetRunIdentityScope(run).RunSessionId != request.RunSessionId || run.Rng.StringSeed != request.Seed
            || run.CurrentActIndex + 1 != request.Act)
            throw new InvalidOperationException("Map route does not belong to the current singleplayer act");
        if (Engine.GetMainLoop() is not SceneTree tree) throw new InvalidOperationException("Scene tree unavailable");
        var button = FindOfficialMapShareButton(tree.Root) ?? throw new InvalidOperationException("Map is not visible");
        Node? parent = button;
        while (parent != null && parent is not NMapScreen) parent = parent.GetParent();
        var map = parent as NMapScreen ?? throw new InvalidOperationException("Map screen unavailable");
        var points = typeof(NMapScreen).GetField("_mapPointDictionary", BindingFlags.Instance | BindingFlags.NonPublic)
            ?.GetValue(map) as Dictionary<MapCoord, NMapPoint> ?? throw new InvalidOperationException("Map points unavailable");
        var nodes = request.Route.Select(coord => points.TryGetValue(coord, out var point) ? point
            : throw new InvalidOperationException("Route contains an unknown map point")).ToArray();
        var current = run.VisitedMapCoords.LastOrDefault();
        if (run.VisitedMapCoords.Count > 0 && request.Route[0] != current)
            throw new InvalidOperationException("Route must begin at the current map point");
        var ordinary = points.Values.SelectMany(node => GetOrdinaryMapTargets(run.Map, node.Point)
            .Select(child => (From: node.Point.coord, To: child.coord))).ToHashSet();
        var traversal = ReadMapTraversal(run);
        if (MapRouteLegality.Cost(request.Route, ordinary, traversal?.ExtraEdges ?? new(), traversal?.RemainingUses) == null)
            throw new InvalidOperationException("Route contains disconnected map points or exceeds remaining travel uses");
        var drawings = map.Drawings;
        if (drawings.IsLocalDrawing()) throw new InvalidOperationException("Player is currently drawing");
        var key = request.RunSessionId + ":" + request.Act + ":" + string.Join(";", request.Route.Select(coord => $"{coord.col},{coord.row}"));
        if (_routeDrawingOwner == drawings && _routeDrawingKey == key && GodotObject.IsInstanceValid(_routeDrawingLine)) return;
        if (GodotObject.IsInstanceValid(_routeDrawingLine)) _routeDrawingLine!.Free();
        _routeDrawingLine = null;
        _routeDrawingOwner = drawings;
        _routeDrawingKey = null;
        Vector2 Position(NMapPoint node)
        {
            var local = node is NNormalMapPoint ? Vector2.Zero : node.Size * 0.5f;
            return drawings.GetGlobalTransform().AffineInverse() * (node.GetGlobalTransform() * local);
        }
        drawings.BeginLineLocal(Position(nodes[0]), DrawingMode.Drawing);
        try
        {
            var states = typeof(NMapDrawings).GetField("_drawingStates", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(drawings) as IEnumerable ?? throw new InvalidOperationException("Native drawing state unavailable");
            foreach (var state in states)
                if (state.GetType().GetField("currentlyDrawingLine")?.GetValue(state) is Line2D line) _routeDrawingLine = line;
            if (_routeDrawingLine == null) throw new InvalidOperationException("Native route line unavailable");
            for (var i = 1; i < nodes.Length; i++) drawings.UpdateCurrentLinePositionLocal(Position(nodes[i]));
            _routeDrawingKey = key;
        }
        finally { drawings.StopLineLocal(); }
    }
}
