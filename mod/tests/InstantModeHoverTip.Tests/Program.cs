using STS2_MCP;
using MegaCrit.Sts2.Core.HoverTips;

for (var index = 0; index < 2; index++)
{
    var tip = InstantModeHoverTip.Create();
    IHoverTip contract = tip;
    if (contract.Id != "sts2mcp_instant_mode" || tip.Title != "Instant Mode"
        || tip.Description != "When enabled, most in-game animations become instant."
        || contract.CanonicalModel != null || contract.IsInstanced || contract.IsSmart || contract.IsDebuff)
        throw new Exception("瞬时模式提示未保留正确文本与普通提示语义");
}
Console.WriteLine("PASS repeated instant-mode tooltip creation against the real game assembly");
