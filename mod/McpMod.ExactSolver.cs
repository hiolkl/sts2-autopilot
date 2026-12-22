using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Entities.Potions;
using MegaCrit.Sts2.Core.Models;
using RandomForeseer.InCombat.Simulation;

namespace STS2_MCP;

/// <summary>
/// 战斗内核的稳定适配层。
///
/// combat solver 源码中的核心思路是：在真实 CombatState 上建立可回放的
/// 战斗快照，展开合法牌/药水/结束回合动作，用 beam 保留高质量分支，然后
/// 通过游戏原生 ActionQueue 执行。这里复用 RandomForeseer 的规则模拟器，
/// 把该契约暴露成 MCP 的异步接口；不依赖 combat solver 中无法直接编译的
/// Godot UI 包装层。
/// </summary>
public static partial class McpMod
{
    private sealed record CombatKernelAction(
        string Card,
        string? Target,
        int PotionSlot = -1,
        string? PotionId = null,
        bool EndTurn = false)
    {
        public bool IsPotion => PotionSlot >= 0;
    }

    private sealed class CombatKernelCandidate
    {
        public List<CombatKernelAction> Path { get; init; } = new();
        public bool Win { get; set; }
        public int Hp { get; set; }
        public int EnemyHp { get; set; }
        public int Turns { get; set; }
        public long Score { get; set; }
    }

    private sealed class ExactJob
    {
        public int Id { get; init; }
        public ICombatState RootState { get; init; } = null!;
        public Player Player { get; init; } = null!;
        public List<CombatKernelCandidate> Frontier { get; set; } = new();
        public List<CombatKernelCandidate> NextFrontier { get; } = new();
        public int FrontierIndex { get; set; }
        public int Depth { get; set; }
        public int Nodes { get; set; }
        // Match the user's combat solver Custom/Deep profile by default.
        public int BeamWidth { get; init; } = 45;
        public int MaxNodes { get; init; } = 12000;
        public int MaxTurns { get; init; } = 30;
        public CombatKernelCandidate? Best { get; set; }
        public bool Completed { get; set; }
        public string? Error { get; set; }
        public string Phase { get; set; } = "beam";
    }

    private static readonly Dictionary<int, ExactJob> _exactJobs = new();
    private static int _nextExactJobId = 1;

    private static Dictionary<string, object?> StartExactCombatSolve()
    {
        var combatState = CombatManager.Instance.DebugOnlyGetState();
        if (combatState == null) return Error("No combat state");
        var player = GetLocalPlayer(combatState);
        if (player == null) return Error("No local player");
        if (!CombatManager.Instance.IsInProgress || !IsPlayPhase(player))
            return Error("Not in player combat phase");

        // Completed jobs are removed before the next turn so an old poll result
        // cannot block a fresh search.
        foreach (var stale in _exactJobs.Values.Where(j => j.Completed).ToList())
            _exactJobs.Remove(stale.Id);
        if (_exactJobs.Values.Any(j => !j.Completed))
            return Error("A combat solve is already running");

        var id = _nextExactJobId++;
        var job = new ExactJob
        {
            Id = id,
            RootState = combatState,
            Player = player,
            Frontier = new List<CombatKernelCandidate>
            {
                new CombatKernelCandidate()
            }
        };
        _exactJobs[id] = job;
        return new Dictionary<string, object?>
        {
            ["status"] = "running",
            ["job_id"] = id,
            ["solver"] = "combat_solver_compat_beam",
            ["nodes"] = 0,
            ["depth"] = 0
        };
    }

