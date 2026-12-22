using STS2_MCP;
using P = STS2_MCP.TransformSequencePlanner;

var checks = 0;
void Check(bool ok, string name) { checks++; if (!ok) throw new Exception(name); }
string[] Predict(int[] order) => order.Select((source, step) => $"来源{source}-随机位{step}").ToArray();
var all = P.Search([0, 1, 2], [], 2, Predict, 100, int.MaxValue);
Check(all.Exhaustive && all.Plans.Count == 6, "两张全排列覆盖不同源与顺序");
Check(all.Plans.All(p => p.Order.Distinct().Count() == 2), "不能选同一实例两次");
Check(all.Plans.Any(p => p.Order.SequenceEqual([0, 1])), "同名不同实例可同时选择");
Check(all.Plans.Single(p => p.Order.SequenceEqual([0, 1])).Replacements.SequenceEqual(["来源0-随机位0", "来源1-随机位1"]), "第二张使用下一个随机位");
var prefix = P.Search([0, 1, 2], [2], 2, Predict, 100, int.MaxValue);
Check(prefix.Exhaustive && prefix.Plans.Count == 2 && prefix.Plans.All(p => p.Order[0] == 2), "已选前缀固定并保留完整结果");
var bounded = P.Search([0, 1, 2], [], 2, Predict, 2, int.MaxValue);
Check(!bounded.Exhaustive && bounded.Plans.Count == 2, "预算截断明确标注未穷举");
var failed = P.Search([0, 1, 2], [], 2, o => o[0] == 0 ? throw new Exception() : Predict(o), 100, int.MaxValue);
Check(!failed.Exhaustive && failed.Failed == 2 && failed.Plans.Count == 4, "坏分支不伪造结果且不影响其他分支");
Check(P.Search([0, 1], [0, 0], 2, Predict).Plans.Count == 0, "重复前缀拒绝");
Check(P.Search([0, 1], [3], 2, Predict).Plans.Count == 0, "不存在的实例拒绝");
Check(P.Search([0, 1], [], 3, Predict).Plans.Count == 0, "不足数量拒绝");
Check(!P.Search([0, 1], [], 2, _ => new string[1], 100, int.MaxValue).Exhaustive, "不完整结果不是完整预测");
Console.WriteLine($"变牌顺序 {checks} 项断言通过");
