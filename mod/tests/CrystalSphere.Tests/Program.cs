using System.Numerics;
using System.Diagnostics;
using System.Text.Json;
using STS2_MCP;
using P = STS2_MCP.CrystalSpherePlanner;

int checks = 0;
void Check(bool ok, string message) { checks++; if (!ok) throw new Exception(message); }
BigInteger Bits(params int[] cells) => cells.Aggregate(BigInteger.Zero, (m, c) => m | (BigInteger.One << c));
Dictionary<string, string[]> Table() => new[] { "rare", "uncommon", "common", "relic", "common_potion", "rare_potion" }
    .ToDictionary(k => k, k => Enumerable.Range(0, 40).Select(i => k + i).ToArray());
P.Board Board(int width, int height, int left, params P.Item[] items) => new(width, height,
    (BigInteger.One << (width * height)) - 1, left, "fixture", items, [], 0, 0, [-1, -1, -1, -1], Table(), ["small", "big"]);
string Signature(IEnumerable<string> rewards) => string.Join('|', rewards.Order(StringComparer.Ordinal));

var b = Board(3, 1, 2, new("rare", Bits(0), 6, ""), new("uncommon", Bits(2), 6, ""));
Check(P.Rewards(b, [0, 1])!.SequenceEqual(["rare0", "uncommon6"]), "先金后蓝");
Check(P.Rewards(b, [1, 0])!.SequenceEqual(["uncommon0", "rare6"]), "先蓝后金");
var potion = Board(3, 1, 3, new("rare", Bits(0), 6, ""), new("common_potion", Bits(1), 0, ""), new("gold", Bits(2), 1, "gold10"));
Check(P.Rewards(potion, [0, 1, 2])!.SequenceEqual(["rare1", "common_potion0", "gold10"]), "后药水改变此前金卡");
Check(P.Rewards(potion, [2, 0, 1])!.SequenceEqual(["gold10", "rare2", "common_potion0"]), "金币推进卡牌偏移");
var resumed = potion with { Revealed = [0], Offset = 6, Locks = [0, -1, -1, -1], Hidden = Bits(1, 2), Left = 2 };
Check(P.Rewards(resumed, [0, 1, 2])!.SequenceEqual(P.Rewards(potion, [0, 1, 2])!), "已锁定卡牌仍随未来药水变化");
Check(P.StateKey(potion, Bits(1, 2), [0], 2) == P.Key(resumed), "预测下一状态与重新采集的锁和偏移相同");
Check(P.ClearOrder(3, 3, 1, 1, "big").SequenceEqual([3, 5, 1, 7, 0, 6, 2, 8, 4]), "大工具的真实逐格揭示顺序");
var partial = Board(4, 1, 2, new("rare", Bits(0, 1, 2), 6, ""), new("gold", Bits(3), 1, "gold30"));
var found = P.Search(partial, 100000, 100000);
Check(found.plans.Any(p => p.rewards.Contains("rare0")), "多步清理才能完成的大物品");
Check(found.plans.Any(p => p.steps.Any(s => s.tool == "small")), "小工具也是合法搜索空间");

// Independent two-phase reward population: potion ToReward calls consume first,
// then gold/card/relic Populate calls consume the event stream in reveal order.
HashSet<string> Brute(P.Board board)
{
    var outcomes = new HashSet<string>();
    void Walk(HashSet<int> hidden, List<int> order, int left)
    {
        if (left == 0)
        {
            int rng = order.Count(i => board.Items[i].Kind.EndsWith("potion")), pi = 0;
            var rewards = new List<string>();
            foreach (int i in order)
            {
                var item = board.Items[i];
                if (item.Kind.EndsWith("potion")) rewards.Add(board.Predictions[item.Kind][pi++]);
                else { rewards.Add(board.Predictions.ContainsKey(item.Kind) ? board.Predictions[item.Kind][rng] : item.FixedReward); rng += item.Cost; }
            }
            outcomes.Add(Signature(rewards)); return;
        }
        foreach (int center in hidden)
            foreach (string tool in board.Tools)
            {
                var cells = tool == "small" ? new List<int> { center } : new List<int>();
                if (tool == "big")
                {
                    int x = center % board.Width, y = center / board.Width;
                    foreach (var (dx, dy) in new[] { (-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1), (0, 0) })
                        if (x + dx >= 0 && x + dx < board.Width && y + dy >= 0 && y + dy < board.Height) cells.Add((y + dy) * board.Width + x + dx);
                }
                var next = hidden.ToHashSet(); var sequence = order.ToList();
                foreach (int cell in cells)
                {
                    if (!next.Remove(cell)) continue;
                    for (int i = 0; i < board.Items.Length; i++)
                        if (!sequence.Contains(i) && Enumerable.Range(0, board.Width * board.Height)
                            .Where(c => (board.Items[i].Cells & (BigInteger.One << c)) != 0).All(c => !next.Contains(c))) sequence.Add(i);
                }
                Walk(next, sequence, left - 1);
            }
    }
    Walk(Enumerable.Range(0, board.Width * board.Height).ToHashSet(), [], board.Left);
    return outcomes;
}
for (int shift = 0; shift < 6; shift++)
{
    var sample = Board(3, 2, 3, new("rare", Bits(shift), 6, ""), new("uncommon", Bits((shift + 1) % 6), 6, ""),
        new("rare_potion", Bits((shift + 2) % 6), 0, ""), new("gold", Bits((shift + 3) % 6), 1, "gold10"));
    var original = P.Key(sample);
    var actual = P.Search(sample, 100000, 100000);
    Check(actual.exhaustive, "小盘面必须穷举");
    Check(Brute(sample).SetEquals(actual.plans.Select(p => Signature(p.rewards))), "完整奖励与独立暴力枚举一致");
    Check(original == P.Key(sample), "不修改输入快照");
    foreach (var plan in actual.plans)
    {
        Check(plan.steps.Length == 3, "每方案耗用全部三次占卜，切工具不占次数");
        Check(plan.steps[0].expected_state == original && plan.steps.Zip(plan.steps.Skip(1)).All(pair => pair.First.next_state == pair.Second.expected_state), "可执行守卫链连续");
    }
}
var six = Board(3, 2, 6, new P.Item("gold", Bits(0), 1, "gold10"));
Check(P.Search(six, 100000, 100000).plans.All(p => p.steps.Length == 6), "六次版本");
Check(!P.Search(b, 1, 1).exhaustive, "预算截断不能冒充穷举");
Check(P.Search(b).plans.Select(p => Signature(p.rewards)).Distinct().Count() == P.Search(b).plans.Length, "等价奖励去重");

var large = Board(11, 11, 6, new("rare", Bits(48,49,59,60), 6, ""), new("uncommon", Bits(71,72),6,""),
    new("relic", Bits(16,17,27,28),1,""),new("common_potion",Bits(83,84),0,""),new("gold",Bits(42),1,"gold30"));
var timer = Stopwatch.StartNew();
var bounded = P.Search(large);
Check(bounded.plans.Length > 0 && bounded.plans.Length <= 96 && !bounded.exhaustive, "大盘面预算和覆盖声明");
Check(timer.Elapsed < TimeSpan.FromSeconds(45), "后台搜索耗时有界");
Console.WriteLine($"{checks} assertions passed; large board {timer.ElapsedMilliseconds} ms, {bounded.expanded_states} expansions, {bounded.distinct_outcomes} outcomes");
