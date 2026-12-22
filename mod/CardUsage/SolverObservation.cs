using System;
using System.Collections.Generic;
using System.Reflection;

namespace STS2_MCP.CardUsage;

public sealed record SolverObservation(string? Version,string ControlSource)
{
    public static SolverObservation Read(IEnumerable<Assembly> assemblies)
    {
        foreach(var assembly in assemblies)
        {
            try
            {
                var type=assembly.GetType("CombatSolver.SolverController",false);
                if(type==null)continue;
                bool ReadFlag(string name) {
                    var property=type.GetProperty(name,BindingFlags.Static|BindingFlags.Public|BindingFlags.NonPublic);
                    if(property?.PropertyType!=typeof(bool)||property.GetMethod==null)throw new MissingMemberException(name);
                    return (bool)property.GetValue(null)!;
                }
                var full=ReadFlag("FullAutoEnabled"); var deploying=ReadFlag("IsDeploying"); var searching=ReadFlag("IsSearching");
                return new(VersionIdentity.Read(assembly),full||deploying||searching?"solver_observed":"unknown");
            }
            catch { return new(null,"unknown"); }
        }
        return new(null,"unknown");
    }
}
