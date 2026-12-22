using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Models.Relics;

namespace STS2_MCP;

/// <summary>
/// 娇嫩蕨草（DelicateFrond）的局外用药规则。
///
/// 遗物效果：<c>BeforeCombatStart</c> 时把空的药水槽补满。因此药水在整局里是"可再生"的，
/// 每喝掉一瓶，下一场战斗开始时就会用一瓶随机药水补回来。
///
/// 唯一职责：<see cref="Tick"/> 把"可再生"翻译成求解器的按瓶机会成本——有蕨草时把所有持有药水
/// 从默认 9 血降到 0。求解器按固定 9 血估价会把药水一路囤到死，而蕨草场次里用了就是净赚。
///
/// 关于阈值取 0 而不是 0.5：求解器的机会成本是整数（0–100），0.5 无法表示。两者实际等价——
/// 0.5 血要求"至少省 1 点血才用"，0 血是"不扣分"，而对战损零影响的药水在路线同分时会输给
/// <c>ProjectedBattlePotionCount</c> 更少的路线，两种设置下都不会被选中。
///
/// 与求解器的耦合只走反射，且按"名字 + 参数个数"探测，不绑定签名与版本：
/// 求解器改名或换版本时本类只会退化为"不生效"，不会抛异常打断游戏。
/// </summary>
internal static class DelicateFrondPotionRule
{
    private const string SolverSettingsTypeName = "CombatSolver.SolverSettings";

    /// <summary>有蕨草时的按瓶机会成本（求解器默认是 9）。</summary>
    private const int FernPotionThreshold = 0;

    /// <summary>是否把持有药水的求解器机会成本降到 <see cref="FernPotionThreshold"/>。关掉即完全不碰求解器。</summary>
    internal static bool EnableSolverCostRelief { get; set; } = true;

    /// <summary>本类设过的覆盖：potionId → 阈值。只用于复位自己动过的键。</summary>
    private static readonly Dictionary<string, int?> Applied = new(StringComparer.Ordinal);

    /// <summary>上次会话残留的覆盖键（来自旁路文件），用于跨重启复位。</summary>
    private static readonly HashSet<string> Persisted = new(StringComparer.Ordinal);

    private static string? _sidecarPath;

    private static bool _probed;
    private static string _probeError = string.Empty;
    private static PropertyInfo? _currentProperty;
    private static MethodInfo? _applyThreshold;
    private static MethodInfo? _update;
    private static bool _canReset;
    private static string _lastSignature = string.Empty;

    /// <summary>
    /// 加载跨会话的覆盖记录。必须在游戏启动时调用一次；缺省时本类仍可用，
    /// 只是无法清理上次会话残留的覆盖。
    /// </summary>
    internal static void Initialize(string path)
    {
        _sidecarPath = path;
        try
        {
            if (!File.Exists(path)) return;
            var ids = JsonSerializer.Deserialize<string[]>(File.ReadAllText(path));
            if (ids == null) return;
            foreach (var id in ids)
            {
                if (!string.IsNullOrWhiteSpace(id)) Persisted.Add(id);
            }
            Console.WriteLine($"[STS2_MCP] DelicateFrondPotionRule pending overrides from previous session: {Persisted.Count}");
        }
        catch (Exception ex)
        {
            LogOnce($"sidecar-read:{ex.GetType().Name}", $"DelicateFrondPotionRule sidecar read skipped: {ex.Message}");
        }
    }

