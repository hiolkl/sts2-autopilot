using System.Collections.Generic;

namespace STS2_MCP;

/// <summary>原生普通边与原生额外边共用的路线预算验证，不根据房间类型取舍。</summary>
internal static class MapRouteLegality
{
    internal static int? Cost<T>(IReadOnlyList<T> route, HashSet<(T From, T To)> ordinary,
        HashSet<(T From, T To)> extra, int? remaining) where T : notnull
    {
        var used = 0;
        for (var i = 1; i < route.Count; i++)
        {
            var edge = (route[i - 1], route[i]);
            if (ordinary.Contains(edge)) continue;
            if (!extra.Contains(edge)) return null;
            used++;
            if (remaining == null || used > remaining.Value) return null;
        }
        return used;
    }
}