    private static Dictionary<string, object?> PollExactCombatSolve(Dictionary<string, JsonElement> data)
    {
        if (!data.TryGetValue("job_id", out var idElem) || !idElem.TryGetInt32(out var id))
            return Error("Missing 'job_id'");
        if (!_exactJobs.TryGetValue(id, out var job))
            return Error("Unknown combat solve job");

        var result = new Dictionary<string, object?>
        {
            ["status"] = job.Completed ? "complete" : "running",
            ["job_id"] = id,
            ["solver"] = "combat_solver_compat_beam",
            ["phase"] = job.Phase,
            ["nodes"] = job.Nodes,
            ["depth"] = job.Depth,
            ["frontier"] = job.Frontier.Count
        };
        if (!job.Completed) return result;
        if (!string.IsNullOrEmpty(job.Error))
        {
            result["status"] = "error";
            result["error"] = job.Error;
            return result;
        }

        var best = job.Best ?? new CombatKernelCandidate();
        var fullRoute = best.Path.Select(ToRouteAction).ToList();
        var firstTurn = new List<Dictionary<string, object?>>();
        foreach (var action in best.Path)
        {
            firstTurn.Add(ToRouteAction(action));
            if (action.EndTurn) break;
        }

        result["win"] = best.Win;
        result["final_hp"] = best.Hp;
        result["final_enemy_hp"] = best.EnemyHp;
        result["turns"] = best.Turns;
        result["plays"] = firstTurn
            .Where(a => (a["type"] as string) == "play_card")
            .ToList();
        result["use_potions"] = firstTurn
            .Where(a => (a["type"] as string) == "use_potion")
            .ToList();
        result["first_turn_route"] = firstTurn;
        result["route"] = fullRoute;
        return result;
    }

    /// <summary>每帧只处理少量候选，避免后台求解阻塞游戏主线程。</summary>
    private static void ProcessExactSolverJobs()
    {
        var job = _exactJobs.Values.FirstOrDefault(j => !j.Completed);
        if (job == null) return;
        try
        {
            // A turn can end while an HTTP client is polling. Retire the old
            // search immediately so the next combat can start a fresh root.
            if (!CombatManager.Instance.IsInProgress || !IsPlayPhase(job.Player))
            {
                job.Error = "Combat phase ended while solving";
                job.Phase = "stale";
                job.Completed = true;
                return;
            }
            StepCombatKernel(job);
        }
        catch (Exception ex)
        {
            job.Error = ex.Message;
            job.Completed = true;
            job.Phase = "error";
        }
    }

    private static void StepCombatKernel(ExactJob job)
    {
        if (job.Nodes >= job.MaxNodes)
        {
            CompleteCombatKernel(job);
            return;
        }

        const int candidatesPerFrame = 2;
        var processed = 0;
        while (processed++ < candidatesPerFrame && !job.Completed)
        {
            if (job.FrontierIndex >= job.Frontier.Count)
            {
                AdvanceCombatBeam(job);
                if (job.Completed) return;
                continue;
            }

            var candidate = job.Frontier[job.FrontierIndex++];
            var evaluation = ReplayKernelPath(job.RootState, job.Player, candidate.Path);
            job.Nodes++;
            if (evaluation == null) continue;

            ApplyEvaluation(candidate, evaluation.Value);
            if (candidate.Win || candidate.Hp <= 0 || candidate.Turns >= job.MaxTurns)
            {
                ConsiderCombatKernelResult(job, candidate);
                continue;
            }

            foreach (var action in GenerateKernelActions(evaluation.Value.Simulator, job.Player, candidate.Path))
            {
                if (job.Nodes >= job.MaxNodes) break;
                var child = new CombatKernelCandidate
                {
                    Path = new List<CombatKernelAction>(candidate.Path) { action }
                };
                var childEvaluation = ReplayKernelPath(job.RootState, job.Player, child.Path);
                job.Nodes++;
                if (childEvaluation == null) continue;
                ApplyEvaluation(child, childEvaluation.Value);
                job.NextFrontier.Add(child);
                if (child.Win) ConsiderCombatKernelResult(job, child);
            }
        }

        if (job.Nodes >= job.MaxNodes)
            CompleteCombatKernel(job);
    }

