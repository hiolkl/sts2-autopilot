using System;
using System.Linq;
using System.Reflection;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Multiplayer.Game;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

/// <summary>
/// 战斗动画倍速控制器（独立封装，不依赖战斗求解器的内部状态）。
/// 仅在「单人 + 全自动战斗 + 无其他变速控制器」时把 Engine.TimeScale 设为期望倍速（1..4）；
/// 暂停、退出战斗、切换手动/顾问模式、退回主菜单、退出游戏或检测到多控制器时立即安全归还为 1。
/// </summary>
internal static class CombatTimeScale
{
    public const double MinScale = 1d;
    public const double MaxScale = 4d;

    private static double _desiredScale = 1d;
    // 1 表示当前未持有（未修改过 Engine.TimeScale）；>1 表示当前值由本控制器写入。
    private static double _ownedScale = 1d;
    private static string? _lastReleaseReason;
    private static PropertyInfo? _fullAutoProperty;

    public static double DesiredScale => _desiredScale;
    public static bool IsOwned => _ownedScale > 1d;

    public static double NormalizeScale(double value)
    {
        if (double.IsNaN(value) || double.IsInfinity(value)) return MinScale;
        return Math.Clamp(Math.Round(value), MinScale, MaxScale);
    }

    /// <summary>从配置文件读取时只写入期望值，不立即修改引擎状态。</summary>
    public static void SetConfiguredScale(double scale)
    {
        _desiredScale = NormalizeScale(scale);
    }

    /// <summary>运行时（MCP 动作）设置倍速并立即按当前条件生效或归还。</summary>
    public static void SetDesiredScale(double scale)
    {
        _desiredScale = NormalizeScale(scale);
        Tick();
    }

    public static System.Collections.Generic.Dictionary<string, object?> GetStatus()
    {
        double applied;
        try { applied = Engine.TimeScale; }
        catch { applied = 1d; }
        return new System.Collections.Generic.Dictionary<string, object?>
        {
            ["desired_scale"] = _desiredScale,
            ["applied_scale"] = applied,
            ["owned"] = IsOwned,
            ["active"] = IsOwned && NearlyEqual(applied, _ownedScale),
            ["last_release_reason"] = _lastReleaseReason,
        };
    }

    /// <summary>每帧在主线程调用：根据当前状态应用或归还倍速。</summary>
    public static void Tick()
    {
        try
        {
            var tree = Engine.GetMainLoop() as SceneTree;
            if (!CanApply(tree, out var releaseReason))
            {
                Release(releaseReason);
                return;
            }

            // 其他控制器改写了倍速：放弃所有权，不覆盖对方的值。
            if (_ownedScale > 1d && !NearlyEqual(Engine.TimeScale, _ownedScale))
            {
                _ownedScale = 1d;
                _lastReleaseReason = "external_time_controller";
                return;
            }

            if (_desiredScale <= 1d)
            {
                Release("disabled");
                return;
            }

            if (_ownedScale <= 1d)
            {
                // 只有当前没有任何变速控制器（TimeScale 仍为 1）时才接管。
                if (!NearlyEqual(Engine.TimeScale, 1d))
                {
                    _lastReleaseReason = "external_time_controller";
                    return;
                }
            }

            Engine.TimeScale = _desiredScale;
            _ownedScale = _desiredScale;
        }
        catch (Exception ex)
        {
            Release("error");
            GD.PrintErr($"[STS2 MCP] CombatTimeScale tick failed: {ex.Message}");
        }
    }

    private static bool CanApply(SceneTree? tree, out string reason)
    {
        if (tree == null || tree.Root == null) { reason = "no_scene_tree"; return false; }
        if (tree.Paused) { reason = "game_paused"; return false; }
        if (!RunManager.Instance.IsInProgress) { reason = "no_run"; return false; }
        var netService = RunManager.Instance.NetService;
        if (netService == null || netService.Type != NetGameType.Singleplayer)
        {
            reason = "not_singleplayer";
            return false;
        }
        if (netService.Type.IsMultiplayer()) { reason = "multiplayer"; return false; }
        var combat = CombatManager.Instance;
        if (combat == null || !combat.IsInProgress) { reason = "not_in_combat"; return false; }
        if (combat.IsPaused) { reason = "combat_paused"; return false; }
        if (combat.IsOverOrEnding) { reason = "combat_ending"; return false; }
        var runState = RunManager.Instance.DebugOnlyGetState();
        if (runState == null || runState.Players.Count != 1) { reason = "not_single_player_run"; return false; }
        if (!TryReadFullAuto(out var fullAuto) || !fullAuto)
        {
            reason = "not_full_auto";
            return false;
        }
        reason = string.Empty;
        return true;
    }

    private static void Release(string? reason)
    {
        var wasOwned = _ownedScale > 1d;
        var owned = _ownedScale;
        _ownedScale = 1d;
        if (wasOwned)
        {
            try
            {
                // 只有引擎当前值仍是我们写入的值时才归还，避免覆盖其他控制器。
                if (NearlyEqual(Engine.TimeScale, owned)) Engine.TimeScale = 1d;
            }
            catch { /* 退出/场景销毁阶段引擎可能不可用 */ }
        }
        if (!string.Equals(_lastReleaseReason, reason)) _lastReleaseReason = reason;
    }

    private static bool TryReadFullAuto(out bool enabled)
    {
        enabled = false;
        try
        {
            if (_fullAutoProperty == null)
            {
                var assembly = AppDomain.CurrentDomain.GetAssemblies()
                    .FirstOrDefault(a => string.Equals(a.GetName().Name, "CombatSolver", StringComparison.OrdinalIgnoreCase));
                var controller = assembly?.GetType("CombatSolver.SolverController");
                _fullAutoProperty = controller?.GetProperty(
                    "FullAutoEnabled",
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
            }
            if (_fullAutoProperty == null) return false;
            enabled = (bool)(_fullAutoProperty.GetValue(null) ?? false);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool NearlyEqual(double a, double b) => Math.Abs(a - b) < 0.0001d;
}
