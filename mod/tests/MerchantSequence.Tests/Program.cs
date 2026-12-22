using System.Text.Json;
using P = STS2_MCP.MerchantSequencePlanner;

var checks = 0;
void Check(bool value, string label) { checks++; if (!value) throw new Exception(label); }
var initial = new Shop(180, false, 0, new() { [9] = new("DISCOUNT",60), [0] = new("ORIGINAL",80) });
int[] Available(Shop state) => state.Items.Where(pair => pair.Value.Price <= state.Gold).Select(pair => pair.Key).OrderBy(slot => slot).ToArray();
string Key(Shop state) => JsonSerializer.Serialize(new {state.Gold,state.Discount,state.Rng,Items=state.Items.OrderBy(pair=>pair.Key)});
P.Transition<Shop,Step> Buy(Shop state, int slot) {
    var item = state.Items[slot];
    if (item.Price > state.Gold) throw new Exception("超出预算");
    var items = new Dictionary<int,Item>(state.Items);
    var discount = state.Discount || item.Id == "DISCOUNT";
    if (!state.Discount && discount) foreach (var pair in items.ToArray()) items[pair.Key] = pair.Value with {Price=pair.Value.Price/2};
    var next = item.Id == "DISCOUNT" ? new Item("NEXT_RELIC",80)
        : new Item($"RESTOCK_{state.Rng}",discount ? 30 : 60);
    items[slot] = next;
    return new(new(state.Gold-item.Price,discount,state.Rng+1,items),new(slot,item.Id,item.Price,state.Gold-item.Price));
}
var result = P.Search(initial,Available,Buy,Key,512,6,int.MaxValue);
Check(initial.Rng==0 && initial.Gold==180 && initial.Items[0].Id=="ORIGINAL", "预测不改变原状态或真实随机位");
Check(result.Plans.Select(plan=>plan.Steps[0].Slot).Distinct().Count()==2, "预算覆盖不同首笔购买");
Check(result.Plans.Any(plan=>plan.Steps.Take(3).Select(step=>step.Slot).SequenceEqual(new[]{9,0,0})
    && plan.Steps.Take(3).Select(step=>step.Price).SequenceEqual(new[]{60,40,30})), "折扣后同槽购买原商品与补货商品");
foreach (var plan in result.Plans) {
    var gold=initial.Gold;
    foreach (var step in plan.Steps) { gold-=step.Price;Check(gold>=0 && gold==step.GoldAfter,"各分支独立扣减预算"); }
}
var bounded=P.Search(initial,Available,Buy,Key,2,6,int.MaxValue);
Check(bounded.Plans.Count==2 && !bounded.Exhaustive,"预算截断明确标记未穷举");
Check(bounded.Plans.Select(plan=>plan.Steps[0].Slot).Distinct().Count()==2,"有限预算不只展开一个起点");
var depth=P.Search(initial,Available,Buy,Key,100,1,int.MaxValue);
Check(depth.Plans.All(plan=>plan.Steps.Length==1) && !depth.Exhaustive,"深度预算不伪装完整覆盖");
var stopped=P.Search(initial,Available,(Shop state,int slot)=> {
    var next=Buy(state,slot);return next with {StopReason="需要选择目标"};
},Key,100,6,int.MaxValue);
Check(stopped.Plans.All(plan=>plan.Steps.Length==1 && plan.StopReason!=null),"需要交互的分支不继续假设结果");
var failed=P.Search(initial,Available,(Shop state,int slot)=>slot==9 ? throw new Exception() : Buy(state,slot),Key,100,6,int.MaxValue);
Check(failed.Failed>0 && failed.Plans.Count>0 && !failed.Exhaustive,"坏分支不影响其他分支且保留缺口");
var empty=P.Search(initial with {Gold=0},Available,Buy,Key,100,6,int.MaxValue);
Check(empty.Exhaustive && empty.Plans.Count==0,"无可支付项目时不制造购买");
Console.WriteLine($"商店连续预测 {checks} 项断言通过");

record Item(string Id,int Price);
record Shop(int Gold,bool Discount,int Rng,Dictionary<int,Item> Items);
record Step(int Slot,string Id,int Price,int GoldAfter);