    private static void AdvanceCombatBeam(ExactJob job)
    {
        if (job.NextFrontier.Count == 0 || job.Depth >= job.MaxTurns)
        {
            CompleteCombatKernel(job);
            return;
        }

        job.Phase = "prune";
        job.Frontier = job.NextFrontier
            .OrderByDescending(c => c.Score)
            .ThenBy(c => c.Path.Count)
            .Take(job.BeamWidth)
            .ToList();
        job.NextFrontier.Clear();
        job.FrontierIndex = 0;
        job.Depth++;
        job.Phase = "beam";
    }

    private static void CompleteCombatKernel(ExactJob job)
    {
        if (job.Best == null)
        {
            // Let the Python executor use its live-state fallback if no valid
            // simulated action survived the current game's native rules.
            job.Best = new CombatKernelCandidate
            {
                Path = new List<CombatKernelAction>
                {
                    new CombatKernelAction("__end_turn", null, EndTurn: true)
                },
                Hp = 0,
                EnemyHp = 0,
                Turns = 0,
                Win = false
            };
        }
        job.Phase = "complete";
        job.Completed = true;
    }

    private readonly record struct KernelEvaluation(
        CombatPredictionSimulator Simulator,
        bool Win,
        int Hp,
        int EnemyHp,
        int Turns);

    private static KernelEvaluation? ReplayKernelPath(
        ICombatState root, Player player, List<CombatKernelAction> path)
    {
        try
        {
            var simulator = new CombatPredictionSimulator(root);
            var turns = 0;
            var usedPotions = new HashSet<int>();
            foreach (var action in path)
            {
                var playerState = simulator.State.GetPlayerCombatState(player);
                if (action.EndTurn)
                {
                    simulator.SimulateEndPlayerTurn();
                    turns++;
                }
                else if (action.IsPotion)
                {
                    if (!usedPotions.Add(action.PotionSlot)) return null;
                    var potion = player.GetPotionAtSlotIndex(action.PotionSlot);
                    if (potion == null || potion.Usage == PotionUsage.Automatic)
                        return null;
                    if (!potion.PassesCustomUsabilityCheck) return null;
                    var target = ResolveKernelTarget(root, player, potion.TargetType, action.Target);
                    if (!simulator.ManualUse(potion, target, out _)) return null;
                }
                else
                {
                    var card = playerState.Hand.Cards.FirstOrDefault(c =>
                        NormalizeKernelText(SafeGetText(() => c.Preview.Title)) == action.Card);
                    if (card == null || !simulator.CanPlay(card)) return null;
                    var target = ResolveKernelTarget(root, player, card.Preview.TargetType, action.Target);
                    if (card.Preview.TargetType == TargetType.AnyEnemy && target == null)
                        return null;
                    simulator.ManualPlay(card, target, out _);
                }

                if (simulator.CheckWinCondition()) break;
                if (simulator.State.GetCreature(player.Creature).CurrentHp <= 0) break;
            }

            var hp = simulator.State.GetCreature(player.Creature).CurrentHp;
            var enemyHp = root.Enemies.Sum(e =>
                Math.Max(0, simulator.State.GetCreature(e).CurrentHp));
            return new KernelEvaluation(
                simulator,
                simulator.CheckWinCondition(),
                hp,
                enemyHp,
                turns);
        }
        catch
        {
            // Native choice prompts not representable by the MCP route are left
            // to the live executor's fallback instead of killing the whole search.
            return null;
        }
    }

