using STS2_MCP;

var ordinary = new HashSet<(int, int)> { (0,1), (1,2), (2,3), (4,5), (5,3), (3,6) };
var extra = new HashSet<(int, int)> { (0,4), (1,5), (4,2) };
var checks = 0;
void Check(int? expected, int[] route, int? remaining)
{
    checks++;
    if (MapRouteLegality.Cost(route, ordinary, extra, remaining) != expected) throw new Exception($"路线核验失败：{string.Join(',',route)}");
}
Check(0, new[] {0,1,2,3,6}, 0);
Check(0, new[] {0,1,2,3,6}, null);
Check(1, new[] {0,4,5,3,6}, 1);
Check(1, new[] {0,1,5,3,6}, 1);
Check(null, new[] {0,4,2,3,6}, 1);
Check(2, new[] {0,4,2,3,6}, 2);
Check(null, new[] {0,4,5,3,6}, 0);
Check(null, new[] {0,4,5,3,6}, null);
Check(null, new[] {0,3,6}, 3);
Check(null, new[] {1,0,4}, 3);
Check(0, new[] {4,5,3,6}, 0); // 历史已走的跨线不在剩余路线中重复计费。
ordinary.Add((0,4));
Check(0, new[] {0,4,5,3,6}, 0); // 同时声明为普通边时不收费。
Console.WriteLine($"{checks}项路线预算断言通过");
