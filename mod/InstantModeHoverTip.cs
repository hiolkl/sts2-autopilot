using System.Runtime.CompilerServices;
using MegaCrit.Sts2.Core.HoverTips;

namespace STS2_MCP;

internal static class InstantModeHoverTip
{
    internal static HoverTip Create()
    {
        var tip = default(HoverTip);
        Id(ref tip) = "sts2mcp_instant_mode";
        Title(ref tip) = "Instant Mode";
        Description(ref tip) = "When enabled, most in-game animations become instant.";
        return tip;
    }

    [UnsafeAccessor(UnsafeAccessorKind.Field, Name = "<Id>k__BackingField")]
    private static extern ref string Id(ref HoverTip tip);

    [UnsafeAccessor(UnsafeAccessorKind.Field, Name = "<Title>k__BackingField")]
    private static extern ref string Title(ref HoverTip tip);

    [UnsafeAccessor(UnsafeAccessorKind.Field, Name = "<Description>k__BackingField")]
    private static extern ref string Description(ref HoverTip tip);
}
