using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text.Json.Serialization;

namespace STS2_MCP.CardUsage;

/// <summary>单个卡种在一场战斗中的作用数值。按卡种（卡牌模型 ID）聚合，不分升级/附魔与副本。</summary>
public sealed record CardImpact
{
    [JsonPropertyName("cardId")] public string CardId { get; init; } = "";
    [JsonPropertyName("plays")] public int Plays { get; init; }
    [JsonPropertyName("draws")] public int Draws { get; init; }
    [JsonPropertyName("discards")] public int Discards { get; init; }
    [JsonPropertyName("exhausts")] public int Exhausts { get; init; }
    [JsonPropertyName("damageContribution")] public decimal DamageContribution { get; init; }
    [JsonPropertyName("hpContribution")] public decimal HpContribution { get; init; }
    [JsonPropertyName("overkill")] public decimal Overkill { get; init; }
    [JsonPropertyName("damageAmplified")] public decimal DamageAmplified { get; init; }
    [JsonPropertyName("damagePrevented")] public decimal DamagePrevented { get; init; }
    [JsonPropertyName("defenseContribution")] public decimal DefenseContribution { get; init; }
    [JsonPropertyName("blockGained")] public decimal BlockGained { get; init; }
    [JsonPropertyName("healingContribution")] public decimal HealingContribution { get; init; }
    [JsonPropertyName("energySpent")] public decimal EnergySpent { get; init; }
    [JsonPropertyName("occurrences")] public int Occurrences { get; init; }
}

