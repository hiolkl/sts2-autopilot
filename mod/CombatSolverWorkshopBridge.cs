using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Nodes;

namespace STS2_MCP;

/// <summary>
/// Thin runtime bridge to the copy of CombatSolver loaded by the Workshop mod.
/// This intentionally calls only the same user-level Full Auto toggle as the
/// solver overlay. It must not reference or invoke the solver search API.
/// </summary>
internal static class CombatSolverWorkshopBridge
{
    private const string WorkshopMarker = @"\steamapps\workshop\content\2868840\";
    private static Assembly? _assembly;
    private static string? _identityLogged;

    public static bool TryEnableFullAuto(out string error)
    {
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return false;

            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            var method = controller.GetMethod("SetFullAuto", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            if (method == null)
            {
                error = "Workshop CombatSolver API missing SolverController.SetFullAuto";
                return false;
            }

            var host = NGame.Instance;
            var state = CombatManager.Instance?.DebugOnlyGetState();
            if (host == null || state == null)
            {
                error = "Combat is not active (NGame or CombatState unavailable)";
                return false;
            }

            method.Invoke(null, new object?[] { host, state, true });
            error = string.Empty;
            return true;
        }
        catch (TargetInvocationException ex)
        {
            error = ex.InnerException?.Message ?? ex.Message;
            return false;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static bool TryGetFullAuto(out bool enabled, out string error)
    {
        enabled = false;
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return false;
            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            var property = controller.GetProperty("FullAutoEnabled", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            if (property == null)
            {
                error = "Workshop CombatSolver API missing SolverController.FullAutoEnabled";
                return false;
            }
            enabled = (bool)(property.GetValue(null) ?? false);
            error = string.Empty;
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static bool TryRequestManualRecalculate(out string error)
    {
        error = string.Empty;
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return false;
            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            var method = controller.GetMethod("RequestSearch", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            if (method == null)
            {
                error = "Workshop CombatSolver API missing SolverController.RequestSearch";
                return false;
            }
            var host = NGame.Instance;
            var state = CombatManager.Instance?.DebugOnlyGetState();
            if (host == null || state == null || CombatManager.Instance?.IsInProgress != true)
            {
                error = "Combat is not active (NGame or CombatState unavailable)";
                return false;
            }
            var parameters = method.GetParameters();
            if (parameters.Length < 3 || parameters.Length > 5)
            {
                error = $"Unexpected RequestSearch signature ({parameters.Length} parameters)";
                return false;
            }
            var reason = Enum.Parse(parameters[2].ParameterType, "Manual", ignoreCase: true);
            var args = new object?[parameters.Length];
            args[0] = host;
            args[1] = state;
            args[2] = reason;
            if (parameters.Length >= 4) args[3] = false;
            method.Invoke(null, args);
            return true;
        }
        catch (TargetInvocationException ex)
        {
            error = ex.InnerException?.Message ?? ex.Message;
            return false;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static bool TrySetRequirePotion(bool required, out string error)
    {
        error = string.Empty;
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return false;
            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            var method = controller.GetMethod("SetRequirePotionForCurrentCombat", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            if (method != null)
            {
                method.Invoke(null, new object?[] { required });
                return true;
            }

            // 适配 CombatSolver 1.0.3+：旧方法已替换为三态药水策略预设 SetPotionPreset(host, state, preset)
            var presetMethod = controller.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                .Where(candidate => string.Equals(candidate.Name, "SetPotionPreset", StringComparison.Ordinal))
                .SingleOrDefault(candidate => candidate.GetParameters().Length == 3);
            if (presetMethod == null)
            {
                error = "Workshop CombatSolver API missing SolverController.SetRequirePotionForCurrentCombat and SetPotionPreset";
                return false;
            }

            var host = NGame.Instance;
            var state = CombatManager.Instance?.DebugOnlyGetState();
            if (host == null || state == null || CombatManager.Instance?.IsInProgress != true)
            {
                error = "Combat is not active (NGame or CombatState unavailable)";
                return false;
            }

            var presetType = presetMethod.GetParameters()[2].ParameterType;
            var presetName = required ? "AllForced" : "AllSmart";
            var presetValue = Enum.Parse(presetType, presetName, ignoreCase: true);
            presetMethod.Invoke(null, new object?[] { host, state, presetValue });
            return true;
        }
        catch (TargetInvocationException ex)
        {
            error = ex.InnerException?.Message ?? ex.Message;
            return false;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static bool TrySetPotionDirective(
        int slot,
        string potionId,
        string directive,
        out string previousDirective,
        out string error)
    {
        previousDirective = string.Empty;
        error = string.Empty;
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return false;

            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            var method = controller.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                .Where(candidate => string.Equals(candidate.Name, "SetPotionDirective", StringComparison.Ordinal))
                .SingleOrDefault(candidate => candidate.GetParameters().Length == 5);
            if (method == null)
            {
                error = "Workshop CombatSolver API missing SolverController.SetPotionDirective";
                return false;
            }

            var host = NGame.Instance;
            var state = CombatManager.Instance?.DebugOnlyGetState();
            if (host == null || state == null || CombatManager.Instance?.IsInProgress != true)
            {
                error = "Combat is not active (NGame or CombatState unavailable)";
                return false;
            }

            var resolveMethod = controller.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                .Where(candidate => string.Equals(candidate.Name, "ResolvePotionDirective", StringComparison.Ordinal))
                .SingleOrDefault(candidate => candidate.GetParameters().Length == 3);
            if (resolveMethod != null)
            {
                var resolved = resolveMethod.Invoke(null, new object?[] { state, slot, potionId });
                previousDirective = resolved?.ToString() ?? string.Empty;
            }

            var parameters = method.GetParameters();
            var directiveType = parameters[4].ParameterType;
            if (!directiveType.IsEnum)
            {
                error = $"Unexpected SetPotionDirective directive type ({directiveType.FullName})";
                return false;
            }
            var parsedDirective = Enum.Parse(directiveType, directive, ignoreCase: true);
            method.Invoke(null, new object?[] { host, state, slot, potionId, parsedDirective });
            return true;
        }
        catch (TargetInvocationException ex)
        {
            error = ex.InnerException?.Message ?? ex.Message;
            return false;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    public static Dictionary<string, object?> GetSolverStatus(out string error)
    {
        error = string.Empty;
        try
        {
            var assembly = Resolve(out error);
            if (assembly == null) return new Dictionary<string, object?>();
            var controller = assembly.GetType("CombatSolver.SolverController", throwOnError: true)!;
            object? Read(string name) => controller.GetProperty(name, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)?.GetValue(null);
            var failure = Read("LastSearchFailureForTesting");
            return new Dictionary<string, object?>
            {
                ["enabled"] = Read("FullAutoEnabled") ?? false,
                ["searching"] = Read("IsSearching") ?? false,
                ["deploying"] = Read("IsDeploying") ?? false,
                ["failed"] = failure != null,
                ["last_error"] = failure?.ToString(),
            };
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return new Dictionary<string, object?>();
        }
    }

    private static Assembly? Resolve(out string error)
    {
        error = string.Empty;
        var loaded = AppDomain.CurrentDomain.GetAssemblies()
            .Where(a => string.Equals(a.GetName().Name, "CombatSolver", StringComparison.OrdinalIgnoreCase))
            .ToList();
        if (loaded.Count == 0)
        {
            error = "WorkshopCombatSolverNotLoaded";
            return null;
        }
        if (loaded.Count != 1)
        {
            error = $"DUPLICATE_COMBATSOLVER_ASSEMBLY count={loaded.Count}";
            return null;
        }

        var assembly = loaded[0];
        var location = assembly.Location;
        if (string.IsNullOrWhiteSpace(location) ||
            location.IndexOf(WorkshopMarker, StringComparison.OrdinalIgnoreCase) < 0)
        {
            error = $"CombatSolver assembly is not from Steam Workshop: {location}";
            return null;
        }

        _assembly = assembly;
        var identity = $"name={assembly.GetName().Name};version={assembly.GetName().Version};location={location}";
        if (!string.Equals(_identityLogged, identity, StringComparison.Ordinal))
        {
            _identityLogged = identity;
            Console.WriteLine($"[STS2_MCP] WorkshopCombatSolverLoaded {identity}");
        }
        return assembly;
    }
}
