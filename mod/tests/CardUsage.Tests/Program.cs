using STS2_MCP.CardUsage;
using System.Text.Json;

var tests=new Dictionary<string,Action>();
void Eq<T>(T expected,T actual){if(!EqualityComparer<T>.Default.Equals(expected,actual))throw new Exception($"expected {expected}, got {actual}");}
BattleUsageSnapshot Snapshot(string id)=>new(){AttemptId=id,Revision=1,ObservedAt=DateTimeOffset.UtcNow};
tests["public_api_counts_and_contributions"] = () => {
    var result=ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[ImpactFixtures.Combat()])));
    Eq("ritsumetrics",result!.Source);Eq(2,result.CollectorVersion);Eq(1,result.Cards.Count);
    Eq(12m,result.Cards[0].HpContribution);Eq(2,result.Cards[0].Plays);Eq(8,result.Cards[0].Draws);
    Eq(3,result.Cards[0].Discards);Eq(1,result.Cards[0].Exhausts);
};
tests["wrong_signature_room_player_and_multiplayer_rejected"] = () => {
    Eq(true,ImpactBridge.ReadFromApi(ImpactFixtures.Context,new OldSignatureFixture(new(false,[ImpactFixtures.Combat()])))==null);
    foreach(var combat in new[]{ImpactFixtures.Combat(floor:4),ImpactFixtures.Combat(complete:false),ImpactFixtures.Combat(character:"SILENT")})
        Eq(true,ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[combat])))==null);
    Eq(true,ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(true,[ImpactFixtures.Combat()])))==null);
};
tests["latest_completed_retry"] = () => {
    var result=ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[ImpactFixtures.Combat(time:1,damage:100),ImpactFixtures.Combat(time:2,damage:7)])));
    Eq(7m,result!.Cards[0].HpContribution);
};
tests["missing_mod_is_missing_data"] = () => {
    var result=ImpactBridge.Read(ImpactFixtures.Context);Eq("unavailable",result.Source);Eq(0,result.Cards.Count);
};
tests["collector_only_stores_metadata_then_metrics"] = () => {
    var pending=new Queue<Action>();
    var collector=new CombatMetricsCollector("session","epoch",pending.Enqueue,ctx=>ImpactBridge.ReadFromApi(ctx,new ImpactApiFixture(new(false,[ImpactFixtures.Combat()])))!);
    collector.Begin(ImpactFixtures.Context,"old-room",true);collector.ObserveControl("solver_observed");collector.End("complete");
    var before=collector.Journal.ReadPage(null).Battles.Single();Eq(0,before.Cards.Count);Eq(true,before.Impacts==null);
    collector.Begin(ImpactFixtures.Context,"new-room",true);pending.Dequeue()();
    var after=collector.Journal.ReadPage(null).Battles.Single(b=>b.RoomKey=="old-room");
    Eq(true,after.Revision>before.Revision);Eq(2,after.Impacts!.Cards[0].Plays);Eq(0,after.Cards.Count);
    Eq(true,collector.Active!.Impacts==null);
};
tests["control_provenance_can_become_mixed"] = () => {
    var collector=new CombatMetricsCollector("session","epoch",_=>{},_=>new());
    collector.Begin(ImpactFixtures.Context,"room",true);collector.ObserveControl("solver_observed");collector.ObserveControl("unknown");
    Eq("mixed",collector.Active!.ControlSource);collector.ObserveControl("solver_observed");Eq("mixed",collector.Active!.ControlSource);
    collector.MarkPartial();Eq("partial",collector.Active!.Coverage);
};
tests["abandoned_battle_never_reads_metrics"] = () => {
    var collector=new CombatMetricsCollector("session","epoch",_=>throw new Exception("must not schedule"),_=>throw new Exception("must not read"));
    collector.Begin(ImpactFixtures.Context,"room",false);collector.End("abandoned");
    var b=collector.Journal.ReadPage(null).Battles.Single();Eq("abandoned",b.Status);Eq("partial",b.Coverage);
};
tests["metadata_revision_does_not_invent_unknown_control_prefix"] = () => {
    var collector=new CombatMetricsCollector("session","epoch",_=>{},_=>new());
    collector.Begin(ImpactFixtures.Context,"room",true);collector.MarkPartial();collector.ObserveControl("solver_observed");
    Eq("solver_observed",collector.Active!.ControlSource);
    collector.ObserveControl("unknown");Eq("mixed",collector.Active!.ControlSource);
};
tests["pagination_revision_and_session_are_stable"] = () => {
    var journal=new UsageJournal("session","epoch");for(int i=0;i<21;i++)journal.Append(Snapshot("a"+i));
    var page=journal.ReadPage(null);Eq(20,page.Battles.Count);journal.Append(Snapshot("later"));
    Eq(1,journal.ReadPage(page.NextCursor).Battles.Count);Eq("cursor_expired",new UsageJournal("other","epoch").ReadPage(page.NextCursor).Status);
    for(int i=0;i<210;i++)journal.Append(Snapshot("more"+i));Eq(true,journal.ReadPage(null).Truncated);
};
tests["duplicate_revision_does_not_duplicate_battle"] = () => {
    var journal=new UsageJournal("session","epoch");var b=Snapshot("a");journal.Append(b);journal.Append(b);
    journal.Append(b with {Revision=2,Impacts=new(){Source="ritsumetrics",CollectorVersion=2}});
    Eq(1,journal.ReadPage(null).Battles.Count);Eq(2L,journal.ReadPage(null).Battles.Single().Revision);
};
tests["json_keeps_count_names_and_metadata"] = () => {
    var text=JsonSerializer.Serialize(Snapshot("a") with {Context=ImpactFixtures.Context with {CollectorVersion=2},
        Impacts=ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[ImpactFixtures.Combat()])))},
        new JsonSerializerOptions{PropertyNamingPolicy=JsonNamingPolicy.SnakeCaseLower});
    Eq(true,text.Contains("\"draws\":8"));Eq(true,text.Contains("\"plays\":2"));Eq(true,text.Contains("\"cards\":[]"));
};
tests["unavailable_solver_is_unknown"] = () => {Eq("unknown",SolverObservation.Read([typeof(Program).Assembly]).ControlSource);};
tests["release_and_build_identity_separate_versions"] = () => {
    var assembly=typeof(VersionIdentity).Assembly;Eq(false,VersionIdentity.Read(assembly,"v1","c1")==VersionIdentity.Read(assembly,"v2","c2"));
};
tests["cleanup_snapshot_survives_async_metrics_and_does_not_leak_to_next_combat"]=()=>{
 var pending=new Queue<Action>();var collector=new CombatMetricsCollector("session","epoch",pending.Enqueue,_=>new());
 collector.Begin(ImpactFixtures.Context,"first",true);
 collector.ObserveOutcome(new(){TurnsTaken=8,FinalExhaustPileCount=11});collector.End("complete");
 collector.Begin(ImpactFixtures.Context,"second",true);pending.Dequeue()();
 var old=collector.Journal.ReadPage(null).Battles.Single(b=>b.RoomKey=="first");
 Eq(11,old.Outcome!.FinalExhaustPileCount);Eq(8,old.Outcome.TurnsTaken);
 Eq(true,collector.Active!.Outcome==null);
 Eq(true,JsonSerializer.Serialize(old).Contains("\"finalExhaustPileCount\":11"));
};
tests["evidence_preserves_raw_details_and_checksum_without_changing_aggregate"]=()=>{
 var combat=ImpactFixtures.Combat() with {Timeline=[new {sequence=1L,eventId="e1",runId="fixture-run",combatId="fixture-combat",round=1,turnIndex=1,
     side="Player",isExtraTurn=false,kind="Turn",phase="Started",actionId="turn.start",details=new Dictionary<string,string>()}],Events=[]};
 var result=ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[combat])))!;
 Eq("complete",result.Evidence!.Status);Eq(12m,result.Cards[0].HpContribution);
 using var stream=new MemoryStream(Convert.FromBase64String(result.Evidence.Payload!));
 using var unzip=new System.IO.Compression.GZipStream(stream,System.IO.Compression.CompressionMode.Decompress);
 using var raw=new MemoryStream();unzip.CopyTo(raw);
 Eq(result.Evidence.RawBytes,(int)raw.Length);
 Eq(result.Evidence.Sha256,Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(raw.ToArray())).ToLowerInvariant());
 using var parsed=JsonDocument.Parse(raw.ToArray());Eq("player:1",parsed.RootElement.GetProperty("playerKey").GetString());
 Eq(1,parsed.RootElement.GetProperty("timeline").GetArrayLength());
 var output=Environment.GetEnvironmentVariable("STS2_EVIDENCE_FIXTURE_OUT");
 if(output!=null)File.WriteAllText(output,JsonSerializer.Serialize(new {context=ImpactFixtures.Context,impacts=result}));
 var incomplete=ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[combat with {DroppedTimelineEventCount=2}])));
 Eq("partial",incomplete!.Evidence!.Status);Eq(12m,incomplete.Cards[0].HpContribution);
 Eq("unavailable",ImpactBridge.ReadFromApi(ImpactFixtures.Context,new ImpactApiFixture(new(false,[ImpactFixtures.Combat()])))!.Evidence!.Status);
};
tests["state_samples_are_frozen_with_the_ended_attempt"]=()=>{
 var pending=new Queue<Action>();UsageContext? captured=null;
 var collector=new CombatMetricsCollector("s","e",pending.Enqueue,c=>{captured=c;return new();});
 collector.Begin(ImpactFixtures.Context,"first",true);
 collector.ObserveState(new("phase",DateTimeOffset.UtcNow,1,1,"Player","Play",3,0,0,4,1,0,[],[]));
 collector.End("complete");collector.Begin(ImpactFixtures.Context,"second",true);pending.Dequeue()();
 Eq(1,captured!.StateSamples.Count);Eq(3,captured.StateSamples[0].Energy);
 Eq(false,JsonSerializer.Serialize(captured).Contains("StateSamples"));
};
int failures=0;foreach(var(name,test) in tests){try{test();Console.WriteLine("PASS "+name);}catch(Exception e){failures++;Console.WriteLine("FAIL "+name+": "+e.Message);}}
Console.WriteLine($"{tests.Count-failures}/{tests.Count} passed");return failures==0?0:1;
