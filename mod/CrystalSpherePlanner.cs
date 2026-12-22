using System;
using System.Collections.Generic;
using System.Linq;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace STS2_MCP;

// Operates on copied values only. No game objects, predictor state or RNG are accessed here.
internal static class CrystalSpherePlanner
{
    internal record Item(string Kind, BigInteger Cells, int Cost, string FixedReward);
    internal record Board(int Width, int Height, BigInteger Hidden, int Left, string Context,
        Item[] Items, int[] Revealed, int Offset, int PotionCount, int[] Locks,
        Dictionary<string, string[]> Predictions, string[] Tools);
    internal record Step(string tool, int x, int y, string expected_state, string next_state);
    internal record Plan(int index, Step[] steps, string[] rewards);
    internal record Result(Plan[] plans, bool exhaustive, int expanded_states, int distinct_outcomes);
    private record Move(string Tool, int Cell);
    private record Node(BigInteger Hidden, int[] Order, Move[] Moves);

    internal static string Hash(string text) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text)))[..24];
    private static int Column(string kind) => kind switch { "rare" => 0, "uncommon" => 1, "common" => 2, "relic" => 3, _ => -1 };
    internal static string StateKey(Board b, BigInteger hidden, int[] order, int left)
    {
        int offset = b.Offset, potions = b.PotionCount;
        int[] locks = (int[])b.Locks.Clone();
        foreach (int i in order.Skip(b.Revealed.Length))
        {
            var item = b.Items[i];
            if (item.Kind.EndsWith("potion"))
            {
                potions++; offset++;
                for (int c = 0; c < locks.Length; c++) if (locks[c] >= 0) locks[c]++;
            }
            else
            {
                int c = Column(item.Kind);
                if (c >= 0) locks[c] = offset;
                offset += item.Cost;
            }
        }
        return Hash($"{b.Context}|{hidden:X}|{left}|{string.Join(',', order)}|{offset}|{potions}|{string.Join(',', locks)}");
    }
    internal static string Key(Board b) => StateKey(b, b.Hidden, b.Revealed, b.Left);

    // Matches GetAdjacentCells: horizontal, vertical, diagonals, then the center.
    internal static int[] ClearOrder(int width, int height, int x, int y, string tool)
    {
        var points = new List<(int x, int y)>();
        if (tool == "big")
        {
            points.Add((x - 1, y)); points.Add((x + 1, y));
            points.Add((x, y - 1)); points.Add((x, y + 1));
            for (int i = -1; i <= 1; i += 2)
                for (int j = -1; j <= 1; j += 2) points.Add((x + i, y + j));
        }
        points.Add((x, y));
        return points.Where(p => p.x >= 0 && p.x < width && p.y >= 0 && p.y < height)
            .Select(p => p.y * width + p.x).ToArray();
    }

    private static Node Click(Board b, Node n, int cell, string tool)
    {
        var hidden = n.Hidden;
        var order = n.Order.ToList();
        foreach (int c in ClearOrder(b.Width, b.Height, cell % b.Width, cell / b.Width, tool))
        {
            var bit = BigInteger.One << c;
            if ((hidden & bit) == 0) continue;
            hidden &= ~bit;
            for (int i = 0; i < b.Items.Length; i++)
                if ((b.Items[i].Cells & bit) != 0 && (b.Items[i].Cells & hidden) == 0 && !order.Contains(i)) order.Add(i);
        }
        return new Node(hidden, order.ToArray(), [.. n.Moves, new Move(tool, cell)]);
    }

    private static Step[] BindSteps(Board b, Move[] moves)
    {
        var node = new Node(b.Hidden, b.Revealed, []);
        var steps = new List<Step>();
        foreach (var move in moves)
        {
            var next = Click(b, node, move.Cell, move.Tool);
            steps.Add(new(move.Tool, move.Cell % b.Width, move.Cell / b.Width,
                StateKey(b, node.Hidden, node.Order, b.Left - steps.Count),
                StateKey(b, next.Hidden, next.Order, b.Left - steps.Count - 1)));
            node = next;
        }
        return steps.ToArray();
    }

    internal static string[]? Rewards(Board b, int[] order)
    {
        int futurePotions = order.Skip(b.Revealed.Length).Count(i => b.Items[i].Kind.EndsWith("potion"));
        int offset = b.Offset + futurePotions, potionIndex = 0;
        var result = new List<string>();
        for (int pos = 0; pos < order.Length; pos++)
        {
            var item = b.Items[order[pos]];
            string reward;
            if (item.Kind.EndsWith("potion"))
            {
                if (!b.Predictions.TryGetValue(item.Kind, out var entries) || potionIndex >= entries.Length) return null;
                reward = entries[potionIndex++];
            }
            else if (Column(item.Kind) is int c && c >= 0)
            {
                int at = pos < b.Revealed.Length ? b.Locks[c] + futurePotions : offset;
                if (at < 0 || !b.Predictions.TryGetValue(item.Kind, out var entries) || at >= entries.Length) return null;
                reward = entries[at];
            }
            else reward = item.FixedReward;
            if (string.IsNullOrEmpty(reward)) return null;
            result.Add(reward);
            if (pos >= b.Revealed.Length && !item.Kind.EndsWith("potion")) offset += item.Cost;
        }
        return result.ToArray();
    }

    // Round-robin across mechanical outcome groups; there is no card/relic strength score.
    private static List<T> Spread<T>(IEnumerable<T> values, int limit, Func<T, string> group, Func<T, string> key)
    {
        var queues = values.GroupBy(group).OrderBy(g => Hash(g.Key), StringComparer.Ordinal)
            .Select(g => new Queue<T>(g.OrderBy(v => Hash(key(v)), StringComparer.Ordinal))).ToList();
        var selected = new List<T>();
        while (selected.Count < limit && queues.Count > 0)
        {
            for (int i = 0; i < queues.Count && selected.Count < limit; i++)
                if (queues[i].Count > 0) selected.Add(queues[i].Dequeue());
            queues.RemoveAll(q => q.Count == 0);
        }
        return selected;
    }

    internal static Result Search(Board b, int frontierLimit = 512, int planLimit = 96)
    {
        var frontier = new List<Node> { new(b.Hidden, b.Revealed, []) };
        bool exhaustive = true;
        int expanded = 0;
        for (int left = b.Left; left > 0; left--)
        {
            var next = new Dictionary<string, Node>();
            foreach (var n in frontier)
                for (int c = 0; c < b.Width * b.Height; c++)
                    if ((n.Hidden & (BigInteger.One << c)) != 0)
                        foreach (string tool in b.Tools)
                        {
                            var child = Click(b, n, c, tool);
                            next.TryAdd($"{child.Hidden:X}/{string.Join(',', child.Order)}", child);
                            expanded++;
                        }
            if (left == 1) { frontier = next.Values.ToList(); break; }
            if (next.Count > frontierLimit)
            {
                exhaustive = false;
                frontier = Spread(next.Values, frontierLimit,
                    n => string.Join(',', n.Order.Select(i => b.Items[i].Kind)),
                    n => $"{n.Hidden:X}/{string.Join(',', n.Order)}");
            }
            else frontier = next.Values.ToList();
        }
        var outcomes = new Dictionary<string, (Node node, string[] rewards)>();
        foreach (var n in frontier)
        {
            var rewards = Rewards(b, n.Order);
            if (rewards == null) { exhaustive = false; continue; }
            outcomes.TryAdd(string.Join('|', rewards.Order(StringComparer.Ordinal)), (n, rewards));
        }
        if (outcomes.Count > planLimit) exhaustive = false;
        var plans = Spread(outcomes.Values, planLimit,
            v => string.Join(',', v.node.Order.Select(i => b.Items[i].Kind).Order(StringComparer.Ordinal)),
            v => string.Join('|', v.rewards.Order(StringComparer.Ordinal)));
        return new Result(plans.Select((v, i) => new Plan(i, BindSteps(b, v.node.Moves), v.rewards)).ToArray(),
            exhaustive, expanded, outcomes.Count);
    }
}