    /// <summary>遗物是否在场。按类型判断，避免 Entry 重命名导致规则失效。</summary>
    internal static bool HasRelic(Player player)
    {
        try
        {
            return player.Relics.Any(relic => relic is DelicateFrond);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// 同步求解器的按瓶机会成本。幂等：没有变化时不写设置。
    /// 必须在主线程调用（由 BuildPlayerState 触发）。
    /// </summary>
    internal static void Tick(Player player)
    {
        try
        {
            if (!EnableSolverCostRelief)
            {
                Sync(new Dictionary<string, int?>(StringComparer.Ordinal));
                return;
            }
            var desired = ComputeDesiredOverrides(player);
            if (desired == null) return;
            Sync(desired);
        }
        catch (Exception ex)
        {
            LogOnce($"tick:{ex.GetType().Name}", $"DelicateFrondPotionRule skipped: {ex.Message}");
        }
    }

    /// <summary>
    /// 目标覆盖表：potionId → 阈值。没有蕨草时返回空表（触发复位）。
    /// 求解器不可用时返回 null，调用方直接跳过，不做任何写入。
    /// </summary>
    private static Dictionary<string, int?>? ComputeDesiredOverrides(Player player)
    {
        var assembly = ResolveSolverAssembly();
        if (assembly == null) return null;
        if (!Probe(assembly)) return null;

        var desired = new Dictionary<string, int?>(StringComparer.Ordinal);
        if (!HasRelic(player)) return desired;
        if (player.PotionSlots == null) return desired;

        for (var slot = 0; slot < player.PotionSlots.Count; slot++)
        {
            var potion = player.PotionSlots[slot];
            if (potion == null) continue;
            var id = potion.Id.Entry;
            if (string.IsNullOrEmpty(id)) continue;
            desired[id] = FernPotionThreshold;
        }
        return desired;
    }

    /// <summary>把差异写回求解器设置；一次 Tick 最多一次 Update。</summary>
    private static void Sync(Dictionary<string, int?> desired)
    {
        if (_currentProperty == null || _applyThreshold == null || _update == null) return;

        // 已知键 = 本次会话设过的 + 上次会话残留的（崩溃/重启后 Applied 是空的）。
        var known = new HashSet<string>(Applied.Keys, StringComparer.Ordinal);
        known.UnionWith(Persisted);

        var toSet = new List<KeyValuePair<string, int?>>();
        foreach (var pair in desired)
        {
            if (!Applied.TryGetValue(pair.Key, out var current) || current != pair.Value)
                toSet.Add(pair);
        }
        if (_canReset)
        {
            foreach (var key in known)
            {
                if (!desired.ContainsKey(key))
                    toSet.Add(new KeyValuePair<string, int?>(key, null));
            }
        }
        if (toSet.Count == 0) return;

        var data = _currentProperty.GetValue(null);
        if (data == null)
        {
            LogOnce("current-null", "DelicateFrondPotionRule: SolverSettings.Current is null");
            return;
        }

        foreach (var pair in toSet)
        {
            data = _applyThreshold.Invoke(null, new object?[] { data, pair.Key, pair.Value });
            if (data == null)
            {
                LogOnce("apply-null", "DelicateFrondPotionRule: ApplyPotionThresholdOverride returned null");
                return;
            }
        }
        _update.Invoke(null, new[] { data });

        foreach (var pair in toSet)
        {
            if (pair.Value == null) Applied.Remove(pair.Key);
            else Applied[pair.Key] = pair.Value;
        }
        // 残留键只应影响一次：同步后以实际生效的集合为准，避免每帧重复写 null。
        Persisted.Clear();
        foreach (var key in Applied.Keys) Persisted.Add(key);
        SaveSidecar();

        var signature = string.Join(",", Applied.OrderBy(p => p.Key, StringComparer.Ordinal)
            .Select(p => $"{p.Key}={p.Value?.ToString() ?? "default"}"));
        if (!string.Equals(signature, _lastSignature, StringComparison.Ordinal))
        {
            _lastSignature = signature;
            Console.WriteLine($"[STS2_MCP] DelicateFrondPotionRule applied [{signature}]");
        }
    }

    /// <summary>
    /// 记录本类设过的药水 ID。覆盖是持久化的，若游戏在设置覆盖期间退出，
    /// 下次启动时 Applied 为空、无从判断哪些键是本类写的，会永久残留成 0。
    /// 这个旁路文件用来跨会话复位。
    /// </summary>
    private static void SaveSidecar()
    {
        if (string.IsNullOrEmpty(_sidecarPath)) return;
        try
        {
            var ids = Applied.Keys.OrderBy(k => k, StringComparer.Ordinal).ToArray();
            if (ids.Length == 0)
            {
                if (File.Exists(_sidecarPath)) File.Delete(_sidecarPath);
                return;
            }
            File.WriteAllText(_sidecarPath, JsonSerializer.Serialize(ids));
        }
        catch (Exception ex)
        {
            LogOnce($"sidecar:{ex.GetType().Name}", $"DelicateFrondPotionRule sidecar write skipped: {ex.Message}");
        }
    }

    /// <summary>求解器程序集：按已加载程序集名查找，不依赖安装路径与版本。</summary>
    private static Assembly? ResolveSolverAssembly()
    {
        var loaded = AppDomain.CurrentDomain.GetAssemblies()
            .Where(a => string.Equals(a.GetName().Name, "CombatSolver", StringComparison.OrdinalIgnoreCase))
            .ToList();
        if (loaded.Count == 1) return loaded[0];
        if (loaded.Count > 1)
            LogOnce($"dup:{loaded.Count}", $"DelicateFrondPotionRule: duplicate CombatSolver assemblies count={loaded.Count}");
        return null;
    }

    /// <summary>能力探测：只认名字与参数个数，签名变化时退化为不支持而不是崩溃。</summary>
    private static bool Probe(Assembly assembly)
    {
        if (_probed) return _probeError.Length == 0;
        _probed = true;

        const BindingFlags flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static;
        var settings = assembly.GetType(SolverSettingsTypeName, throwOnError: false);
        if (settings == null)
        {
            _probeError = $"{SolverSettingsTypeName} not found";
            LogOnce("probe-type", $"DelicateFrondPotionRule unsupported: {_probeError}");
            return false;
        }

        _currentProperty = settings.GetProperty("Current", flags);
        _applyThreshold = settings.GetMethods(flags)
            .FirstOrDefault(m => m.Name == "ApplyPotionThresholdOverride" && m.GetParameters().Length == 3);
        _update = settings.GetMethods(flags)
            .FirstOrDefault(m => m.Name == "Update" && m.GetParameters().Length == 1);

        if (_currentProperty == null || _applyThreshold == null || _update == null)
        {
            _probeError = "SolverSettings surface changed";
            LogOnce("probe-members", $"DelicateFrondPotionRule unsupported: {_probeError}");
            return false;
        }

        // 第三参数是否可空决定能否复位；不可空时只做"降为 0"，不尝试清空。
        var thresholdParam = _applyThreshold.GetParameters()[2].ParameterType;
        _canReset = Nullable.GetUnderlyingType(thresholdParam) != null || !thresholdParam.IsValueType;
        if (!_canReset)
            LogOnce("probe-reset", "DelicateFrondPotionRule: threshold override is not nullable, resets disabled");
        return true;
    }

    private static readonly HashSet<string> Logged = new(StringComparer.Ordinal);

    private static void LogOnce(string key, string message)
    {
        if (!Logged.Add(key)) return;
        Console.WriteLine($"[STS2_MCP] {message}");
    }
}
