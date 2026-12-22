namespace STS2_MCP.CardUsage;

public sealed record MetricFixture(string SourceKind, string ModelId, decimal Value, int Occurrences);
public sealed record PlayerFixture(string CharacterId, Dictionary<string, List<MetricFixture>> Sources)
{
    public string PlayerKey {get;init;}="player:1";
}
public sealed record CombatFixture(int ActIndex, int Floor, bool Completed, DateTimeOffset StartedAtUtc, List<PlayerFixture> Players)
{
    public string RunId {get;init;}="fixture-run";
    public string CombatId {get;init;}="fixture-combat";
    public int RoundCount {get;init;}=1;
    public int DroppedObservationCount {get;init;}
    public int DroppedTimelineEventCount {get;init;}
    public object[]? Timeline {get;init;}
    public object[]? Events {get;init;}
}
public sealed record RunFixture(bool IsMultiplayer, List<CombatFixture> Combats);
public sealed class ImpactApiFixture(RunFixture run)
{
    public int Version => 1;
    public RunFixture GetLiveRun() => run;
}
public sealed class OldSignatureFixture(RunFixture run)
{
    public int Version => 1;
    public RunFixture GetLiveRun(bool includeEvents) => run;
}
public static class ImpactFixtures
{
    public static UsageContext Context => new() { CharacterId = "IRONCLAD", Act = 1, Floor = 3 };
    public static PlayerFixture Player(string character = "IRONCLAD", decimal damage = 12) => new(character, new()
    {
        ["core.card.played"] = [new("Card", "CARD", 2, 2)],
        ["core.card.drawn"] = [new("Card", "CARD", 8, 8)],
        ["core.card.discarded"] = [new("Card", "CARD", 3, 3)],
        ["core.card.exhausted"] = [new("Card", "CARD", 1, 1)],
        ["core.damage.effective_hp.contribution"] = [new("Card", "CARD", damage, 1), new("Relic", "RELIC", 99, 1)],
        ["core.defense.contribution"] = [new("Card", "CARD", 5, 1)]
    });
    public static CombatFixture Combat(int floor = 3, bool complete = true, string character = "IRONCLAD", int time = 0, decimal damage = 12)
        => new(0, floor, complete, DateTimeOffset.UnixEpoch.AddSeconds(time), [Player(character, damage)]);
}