    private static List<CombatKernelAction> GenerateKernelActions(
        CombatPredictionSimulator simulator, Player player, List<CombatKernelAction> path)
    {
        var actions = new List<CombatKernelAction>();
        var playerState = simulator.State.GetPlayerCombatState(player);
        foreach (var card in playerState.Hand.Cards.ToList())
        {
            if (!simulator.CanPlay(card)) continue;
            var title = NormalizeKernelText(SafeGetText(() => card.Preview.Title));
            if (card.Preview.TargetType == TargetType.AnyEnemy)
            {
                foreach (var enemy in simulator.State.HittableEnemies)
                    actions.Add(new CombatKernelAction(title, enemy.CombatId.ToString()));
            }
            else
            {
                actions.Add(new CombatKernelAction(title, null));
            }
        }

        var usedPotions = path.Where(a => a.IsPotion)
            .Select(a => a.PotionSlot)
            .ToHashSet();
        for (var slot = 0; slot < player.PotionSlots.Count; slot++)
        {
            if (usedPotions.Contains(slot)) continue;
            var potion = player.GetPotionAtSlotIndex(slot);
            if (potion == null || potion.IsQueued ||
                potion.Usage == PotionUsage.Automatic || !potion.PassesCustomUsabilityCheck)
                continue;
            var potionId = SafeGetText(() => potion.Id.Entry);
            if (potion.TargetType == TargetType.AnyEnemy)
            {
                foreach (var enemy in simulator.State.HittableEnemies)
                {
                    actions.Add(new CombatKernelAction(
                        "__potion__", enemy.CombatId.ToString(), slot, potionId));
                }
            }
            else
            {
                actions.Add(new CombatKernelAction(
                    "__potion__", null, slot, potionId));
            }
        }

        actions.Add(new CombatKernelAction("__end_turn", null, EndTurn: true));
        return actions;
    }

    private static Creature? ResolveKernelTarget(
        ICombatState root, Player player, TargetType targetType, string? targetId)
    {
        if (targetType == TargetType.AnyEnemy)
        {
            if (string.IsNullOrEmpty(targetId)) return null;
            return root.Enemies.FirstOrDefault(e =>
                e.CombatId.ToString() == targetId);
        }
        return targetType switch
        {
            TargetType.Self or TargetType.AnyAlly or TargetType.AnyPlayer => player.Creature,
            _ => null
        };
    }

    private static void ApplyEvaluation(
        CombatKernelCandidate candidate, KernelEvaluation evaluation)
    {
        candidate.Win = evaluation.Win;
        candidate.Hp = evaluation.Hp;
        candidate.EnemyHp = evaluation.EnemyHp;
        candidate.Turns = evaluation.Turns;
        candidate.Score = (evaluation.Win ? 1_000_000_000_000L : 0L)
            + (long)evaluation.Hp * 1_000_000L
            - (long)evaluation.EnemyHp * 1_000L
            - (long)evaluation.Turns * 100L
            - candidate.Path.Count;
    }

    private static void ConsiderCombatKernelResult(
        ExactJob job, CombatKernelCandidate candidate)
    {
        if (job.Best == null || candidate.Score > job.Best.Score)
            job.Best = new CombatKernelCandidate
            {
                Path = new List<CombatKernelAction>(candidate.Path),
                Win = candidate.Win,
                Hp = candidate.Hp,
                EnemyHp = candidate.EnemyHp,
                Turns = candidate.Turns,
                Score = candidate.Score
            };
    }

    private static Dictionary<string, object?> ToRouteAction(CombatKernelAction action)
    {
        if (action.EndTurn)
        {
            return new Dictionary<string, object?>
            {
                ["type"] = "end_turn",
                ["card"] = "__end_turn",
                ["target"] = null
            };
        }
        if (action.IsPotion)
        {
            return new Dictionary<string, object?>
            {
                ["type"] = "use_potion",
                ["slot"] = action.PotionSlot,
                ["potion_id"] = action.PotionId,
                ["target"] = action.Target
            };
        }
        return new Dictionary<string, object?>
        {
            ["type"] = "play_card",
            ["card"] = action.Card,
            ["target"] = action.Target
        };
    }

    private static string NormalizeKernelText(string? text) =>
        (text ?? string.Empty).Replace("+", "").Trim();
}
