using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Numerics;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Encodings.Web;
using System.Threading.Tasks;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Events.Custom.CrystalSphereEvent;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    private static string? sphereSearchKey;
    private static Task<CrystalSpherePlanner.Result>? sphereSearch;
    private static object? sphereDefinitionsGame;
    private static string? sphereDefinitionsContext;
    private static Dictionary<string, Dictionary<string, object?>> sphereRewardDefinitions = new();
    private static Dictionary<string, object?> sphereCardDefinitions = new();
    private static Dictionary<string, string[]> spherePredictionRefs = new();

    private static object ReadSphereSequence(object game, RunState run, bool big, bool small, string currentTool)
    {
        try
        {
            var board = CaptureSphereBoard(game, run, big, small, currentTool);
            var key = CrystalSpherePlanner.Key(board);
            if (sphereSearchKey != key)
            {
                sphereSearchKey = key;
                sphereSearch = Task.Run(() => CrystalSpherePlanner.Search(board));
            }
            var payload = new Dictionary<string, object?> { ["state_key"] = key, ["source"] = "OmniscientCrystalSphere+game_geometry" };
            if (!sphereSearch!.IsCompleted) { payload["status"] = "pending"; return payload; }
            var result = sphereSearch.GetAwaiter().GetResult();
            payload["status"] = result.plans.Length > 0 ? "ready" : "unavailable";
            payload["coverage"] = result.exhaustive ? "exhaustive" : "bounded";
            payload["expanded_states"] = result.expanded_states;
            payload["distinct_outcomes"] = result.distinct_outcomes;
            payload["frontier_limit"] = 512;
            payload["plan_limit"] = 96;
            payload["output_limit_characters"] = 48000;
            var plans = result.plans;
            var jsonOptions = new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
            while (true)
            {
                payload["plans"] = plans;
                var usedRewards = plans.SelectMany(p => p.rewards).Distinct().ToArray();
                payload["reward_sets"] = usedRewards.ToDictionary(id => id, id => sphereRewardDefinitions[id]);
                var usedCards = usedRewards.SelectMany(id =>
                    sphereRewardDefinitions[id].TryGetValue("card_refs", out var refs)
                        ? (string[])refs! : Array.Empty<string>()).Distinct();
                payload["cards"] = usedCards.Select(id => sphereCardDefinitions[id]).ToArray();
                var semanticPayload = new Dictionary<string, object?>(payload) { ["plans"] = plans.Select(p => new {
                    p.index, p.rewards, steps = p.steps.Select(s => new { s.tool, s.x, s.y }) }).ToArray() };
                if (plans.Length <= 1 || JsonSerializer.Serialize(semanticPayload, jsonOptions).Length <= 48000) break;
                int count = Math.Max(1, plans.Length / 2);
                plans = Enumerable.Range(0, count).Select(i => plans[i * plans.Length / count]).ToArray();
                payload["coverage"] = "bounded";
            }
            return payload;
        }
        catch (Exception e)
        {
            return new Dictionary<string, object?> { ["status"] = "unavailable", ["reason"] = e.GetBaseException().Message };
        }
    }

    private static CrystalSpherePlanner.Board CaptureSphereBoard(object game, RunState run, bool big, bool small, string currentTool)
    {
        if (game is not CrystalSphereMinigame mini || !mini.PlacedAllItems) throw new InvalidOperationException("球面尚未初始化");
        var predictor = AppDomain.CurrentDomain.GetAssemblies().First(a => a.GetName().Name == "OmniscientCrystalSphere")
            .GetType("OmniscientCrystalSphere.CrystalSpherePredictor")!;
        object Static(string name) => predictor.GetProperty(name, BindingFlags.Public | BindingFlags.Static)?.GetValue(null)
            ?? throw new InvalidOperationException("预测接口缺少 " + name);
        if (!(bool)Static("IsActive") || (bool)Static("IsMultiplayer")) throw new InvalidOperationException("整组预测只支持已就绪的单人球面");
        var player = LocalContext.GetMe(run) ?? throw new InvalidOperationException("没有本地玩家");
        // The table's relic column may be replaced when the shared grab bag changes.
        var table = ((IEnumerable)Static("Predictions")).Cast<object>().ToArray();
        string inventory = string.Join('|', player.Deck.Cards.Select(c => $"{c.Id}:{c.CurrentUpgradeLevel}"))
            + string.Join('|', table.Select(row => GetCrystalSphereProperty(GetCrystalSphereProperty(row, "Relic")!, "Name")));
        if (!ReferenceEquals(sphereDefinitionsGame, game) || sphereDefinitionsContext != inventory)
        {
            sphereRewardDefinitions = new(); sphereCardDefinitions = new(); spherePredictionRefs = new();
            foreach (var pair in new[] { ("rare", "RareCards"), ("uncommon", "UncommonCards"), ("common", "CommonCards"),
                         ("relic", "Relic"), ("common_potion", "CommonItemPotion"), ("rare_potion", "RareItemPotion") })
                spherePredictionRefs[pair.Item1] = table.Select(row => DefineSpherePrediction(pair.Item1,
                    GetCrystalSphereProperty(row, pair.Item2) ?? throw new InvalidOperationException("缺少奖励预测"))).ToArray();
            sphereDefinitionsGame = game; sphereDefinitionsContext = inventory;
        }
        var items = mini.Items.ToArray();
        var snapshots = new List<CrystalSpherePlanner.Item>();
        var costMethod = predictor.GetMethod("GetRngCost", BindingFlags.NonPublic | BindingFlags.Static)
            ?? throw new InvalidOperationException("缺少列随机成本接口");
        int Cost(string kind) => Convert.ToInt32(costMethod.Invoke(null, [Enum.Parse(costMethod.GetParameters()[0].ParameterType,
            kind == "relic" ? "Relic" : kind == "rare" ? "Rare" : kind == "uncommon" ? "Uncommon" : "Common")]));
        foreach (var item in items)
        {
            BigInteger mask = 0;
            for (int x = item.Position.X; x < item.Position.X + item.Size.X; x++)
                for (int y = item.Position.Y; y < item.Position.Y + item.Size.Y; y++) mask |= BigInteger.One << (y * mini.GridSize.X + x);
            var type = item.GetType();
            var rarity = type.GetField("_rarity", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance)?.GetValue(item)?.ToString()?.ToLowerInvariant();
            string kind = type.Name switch
            {
                "CrystalSphereCardReward" => rarity is "rare" or "uncommon" or "common" ? rarity : throw new InvalidOperationException("未知卡牌稀有度"),
                "CrystalSphereRelic" => "relic",
                "CrystalSpherePotion" => rarity is "rare" or "common" ? rarity + "_potion" : throw new InvalidOperationException("未知药水稀有度"),
                "CrystalSphereGold" => "gold",
                "CrystalSphereCurse" => "curse",
                _ => throw new InvalidOperationException("未知球面物品 " + type.Name)
            };
            string fixedReward = "";
            if (kind == "gold")
            {
                int amount = Convert.ToInt32(type.GetProperty("Amount", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(item));
                fixedReward = DefineSphereReward(new() { ["kind"] = kind, ["label"] = $"{amount}金币", ["gold"] = amount });
            }
            if (kind == "curse") fixedReward = DefineSphereReward(new() { ["kind"] = kind,
                ["label"] = "立即加入怀疑诅咒", ["card_id"] = "DOUBT", ["timing"] = "揭示时立即加入，不等奖励结算" });
            snapshots.Add(new(kind, mask, kind == "gold" ? 1 : kind is "relic" or "rare" or "uncommon" or "common" ? Cost(kind) : 0, fixedReward));
        }
        var revealed = ((IEnumerable)(typeof(CrystalSphereMinigame).GetField("_revealed", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(mini)!)).Cast<object>().Select(item => Array.IndexOf(items, item)).ToArray();
        if (revealed.Any(i => i < 0)) throw new InvalidOperationException("揭示身份不匹配");
        BigInteger hidden = 0;
        for (int x = 0; x < mini.GridSize.X; x++) for (int y = 0; y < mini.GridSize.Y; y++)
            if (mini.cells[x, y].IsHidden) hidden |= BigInteger.One << (y * mini.GridSize.X + x);
        var tools = new List<string>();
        if (big || currentTool == "big") tools.Add("big");
        if (small || currentTool == "small") tools.Add("small");
        if (tools.Count == 0) throw new InvalidOperationException("没有可用工具");
        string definitionsKey = CrystalSpherePlanner.Hash(JsonSerializer.Serialize(sphereRewardDefinitions));
        string context = $"{RuntimeHelpers.GetHashCode(game)}:{run.Rng.StringSeed}:{inventory}:{definitionsKey}";
        return new(mini.GridSize.X, mini.GridSize.Y, hidden, mini.DivinationCount, context,
            snapshots.ToArray(), revealed, Convert.ToInt32(Static("CurrentOffset")), Convert.ToInt32(Static("RevealedPotionCount")),
            new[] { "RareLockedAt", "UncommonLockedAt", "CommonLockedAt", "RelicLockedAt" }.Select(n => Convert.ToInt32(Static(n))).ToArray(),
            spherePredictionRefs.ToDictionary(p => p.Key, p => (string[])p.Value.Clone()), tools.ToArray());
    }

    private static string DefineSpherePrediction(string kind, object prediction)
    {
        var reward = new Dictionary<string, object?> { ["kind"] = kind };
        if (kind is "rare" or "uncommon" or "common")
        {
            var refs = new List<string>();
            foreach (var value in ((IEnumerable)prediction).Cast<object>())
            {
                if (GetCrystalSphereProperty(value, "Model") is not CardModel card) throw new InvalidOperationException("卡牌预测缺少模型");
                bool upgraded = (bool)(GetCrystalSphereProperty(value, "Upgraded") ?? false);
                // Work on a mutable copy; the predictor's canonical model must remain unchanged.
                var display = (CardModel)card.MutableClone();
                if (upgraded && display.CurrentUpgradeLevel == 0) display.UpgradeInternal(false);
                string reference = $"{card.Id.Entry}:{(upgraded ? 1 : 0)}";
                sphereCardDefinitions[reference] = new Dictionary<string, object?> { ["prediction_ref"] = reference, ["id"] = card.Id.Entry,
                    ["name"] = GetCrystalSphereProperty(value, "Name")?.ToString(), ["description"] = SafeGetCardDescription(display),
                    ["cost"] = GetCostDisplay(display), ["type"] = card.Type.ToString(), ["rarity"] = card.Rarity.ToString(),
                    ["is_upgraded"] = upgraded, ["upgrades"] = upgraded ? Math.Max(1, display.CurrentUpgradeLevel) : display.CurrentUpgradeLevel };
                refs.Add(reference);
            }
            reward["card_refs"] = refs.ToArray(); reward["label"] = kind == "rare" ? "金卡三选一" : kind == "uncommon" ? "蓝卡三选一" : "白卡三选一";
        }
        else
        {
            string name = GetCrystalSphereProperty(prediction, "Name")?.ToString() ?? "";
            reward["label"] = name;
            var model = GetCrystalSphereProperty(prediction, "Model");
            if (model is RelicModel relic) reward["relics"] = new[] { new Dictionary<string, object?> {
                ["id"] = relic.Id.Entry, ["name"] = name, ["description"] = SafeGetText(() => relic.DynamicDescription) } };
            else if (model is PotionModel potion) reward["potions"] = new[] { new Dictionary<string, object?> {
                ["id"] = potion.Id.Entry, ["name"] = name, ["description"] = SafeGetText(() => potion.DynamicDescription) } };
            else throw new InvalidOperationException("遗物/药水预测缺少模型");
        }
        return DefineSphereReward(reward);
    }

    private static string DefineSphereReward(Dictionary<string, object?> reward)
    {
        string key = CrystalSpherePlanner.Hash(JsonSerializer.Serialize(reward));
        sphereRewardDefinitions[key] = reward;
        return key;
    }
}
