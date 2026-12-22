using System;
using System.Collections.Generic;

namespace STS2_MCP.CardUsage;

// 只管理战斗身份与快照修订；所有卡牌次数和贡献来自律析。
public sealed class CombatMetricsCollector(string session, string epoch, Action<Action> schedule,
    Func<UsageContext, BattleImpacts> readMetrics)
{
    public UsageJournal Journal { get; } = new(session, epoch);
    public BattleUsageSnapshot? Active { get; private set; }
    private bool _observedControl;
    private List<CombatStateSample> _samples=[];
    private int _droppedSamples;
    public void Begin(UsageContext context, string roomKey, bool fromStart)
    {
        End("abandoned");
        _observedControl=false;
        _samples=[];_droppedSamples=0;
        Active = new() { Context=context, RoomKey=roomKey, CollectorEpoch=epoch,
            Coverage=fromStart ? "complete" : "partial", Revision=1, ObservedAt=DateTimeOffset.UtcNow };
        Journal.Append(Active);
    }
    public void MarkPartial() { if(Active!=null) Active=Active with {Coverage="partial",Revision=Active.Revision+1}; }
    public void ObserveControl(string source)
    {
        if(Active==null || Active.ControlSource=="mixed")return;
        var next=!_observedControl ? source
            : Active.ControlSource==source ? source : "mixed";
        _observedControl=true;
        Active=Active with {ControlSource=next,Revision=Active.Revision+1};
    }
    public void End(string status)
    {
        if(Active==null)return;
        var ended=Active with {Status=status,Revision=Active.Revision+1,ObservedAt=DateTimeOffset.UtcNow};
        Active=null; Journal.Append(ended);
        if(status!="complete")return;
        var context=ended.Context with {StateSamples=[.._samples],DroppedStateSamples=_droppedSamples};
        schedule(()=>Journal.Append(ended with {Impacts=readMetrics(context),Revision=ended.Revision+1,ObservedAt=DateTimeOffset.UtcNow}));
    }
    public void ObserveState(CombatStateSample sample)
    {
        if(Active==null)return;
        if(_samples.Count>=2000){_droppedSamples++;return;}
        _samples.Add(sample);
    }
    public void ObserveOutcome(CombatOutcomeObservation outcome)
    {
        if(Active!=null) Active=Active with {Outcome=outcome,Revision=Active.Revision+1};
    }
}