/// <summary>一场战斗的卡牌作用汇总；<c>source</c> 为 unavailable 时表示未采集到，不是「作用为零」。</summary>
public sealed record BattleImpacts
{
    [JsonPropertyName("source")] public string Source { get; init; } = "unavailable";
    [JsonPropertyName("collectorVersion")] public int CollectorVersion { get; init; } = 1;
    [JsonPropertyName("cards")] public List<CardImpact> Cards { get; init; } = [];
    [JsonPropertyName("evidence"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public CombatEvidence? Evidence { get; init; }
}

/// <summary>
/// 反射读取「律析 RitsuMetrics」已完成战斗的伤害归因，作为卡牌作用的可选数据源。
/// 律析不是本 mod 的声明依赖：缺失、版本不符或任何反射失败都整体降级为 unavailable，
/// 不影响出牌、结束战斗与既有 HTTP 接口。
/// </summary>
internal static class ImpactBridge
{
    private const string ApiTypeName = "STS2RitsuMetrics.Api.RitsuMetricsApi";
    private const int ImpactCollectorVersion = 2;

    private static readonly string[] TrackedMetrics =
    [
        "core.card.played",
        "core.card.drawn",
        "core.card.discarded",
        "core.card.exhausted",
        "core.damage.contribution",
        "core.damage.effective_hp.contribution",
        "core.damage.overkill",
        "core.damage.amplified",
        "core.damage.prevented",
        "core.defense.contribution",
        "core.block.gained",
        "core.healing.contribution",
        "core.energy.spent",
    ];

    private sealed class Builder
    {
        public string CardId = "";
        public int Plays;
        public int Draws;
        public int Discards;
        public int Exhausts;
        public decimal DamageContribution;
        public decimal HpContribution;
        public decimal Overkill;
        public decimal DamageAmplified;
        public decimal DamagePrevented;
        public decimal DefenseContribution;
        public decimal BlockGained;
        public decimal HealingContribution;
        public decimal EnergySpent;
        public int Occurrences;
    }

    private static Type? _apiType;
    private static bool _failureLogged;

    /// <summary>读取本场战斗的卡牌作用；取不到时返回 unavailable 结构，不抛异常。</summary>
    public static BattleImpacts Read(UsageContext context, Action<string>? reportFailure = null)
    {
        try
        {
            return ReadCore(context) ?? new BattleImpacts { Source = "unavailable", CollectorVersion = ImpactCollectorVersion };
        }
        catch (Exception ex)
        {
            if (!_failureLogged) { _failureLogged = true; reportFailure?.Invoke($"[STS2 MCP] 律析桥接读取失败：{ex.Message}"); }
            return new BattleImpacts { Source = "unavailable", CollectorVersion = ImpactCollectorVersion };
        }
    }

    private static BattleImpacts? ReadCore(UsageContext context)
    {
        var apiType = ResolveApiType();
        if (apiType == null) return null;
        var api = apiType.GetProperty("Instance", BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
        if (api == null) return null;
        return ReadFromApi(context, api);
    }

    internal static BattleImpacts? ReadFromApi(UsageContext context, object api)
    {
        if (Prop(api, "Version") is not int version || version != 1) return null;
        var getLiveRun = api.GetType().GetMethod("GetLiveRun", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
        if (getLiveRun == null) return null;

        var run = getLiveRun.Invoke(api, null);
        if (run == null) return null;
        if (Prop(run, "IsMultiplayer") is not false) return null;

        // 同楼层重试可留下多场快照，只读最近的已结算战斗。
        var chosen = Enumerate(Prop(run, "Combats")).Where(combat => combat != null
            && Prop(combat, "Completed") is true
            && Prop(combat, "ActIndex") is int act && act == context.Act - 1
            && Prop(combat, "Floor") is int floor && floor == context.Floor)
            .OrderByDescending(combat => Prop(combat, "StartedAtUtc") as DateTimeOffset?).FirstOrDefault();
        if (chosen == null) return null;

        var players = Enumerate(Prop(chosen, "Players")).Where(candidate => Prop(candidate, "CharacterId") is string characterId
            && characterId == context.CharacterId).ToArray();
        if (players.Length != 1) return null;
        var player = players[0];

        var byCard = new Dictionary<string, Builder>(StringComparer.Ordinal);
        foreach (var entry in Enumerate(Prop(player, "Sources")))
        {
            if (entry == null) continue;
            var metricId = Prop(entry, "Key") as string;
            if (metricId == null || Array.IndexOf(TrackedMetrics, metricId) < 0) continue;
            foreach (var snapshot in Enumerate(Prop(entry, "Value")))
            {
                if (snapshot == null) continue;
                if (Prop(snapshot, "SourceKind")?.ToString() != "Card") continue;
                var modelId = Prop(snapshot, "ModelId") as string;
                if (string.IsNullOrEmpty(modelId)) continue;
                if (!byCard.TryGetValue(modelId, out var builder)) byCard[modelId] = builder = new Builder { CardId = modelId };
                Accumulate(builder, metricId, ToDecimal(Prop(snapshot, "Value")), ToInt(Prop(snapshot, "Occurrences")));
            }
        }

        return new BattleImpacts
        {
            Source = "ritsumetrics",
            CollectorVersion = ImpactCollectorVersion,
            Evidence = ReadEvidence(chosen, player, context),
            Cards = [.. byCard.Values
                .Where(b => b.Plays > 0 || b.Occurrences > 0)
                .OrderBy(b => b.CardId, StringComparer.Ordinal)
                .Select(b => new CardImpact
                {
                    CardId = b.CardId,
                    Plays = b.Plays,
                    Draws = b.Draws,
                    Discards = b.Discards,
                    Exhausts = b.Exhausts,
                    DamageContribution = Round(b.DamageContribution),
                    HpContribution = Round(b.HpContribution),
                    Overkill = Round(b.Overkill),
                    DamageAmplified = Round(b.DamageAmplified),
                    DamagePrevented = Round(b.DamagePrevented),
                    DefenseContribution = Round(b.DefenseContribution),
                    BlockGained = Round(b.BlockGained),
                    HealingContribution = Round(b.HealingContribution),
                    EnergySpent = Round(b.EnergySpent),
                    Occurrences = b.Occurrences,
                })],
        };
    }

    private static CombatEvidence ReadEvidence(object combat, object? player, UsageContext context)
    {
        try {
            var timeline=Prop(combat,"Timeline");var events=Prop(combat,"Events");
            if(timeline==null || events==null)return new(){Reason="source_has_no_details"};
            var droppedEvents=ToInt(Prop(combat,"DroppedObservationCount"));
            var droppedTimeline=ToInt(Prop(combat,"DroppedTimelineEventCount"));
            return CombatEvidence.Pack(new {runId=Prop(combat,"RunId"),combatId=Prop(combat,"CombatId"),
                act=context.Act,floor=context.Floor,characterId=context.CharacterId,
                roundCount=Prop(combat,"RoundCount"),playerKey=Prop(player,"PlayerKey"),
                droppedObservationCount=droppedEvents,droppedTimelineEventCount=droppedTimeline,
                stateSamples=context.StateSamples,droppedStateSamples=context.DroppedStateSamples,
                events,timeline},droppedEvents>0 || droppedTimeline>0);
        }catch{return new(){Reason="source_details_read_failed"};}
    }

    private static void Accumulate(Builder builder, string metricId, decimal value, int occurrences)
    {
        builder.Occurrences += occurrences;
        switch (metricId)
        {
            case "core.card.played": builder.Plays += (int)Math.Round(value); break;
            case "core.card.drawn": builder.Draws += (int)Math.Round(value); break;
            case "core.card.discarded": builder.Discards += (int)Math.Round(value); break;
            case "core.card.exhausted": builder.Exhausts += (int)Math.Round(value); break;
            case "core.damage.contribution": builder.DamageContribution += value; break;
            case "core.damage.effective_hp.contribution": builder.HpContribution += value; break;
            case "core.damage.overkill": builder.Overkill += value; break;
            case "core.damage.amplified": builder.DamageAmplified += value; break;
            case "core.damage.prevented": builder.DamagePrevented += value; break;
            case "core.defense.contribution": builder.DefenseContribution += value; break;
            case "core.block.gained": builder.BlockGained += value; break;
            case "core.healing.contribution": builder.HealingContribution += value; break;
            case "core.energy.spent": builder.EnergySpent += value; break;
        }
    }

    private static Type? ResolveApiType()
    {
        if (_apiType != null) return _apiType;
        foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
        {
            try
            {
                var type = assembly.GetType(ApiTypeName, false);
                if (type != null) { _apiType = type; break; }
            }
            catch { }
        }
        return _apiType;
    }

    private static IEnumerable<object?> Enumerate(object? value)
    {
        if (value is not IEnumerable enumerable || value is string) return [];
        return enumerable.Cast<object?>();
    }

    private static object? Prop(object? target, string name)
        => target?.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);

    private static int ToInt(object? value)
        => value is null ? 0 : (int)Math.Round(Convert.ToDecimal(value, CultureInfo.InvariantCulture));

    private static decimal ToDecimal(object? value)
        => value is null ? 0m : Convert.ToDecimal(value, CultureInfo.InvariantCulture);

    private static decimal Round(decimal value) => Math.Round(value, 3, MidpointRounding.AwayFromZero);
}
