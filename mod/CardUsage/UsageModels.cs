using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace STS2_MCP.CardUsage;

public enum UsageKind { EnterHand, Draw, PlayStarted, PlayFinished, Discard, Exhaust, LeaveHand }
public sealed record UsageEvent(string EventId, bool IsLive, UsageKind Kind, string CardToken, CardDescriptor CardDescriptor,
    string SeriesId, int PlayIndex, bool IsAutoPlay, DateTimeOffset ObservedAt);
public record CardDescriptor
{
    [JsonPropertyName("cardId")] public string CardId { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("masterDeckInstanceId")] public string? MasterDeckInstanceId { get; init; }
    [JsonPropertyName("upgrades")] public int Upgrades { get; init; }
    [JsonPropertyName("enchantments")] public string[] Enchantments { get; init; } = [];
    [JsonPropertyName("type")] public string Type { get; init; } = "";
    [JsonPropertyName("description")] public string Description { get; init; } = "";
}
public record CardUsageRow : CardDescriptor
{
    [JsonPropertyName("drawCount")] public int DrawCount { get; set; }
    [JsonPropertyName("handEntries")] public int HandEntries { get; set; }
    [JsonPropertyName("resolvedEntries")] public int ResolvedEntries { get; set; }
    [JsonPropertyName("playedEntries")] public int PlayedEntries { get; set; }
    [JsonPropertyName("unusedDiscardEntries")] public int UnusedDiscardEntries { get; set; }
    [JsonPropertyName("unplayedExhaustEntries")] public int UnplayedExhaustEntries { get; set; }
    [JsonPropertyName("effectPlayCount")] public int EffectPlayCount { get; set; }
    [JsonPropertyName("replayCount")] public int ReplayCount { get; set; }
    [JsonPropertyName("unresolvedEntries")] public int UnresolvedEntries { get; set; }
    [JsonPropertyName("specialUse")] public string SpecialUse { get; set; } = "none";
}
public record UsageDeckCard
{
    [JsonPropertyName("name"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public string? Name { get; init; }
    [JsonPropertyName("type"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public string? Type { get; init; }
    [JsonPropertyName("id")] public string Id { get; init; } = "";
    [JsonPropertyName("copies")] public int Copies { get; init; }
    [JsonPropertyName("rarity")] public string? Rarity { get; init; }
}
public record UsageContext
{
    [JsonIgnore] public List<CombatStateSample> StateSamples { get; init; } = [];
    [JsonIgnore] public int DroppedStateSamples { get; init; }
    [JsonPropertyName("characterId")] public string CharacterId { get; init; } = "";
    [JsonPropertyName("ascension")] public int Ascension { get; init; }
    [JsonPropertyName("act")] public int Act { get; init; }
    [JsonPropertyName("floor")] public int Floor { get; init; }
    [JsonPropertyName("combatType")] public string CombatType { get; init; } = "unknown";
    [JsonPropertyName("enemyIds")] public string[] EnemyIds { get; init; } = [];
    [JsonPropertyName("gameVersion")] public string? GameVersion { get; init; }
    [JsonPropertyName("solverVersion")] public string? SolverVersion { get; init; }
    [JsonPropertyName("collectorVersion")] public int CollectorVersion { get; init; } = 1;
    [JsonPropertyName("deck")] public UsageDeckCard[] Deck { get; init; } = [];
    [JsonPropertyName("relicIds")] public string[] RelicIds { get; init; } = [];
}
public sealed record CombatStateSample(string Moment, DateTimeOffset ObservedAt, int Round, int PlayerTurn, string Side, string Phase,
    int Energy, int Stars, int HandCount, int DrawPileCount, int DiscardPileCount, int ExhaustPileCount,
    List<CombatSampleCard> Hand, List<CombatSampleCreature> Creatures);
public sealed record CombatSampleCard(string InstanceId, string ModelId, string Name, int Upgrades, string Cost, string? StarCost, string[] Enchantments);
public sealed record CombatSampleCreature(string Key, string ModelId, int Hp, int MaxHp, int Block, Dictionary<string,int> Powers);
public record BattleUsageSnapshot
{
    [JsonPropertyName("roomKey")] public string RoomKey { get; init; } = "";
    [JsonPropertyName("attemptGeneration")] public int AttemptGeneration { get; init; }
    [JsonPropertyName("collectorEpoch")] public string CollectorEpoch { get; init; } = "";
    [JsonPropertyName("attemptId")] public string AttemptId { get; init; } = Guid.NewGuid().ToString();
    [JsonPropertyName("revision")] public long Revision { get; init; }
    [JsonPropertyName("observedAt")] public DateTimeOffset ObservedAt { get; init; }
    [JsonPropertyName("status")] public string Status { get; init; } = "active";
    [JsonPropertyName("coverage")] public string Coverage { get; init; } = "complete";
    [JsonPropertyName("controlSource")] public string ControlSource { get; init; } = "unknown";
    [JsonPropertyName("context")] public UsageContext Context { get; init; } = new();
    [JsonPropertyName("cards")] public List<CardUsageRow> Cards { get; init; } = [];
    /// <summary>卡牌作用（伤害归因等）。仅描述份额，不代表胜率、强度或因果；source 为 unavailable 时表示未采集到，不是作用为零。</summary>
    [JsonPropertyName("impacts"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public BattleImpacts? Impacts { get; init; }
    [JsonPropertyName("outcome"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public CombatOutcomeObservation? Outcome { get; init; }
    [JsonPropertyName("syncIssue"),JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public string? SyncIssue { get; init; }
}
public record CombatOutcomeObservation
{
    [JsonPropertyName("source")] public string Source { get; init; } = "game_combat_state";
    [JsonPropertyName("sample")] public string Sample { get; init; } = "before_player_cleanup";
    [JsonPropertyName("turnsTaken")] public int TurnsTaken { get; init; }
    [JsonPropertyName("finalExhaustPileCount")] public int FinalExhaustPileCount { get; init; }
}
public record UsagePage
{
    [JsonPropertyName("status")] public string Status { get; init; } = "ok";
    [JsonPropertyName("run_session_id")] public string RunSessionId { get; init; } = "";
    [JsonPropertyName("collectorEpoch")] public string CollectorEpoch { get; init; } = "";
    [JsonPropertyName("snapshotRevision")] public long SnapshotRevision { get; init; }
    [JsonPropertyName("nextCursor")] public string? NextCursor { get; init; }
    [JsonPropertyName("truncated")] public bool Truncated { get; init; }
    [JsonPropertyName("battles")] public List<BattleUsageSnapshot> Battles { get; init; } = [];
}
