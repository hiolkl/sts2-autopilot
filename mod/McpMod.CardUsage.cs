using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using Godot;
using HarmonyLib;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Combat.History.Entries;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Multiplayer.Game;
using MegaCrit.Sts2.Core.Runs;
using STS2_MCP.CardUsage;

namespace STS2_MCP;

public static partial class McpMod
{
    private static readonly string _usageEpoch=Guid.NewGuid().ToString();
    private static CombatMetricsCollector? _usage;
    private static RunState? _usageRun;
    private static int _usageHistoryOffset;
    private static CombatState? _usageCombat;
    private static readonly Dictionary<Creature,string> _usageCreatureKeys=new(ReferenceEqualityComparer.Instance);
    private static PlayerCombatState? _usageSampleState;
    private static Action? _usagePhaseHandler;
    private static Action<int,int>? _usageEnergyHandler;
    private static void UsageSafe(Action action)
    {
        try{action();}catch(Exception ex){if(_usage?.Active!=null)_usage.MarkPartial();GD.PrintErr($"[STS2 MCP] Card usage: {ex.Message}");}
    }
    private static void InitializeCardUsage()
    {
        UsageSafe(()=>{
            var manager=CombatManager.Instance;
            manager.CombatSetUp+=state=>UsageSafe(()=>BeginUsage(state,true));
            manager.CombatEnded+=_=>UsageSafe(()=>EndUsage("complete"));
            manager.History.Changed+=()=>UsageSafe(ObserveUsageControl);
            if(manager.DebugOnlyGetState() is {} state)BeginUsage(state,false);
        });
    }
    private static void BeginUsage(CombatState state,bool fromStart)
    {
        if(IsMultiplayerRun()||RunManager.Instance.NetService.Type==NetGameType.Replay)return;
        var run=RunManager.Instance.DebugOnlyGetState(); if(run==null)return;
        var player=LocalContext.GetMe(run); if(player?.PlayerCombatState==null)return;
        EndUsage("abandoned");
        if(!ReferenceEquals(run,_usageRun)){
            _usageRun=run;_usage=new(GetRunIdentityScope(run).RunSessionId,_usageEpoch,
                action=>{_ = RunOnMainThread(action);},context=>ReferenceEquals(_usageRun,run)
                    ? ImpactBridge.Read(context,message=>GD.PrintErr(message)) : new(){Source="unavailable",CollectorVersion=2});
        }
        _usageHistoryOffset=0;
        var solver=SolverObservation.Read(AppDomain.CurrentDomain.GetAssemblies());
        var context=new UsageContext {
            CharacterId=player.Character.Id.Entry,Ascension=run.AscensionLevel,Act=run.CurrentActIndex+1,Floor=run.TotalFloor,
            CombatType=run.CurrentRoom?.RoomType.ToString().ToLowerInvariant()??"unknown",
            EnemyIds=state.Creatures.Where(c=>c.Monster!=null).Select(c=>c.Monster!.Id.Entry).Distinct().ToArray(),
            GameVersion=VersionIdentity.Read(typeof(CardModel).Assembly,MegaCrit.Sts2.Core.Debug.ReleaseInfoManager.Instance.ReleaseInfo?.Version.ToString(),MegaCrit.Sts2.Core.Debug.ReleaseInfoManager.Instance.ReleaseInfo?.Commit),SolverVersion=solver.Version,
            CollectorVersion=2,
            Deck=player.Deck.Cards.GroupBy(c=>c.Id.Entry).Select(g=>new UsageDeckCard{Id=g.Key,Copies=g.Count(),Rarity=g.First().Rarity.ToString(),Name=SafeGetText(()=>g.First().Title),Type=g.First().Type.ToString()}).ToArray(),
            RelicIds=player.Relics.Select(r=>r.Id.Entry).ToArray()
        };
        var coord=run.CurrentMapCoord;
        var key=$"act-{context.Act}:floor-{context.Floor}:map-{coord?.col}-{coord?.row}:room-{run.CurrentRoomCount}";
        _usage!.Begin(context,key,fromStart);
        _usageCombat=state;
        _usageCreatureKeys.Clear();
        _usageSampleState=player.PlayerCombatState;
        _usagePhaseHandler=()=>UsageSafe(()=>ObserveUsageState("phase"));
        _usageEnergyHandler=(_,_)=>UsageSafe(()=>ObserveUsageState("energy_changed"));
        _usageSampleState.PlayerTurnPhaseChanged+=_usagePhaseHandler;
        _usageSampleState.EnergyChanged+=_usageEnergyHandler;
        ObserveUsageState(fromStart?"combat_setup":"observation_attached");
        if(solver.ControlSource=="solver_observed")_usage.ObserveControl(solver.ControlSource);
    }
    private static void EndUsage(string status)
    {
        if(_usageSampleState!=null){
            _usageSampleState.PlayerTurnPhaseChanged-=_usagePhaseHandler;
            _usageSampleState.EnergyChanged-=_usageEnergyHandler;
            _usageSampleState=null;
        }
        _usage?.End(status);
        _usageCombat=null;
    }
    private static void ObserveUsageState(string moment)
    {
        if(_usage?.Active==null || _usageRun==null || CombatManager.Instance.DebugOnlyGetState() is not {} combat
            || !ReferenceEquals(combat,_usageCombat) || !combat.IsLiveCombat())return;
        var player=LocalContext.GetMe(_usageRun);
        if(player?.PlayerCombatState is not {} state || !ReferenceEquals(state,_usageSampleState))return;
        var hand=state.Hand.Cards.Select(c=>new CombatSampleCard(GetCardIdentity(_usageRun,c).CardInstanceId,c.Id.Entry,
            SafeGetText(()=>c.Title) ?? c.Id.Entry,c.CurrentUpgradeLevel,GetCostDisplay(c),GetStarCostDisplay(c),
            c.Enchantment==null?[]:[c.Enchantment.Id.Entry])).ToList();
        var creatures=combat.Creatures.Select(c=>{
            if(!_usageCreatureKeys.TryGetValue(c,out var key))_usageCreatureKeys[c]=key="game-creature:"+_usageCreatureKeys.Count;
            return new CombatSampleCreature(key,c.ModelId.Entry,
                c.CurrentHp,c.MaxHp,c.Block,c.Powers.GroupBy(p=>p.Id.Entry).ToDictionary(g=>g.Key,g=>g.Sum(p=>p.Amount)));
        }).ToList();
        _usage.ObserveState(new(moment,DateTimeOffset.UtcNow,combat.RoundNumber,state.TurnNumber,combat.CurrentSide.ToString(),state.Phase.ToString(),
            state.Energy,state.Stars,state.Hand.Cards.Count,state.DrawPile.Cards.Count,state.DiscardPile.Cards.Count,state.ExhaustPile.Cards.Count,hand,creatures));
    }
    private static void ObserveUsageOutcome(Player player,string sample)
    {
        if(_usage?.Active==null || _usageRun==null || !ReferenceEquals(player,LocalContext.GetMe(_usageRun))
            || player.PlayerCombatState is not {} state)return;
        _usage.ObserveOutcome(new(){Sample=sample,TurnsTaken=state.TurnNumber,FinalExhaustPileCount=state.ExhaustPile.Cards.Count});
        ObserveUsageState(sample);
    }
    // CombatEnded 在 Player.AfterCombatEnd 清空所有牌堆之后触发，必须在清场前读取。
    [HarmonyPatch(typeof(Player),nameof(Player.AfterCombatEnd))]
    private static class UsagePlayerCleanupPatch
    {
        private static void Prefix(Player __instance)=>UsageSafe(()=>ObserveUsageOutcome(__instance,"before_player_cleanup"));
    }
    private static void ObserveUsageControl()
    {
        if(_usage?.Active==null || _usageRun==null)return;
        var player=LocalContext.GetMe(_usageRun);
        var entries=CombatManager.Instance.History.Entries.ToArray();
        if(entries.Length<_usageHistoryOffset)_usageHistoryOffset=0;
        while(_usageHistoryOffset<entries.Length){
            var entry=entries[_usageHistoryOffset++];
            if(entry is CardPlayStartedEntry start && ReferenceEquals(start.CardPlay.Card.Owner,player)){
                if(!start.CardPlay.IsAutoPlay)_usage.ObserveControl(SolverObservation.Read(AppDomain.CurrentDomain.GetAssemblies()).ControlSource);
                ObserveUsageState("card_play_started");
            }
            if(entry is CardPlayFinishedEntry finish && ReferenceEquals(finish.CardPlay.Card.Owner,player))ObserveUsageState("card_play_finished");
        }
    }
    private static object BuildCombatUsagePage(string? cursor)
    {
        if(IsMultiplayerRun()||RunManager.Instance.NetService.Type==NetGameType.Replay)return new{status="unavailable"};
        return (object?)_usage?.Journal.ReadPage(cursor)??new{status="unavailable"};
    }
    private static void HandleCombatUsage(HttpListenerRequest request,HttpListenerResponse response)
    {
        if(request.HttpMethod!="GET"){SendError(response,405,"Method not allowed");return;}
        var task=RunOnMainThread(()=>BuildCombatUsagePage(request.QueryString["cursor"]));
        if(!task.Wait(TimeSpan.FromSeconds(2))){SendError(response,503,"Main thread unavailable");return;}
        SendJson(response,task.Result);
    }
    [HarmonyPatch(typeof(CombatManager),nameof(CombatManager.Reset))]
    private static class UsageResetPatch
    {
        private static void Prefix()=>UsageSafe(()=>{
            var player=_usageRun==null?null:LocalContext.GetMe(_usageRun);
            if(player?.Creature.IsDead==true)ObserveUsageOutcome(player,"before_defeat_reset");
            EndUsage(player?.Creature.IsDead==true?"complete":"abandoned");
        });
    }
}
