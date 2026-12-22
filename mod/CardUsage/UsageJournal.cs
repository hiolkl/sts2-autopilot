using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace STS2_MCP.CardUsage;

public sealed class UsageJournal(string session, string epoch)
{
    private readonly List<BattleUsageSnapshot> _battles=[];
    private List<BattleUsageSnapshot>? _pageSnapshot;
    private string? _pageToken;
    private long _revision;
    private long _pageRevision;
    private bool _truncated;
    public void Append(BattleUsageSnapshot snapshot)
    {
        var index=_battles.FindIndex(b=>b.AttemptId==snapshot.AttemptId);
        if(index>=0){if(_battles[index].Revision>=snapshot.Revision)return;_battles[index]=snapshot;}
        else _battles.Add(snapshot);
        _revision++;
        if(_battles.Count>200){_battles.RemoveAt(0);_truncated=true;}
    }
    public UsagePage ReadPage(string? cursor,int limit=20)
    {
        int offset=0;
        if(string.IsNullOrEmpty(cursor)){
            _pageSnapshot=[.._battles];_pageRevision=_revision;_pageToken=Guid.NewGuid().ToString("N");
        }else{
            var parts=cursor.Split(':');
            if(parts.Length!=2||parts[0]!=_pageToken||!int.TryParse(parts[1],out offset)||offset<0||_pageSnapshot==null||offset>_pageSnapshot.Count)
                return new(){Status="cursor_expired",RunSessionId=session,CollectorEpoch=epoch};
        }
        int count=Math.Clamp(limit,1,20);
        var items=new List<BattleUsageSnapshot>();int bytes=1024;
        foreach(var b in _pageSnapshot!.Skip(offset).Take(count)){
            int size=JsonSerializer.SerializeToUtf8Bytes(b).Length;
            if(items.Count>0 && bytes+size>1900*1024)break;
            items.Add(b);bytes+=size;
        }
        return new(){RunSessionId=session,CollectorEpoch=epoch,SnapshotRevision=_pageRevision,Truncated=_truncated,
            Battles=items,NextCursor=offset+items.Count<_pageSnapshot.Count?$"{_pageToken}:{offset+items.Count}":null};
    }
}
