using System.Reflection;
namespace STS2_MCP.CardUsage;
public static class VersionIdentity
{
    public static string Read(Assembly assembly,string? release=null,string? commit=null) =>
        $"{release??assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion??assembly.GetName().Version?.ToString()??"unknown"}:{commit??""}:{assembly.ManifestModule.ModuleVersionId}";
}
