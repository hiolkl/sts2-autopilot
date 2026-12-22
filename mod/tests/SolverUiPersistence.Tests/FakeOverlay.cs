using System.Runtime.CompilerServices;

namespace CombatSolver;

// The external API observed in Workshop 0.50.1, without the native Godot runtime.
internal static class SolverOverlay
{
    private static bool _userHiddenFromShortcut;
    public static bool Visible { get; private set; }
    public static bool AcceptShortcut { get; set; } = true;

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void ShowLayer() => Visible = !_userHiddenFromShortcut;

    [MethodImpl(MethodImplOptions.NoInlining)]
    internal static bool ToggleVisibilityFromShortcut()
    {
        if (!AcceptShortcut) return false;
        _userHiddenFromShortcut = !_userHiddenFromShortcut;
        Visible = !_userHiddenFromShortcut;
        return true;
    }

    public static void Publish() => ShowLayer();
    public static void Recreate() { _userHiddenFromShortcut = false; Visible = true; }
}
