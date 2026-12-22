using System;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Threading;
using HarmonyLib;

namespace STS2_MCP;

/// <summary>
/// Keeps the external solver's shortcut visibility across game restarts.
/// Only presentation methods are patched; unsupported APIs leave the solver unchanged.
/// </summary>
internal static class CombatSolverUiPersistence
{
    private sealed record Preference(bool Hidden);
    private static readonly Harmony Patcher = new("com.sts2mcp.solver-ui-persistence");
    private static string? _path;
    private static Action<string> _log = _ => { };
    private static Action<string> _error = _ => { };
    private static Assembly? _pendingAssembly;
    private static FieldInfo? _hiddenField;
    private static bool _hidden;
    private static bool _installed;

    public static void Initialize(string path, Action<string> log, Action<string> error)
    {
        _log = log;
        _error = error;
        try
        {
            _hidden = File.Exists(path)
                ? (JsonSerializer.Deserialize<Preference>(File.ReadAllText(path))
                    ?? throw new JsonException("Visibility preference contained null.")).Hidden
                : false;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            _error($"[STS2 MCP] Solver UI persistence disabled: {ex.Message}");
            return;
        }
        _path = path;
        AppDomain.CurrentDomain.AssemblyLoad += OnAssemblyLoad;
        foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
            QueueAssembly(assembly);
    }

    private static void OnAssemblyLoad(object? sender, AssemblyLoadEventArgs args)
        => QueueAssembly(args.LoadedAssembly);

    private static void QueueAssembly(Assembly assembly)
    {
        if (assembly.GetName().Name == "CombatSolver")
            Interlocked.Exchange(ref _pendingAssembly, assembly);
    }

    // Assembly loading can occur off-thread; patch and restore on the game's main thread.
    public static void InstallPending()
    {
        var assembly = Interlocked.Exchange(ref _pendingAssembly, null);
        if (assembly == null || _path == null || _installed) return;
        AppDomain.CurrentDomain.AssemblyLoad -= OnAssemblyLoad;
        const BindingFlags flags = BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic;
        var overlay = assembly.GetType("CombatSolver.SolverOverlay");
        var hidden = overlay?.GetField("_userHiddenFromShortcut", flags);
        var show = overlay?.GetMethod("ShowLayer", flags, null, Type.EmptyTypes, null);
        var toggle = overlay?.GetMethod("ToggleVisibilityFromShortcut", flags, null, Type.EmptyTypes, null);
        if (hidden?.FieldType != typeof(bool) || hidden.IsInitOnly || hidden.IsLiteral
            || show?.ReturnType != typeof(void) || toggle?.ReturnType != typeof(bool))
        {
            _log("[STS2 MCP] Solver UI persistence unavailable: external solver visibility API changed.");
            return;
        }
        try
        {
            _hiddenField = hidden;
            Patcher.Patch(show, prefix: new HarmonyMethod(typeof(CombatSolverUiPersistence), nameof(RestoreVisibility)));
            Patcher.Patch(toggle, postfix: new HarmonyMethod(typeof(CombatSolverUiPersistence), nameof(SaveVisibility)));
            RestoreVisibility();
            _installed = true;
            _log($"[STS2 MCP] Solver UI persistence active: hidden={_hidden}");
        }
        catch (Exception ex) when (ex is HarmonyException or ArgumentException or InvalidOperationException or MemberAccessException)
        {
            Patcher.UnpatchAll(Patcher.Id);
            _hiddenField = null;
            _error($"[STS2 MCP] Solver UI persistence unavailable: {ex.Message}");
        }
    }

    private static void RestoreVisibility()
        => _hiddenField!.SetValue(null, _hidden);

    private static void SaveVisibility(bool __result)
    {
        // A rejected shortcut (outside combat, dialog open, etc.) changes no preference.
        if (!__result) return;
        _hidden = (bool)_hiddenField!.GetValue(null)!;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_path!)!);
            var temporary = _path + ".tmp";
            File.WriteAllText(temporary, JsonSerializer.Serialize(new Preference(_hidden)));
            File.Move(temporary, _path!, overwrite: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _error($"[STS2 MCP] Solver UI visibility changed for this session but could not be saved: {ex.Message}");
        }
    }
}
