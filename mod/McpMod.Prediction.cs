using System;
using System.Collections.Generic;
using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Entities.Creatures;
using RandomForeseer.Common;
using RandomForeseer.InCombat.Simulation;

namespace STS2_MCP;

public static partial class McpMod
{
    private static string? _intentPredictionCacheKey;
    private static List<List<Dictionary<string, object?>>>? _intentPredictionCache;
    private static string? _drawPredictionCacheKey;
    private static List<Dictionary<string, object?>>? _drawPredictionCache;
    /// <summary>
    /// Uses RandomForeseer's prediction simulator (which clones the run's RNG state
    /// without advancing it) to expose deterministic predictions over the HTTP API:
    ///   - predicted_draw:      next N cards drawn in true order (with reshuffles simulated)
    ///   - predicted_draw_more: cards after that, as additional context
    /// </summary>
    private static void AddPredictionState(ICombatState combatState, Dictionary<string, object?> battle)
    {
        try
        {
            var player = GetLocalPlayer(combatState);
            if (player == null) return;

            var drawKey = combatState.RoundNumber + "|" +
                string.Join(",", player.PlayerCombatState?.Hand.Cards.Select(c => c.Id.Entry) ?? Enumerable.Empty<string>());
            if (drawKey == _drawPredictionCacheKey && _drawPredictionCache != null)
            {
                battle["predicted_draw"] = _drawPredictionCache;
                return;
            }

            if (combatState is not CombatState cs) return;
            var simulator = new CombatPredictionSimulator(cs);
            var predicted = simulator.Draw(player, 10);
            if (predicted.Count == 0) return;

            var drawList = new List<Dictionary<string, object?>>();
            foreach (var pc in predicted)
            {
                drawList.Add(BuildPredictedCardInfo(pc.Preview));
            }
            _drawPredictionCacheKey = drawKey;
            _drawPredictionCache = drawList;
            battle["predicted_draw"] = drawList;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Prediction failed: {ex}");
            battle["prediction_error"] = ex.GetType().Name + ": " + ex.Message;
        }
    }

    /// <summary>Predict the next enemy intents by advancing RandomForeseer's cloned combat.</summary>
    private static void AddPredictedIntentState(ICombatState combatState, Dictionary<string, object?> battle)
    {
        try
        {
            var key = combatState.RoundNumber + "|" + string.Join(",", combatState.Enemies.Select(e => e.CurrentHp + ":" + e.Monster?.NextMove?.Id));
            if (key == _intentPredictionCacheKey && _intentPredictionCache != null)
            {
                battle["predicted_intents"] = _intentPredictionCache;
                return;
            }
            if (combatState is not CombatState cs) return;
            var simulator = new CombatPredictionSimulator(cs);
            var turns = new List<List<Dictionary<string, object?>>>();
            // The result is cached by combat round/enemy state, so expose the
            // complete short combat horizon instead of silently repeating only
            // the next intent. The planner consumes these rows without making
            // another prediction call.
            for (int turn = 0; turn < 8; turn++)
            {
                var row = new List<Dictionary<string, object?>>();
                foreach (var enemy in simulator.State.Enemies)
                {
                    var item = new Dictionary<string, object?> { ["enemy_index"] = row.Count };
                    var intents = new List<Dictionary<string, object?>>();
                    var move = enemy.Monster?.NextMove;
                    if (move != null)
                        foreach (var intent in move.Intents)
                            intents.Add(BuildIntentData(intent, enemy));
                    item["intents"] = intents;
                    row.Add(item);
                }
                turns.Add(row);
                if (simulator.CheckWinCondition()) break;
                simulator.SimulateEndPlayerTurn();
            }
            if (turns.Count > 0)
            {
                _intentPredictionCacheKey = key;
                _intentPredictionCache = turns;
                battle["predicted_intents"] = turns;
            }
        }
        catch (Exception ex)
        {
            battle["intent_prediction_error"] = ex.GetType().Name + ": " + ex.Message;
        }
    }

    // 生成牌预测缓存（同一回合+相同手牌只算一次，状态轮询每秒一次不能白烧性能）
    private static string? _genCacheKey;
    private static object? _genCacheValue;

    /// <summary>
    /// Predicts, for every hand card that generates cards when played (blade dance shivs,
    /// potion/card generators, etc.), exactly which cards it would generate — simulated
    /// via RandomForeseer's combat simulator without advancing real RNG.
    /// Exposed as battle["predicted_generated"]: { "卡名": [ {card info}, ... ], ... }
    /// </summary>
    private static void AddGeneratedCardPrediction(ICombatState combatState, Dictionary<string, object?> battle)
    {
        try
        {
            var player = GetLocalPlayer(combatState);
            if (player == null) return;

            var handModels = player.PlayerCombatState?.Hand.Cards.ToList();
            if (handModels == null || handModels.Count == 0) return;

            var key = combatState.RoundNumber + "|" + string.Join(",", handModels.Select(c =>
            {
                try { return c.Id.Entry; } catch { return "?"; }
            }));
            if (key == _genCacheKey)
            {
                if (_genCacheValue != null) battle["predicted_generated"] = _genCacheValue;
                return;
            }

            if (combatState is not CombatState cs) return;
            var sim = new CombatPredictionSimulator(cs);
            var handCards = sim.State.GetPlayerCombatState(player).Hand.Cards.ToList();
            var generated = new Dictionary<string, List<Dictionary<string, object?>>>();
            foreach (var card in handCards)
            {
                string title;
                try { title = SafeGetText(() => card.Preview.Title); } catch { continue; }
                if (generated.ContainsKey(title)) continue;
                try
                {
                    var sim2 = new CombatPredictionSimulator(cs);
                    var ps2 = sim2.State.GetPlayerCombatState(player);
                    var card2 = ps2.Hand.Cards.FirstOrDefault(c => c.Preview.Id == card.Preview.Id) ?? card;
                    var before = ps2.Hand.Cards.ToHashSet();
                    sim2.ManualPlay(card2, null, out _);
                    var added = ps2.Hand.Cards
                        .Where(c => !before.Contains(c))
                        .Select(c => c.Preview)
                        .Where(c => c != null)
                        .ToList();
                    if (added.Count == 0) continue;
                    generated[title] = added.Select(BuildPredictedCardInfo).ToList();
                }
                catch { /* 单卡模拟失败跳过 */ }
            }

            _genCacheKey = key;
            _genCacheValue = generated.Count > 0 ? generated : null;
            if (generated.Count > 0)
                battle["predicted_generated"] = generated;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Generated prediction failed: {ex}");
        }
    }

    private static string? _fxCacheKey;
    private static object? _fxCacheValue;

    // 全局懒缓存：每张卡（按ID）只真实模拟一次，之后所有战斗直接查表。
    // 效果已剥离力量/易伤（strength_before/vuln_before），为基础值，不依赖战斗上下文。
    private static readonly Dictionary<string, Dictionary<string, object?>> _cardFxCache = new();

    /// <summary>
    /// 用RandomForeseer模拟器【真实执行每张手牌】，输出打出的净效果字段：
    /// card_effects: { "卡名": {damage, aoe, block, energy, draw, self_hp, cost} }
    /// 让战斗规划器精确理解每一张牌的实际效果（无需正则猜）。
    /// 全游戏每张卡只模拟一次（全局缓存），命中即查表，避免主线程阻塞。
    /// </summary>
    private static void AddCardEffectsState(ICombatState combatState, Dictionary<string, object?> battle)
    {
        try
        {
            var player = GetLocalPlayer(combatState);
            if (player == null) return;
            var handCards = player.PlayerCombatState?.Hand.Cards.ToList();
            if (handCards == null || handCards.Count == 0) return;

            var results = new Dictionary<string, Dictionary<string, object?>>();
            bool hasEnemy = false;
            Creature firstEnemy = null!;
            try
            {
                if (combatState.Enemies != null && combatState.Enemies.Count > 0)
                {
                    firstEnemy = combatState.Enemies[0];
                    hasEnemy = true;
                }
            }
            catch { }

            foreach (var card in handCards)
            {
                string title;
                try { title = SafeGetText(() => card.Title); } catch { continue; }
                string cardId;
                try { cardId = card.Id.Entry; } catch { continue; }
                if (results.ContainsKey(title)) continue;

                // 缓存命中：直接查表
                if (_cardFxCache.TryGetValue(cardId, out var cachedFx))
                {
                    results[title] = cachedFx;
                    continue;
                }

                // 未命中：真实模拟一次并永久缓存
                try
                {
                    if (combatState is not CombatState cs) return;
            var sim = new CombatPredictionSimulator(cs);
                    var ps = sim.State.GetPlayerCombatState(player);
                    var card2 = ps.Hand.Cards.FirstOrDefault(c => c.Preview.Id.Entry == cardId) ?? ps.Hand.Cards.FirstOrDefault();
                    if (card2 == null) continue;
                    // 模拟前快照
                    int hpB = 0, blkB = 0;
                    int strB = 0;
                    bool vulnB = false;
                    try
                    {
                        var pc = sim.State.GetCreature(player.Creature);
                        hpB = pc.CurrentHp;
                        blkB = pc.Block;
                    }
                    catch { }
                    // 玩家当前力量（用于剥离基础伤害）
                    try
                    {
                        foreach (var pw in player.Creature.Powers)
                        {
                            var pid = pw.Id.ToString();
                            if (pid != null && pid.Contains("Strength", StringComparison.OrdinalIgnoreCase))
                            {
                                try { strB += pw.Amount; } catch { }
                            }
                        }
                    }
                    catch { }
                    // 目标敌人当前易伤（剥离基础伤害）
                    if (hasEnemy)
                    {
                        try
                        {
                            foreach (var pw in firstEnemy.Powers)
                            {
                                var pid = pw.Id.ToString();
                                if (pid != null && pid.Contains("Vulnerable", StringComparison.OrdinalIgnoreCase))
                                {
                                    vulnB = true;
                                    break;
                                }
                            }
                        }
                        catch { }
                    }
                    int enB = ps.Energy;
                    int handB = ps.Hand.Cards.Count;
                    int enemyHpB = 0, enemyBlkB = 0;
                    if (hasEnemy)
                    {
                        try
                        {
                            var ec = sim.State.GetCreature(firstEnemy);
                            enemyHpB = ec.CurrentHp;
                            enemyBlkB = ec.Block;
                        }
                        catch { }
                    }
                    sim.ManualPlay(card2, hasEnemy ? firstEnemy : null, out _);
                    var psAfter = sim.State.GetPlayerCombatState(player);
                    int hpA = 0, blkA = 0;
                    try
                    {
                        var pc2 = sim.State.GetCreature(player.Creature);
                        hpA = pc2.CurrentHp;
                        blkA = pc2.Block;
                    }
                    catch { }
                    int enemyHpA = 0, enemyBlkA = 0;
                    if (hasEnemy)
                    {
                        try
                        {
                            var ec2 = sim.State.GetCreature(firstEnemy);
                            enemyHpA = ec2.CurrentHp;
                            enemyBlkA = ec2.Block;
                        }
                        catch { }
                    }
                    // 净效果
                    int dmg = Math.Max(0, (enemyHpB - enemyHpA) + (enemyBlkB - enemyBlkA));
                    var fx = new Dictionary<string, object?>
                    {
                        ["damage"] = dmg,
                        ["block"] = Math.Max(0, blkA - blkB),
                        ["energy"] = psAfter.Energy - enB,
                        ["draw"] = psAfter.Hand.Cards.Count - handB,
                        ["self_hp"] = hpB - hpA,
                        ["cost"] = GetCostDisplay(card),
                        ["strength_before"] = strB,
                        ["vuln_before"] = vulnB,
                    };
                    _cardFxCache[cardId] = fx;
                    results[title] = fx;
                }
                catch { /* 单卡模拟失败跳过 */ }
            }
            _fxCacheKey = "";
            _fxCacheValue = null;
            if (results.Count > 0)
                battle["card_effects"] = results;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Card effects failed: {ex}");
        }
    }

    private static Player? GetLocalPlayer(ICombatState combatState)
    {
        try
        {
            var players = combatState.Players;
            if (players == null || players.Count == 0) return null;

            // Singleplayer: the only player. For multiplayer, the sim runs per-player;
            // returning the first is a reasonable default for now.
            return players[0];
        }
        catch { return null; }
    }

    private static Dictionary<string, object?> BuildPredictedCardInfo(CardModel card)
    {
        return new Dictionary<string, object?>
        {
            ["id"] = card.Id.Entry,
            ["name"] = SafeGetText(() => card.Title),
            ["cost"] = GetCostDisplay(card),
            ["description"] = SafeGetCardDescription(card)
        };
    }

    private static Dictionary<string, object?> BuildIntentData(
        MegaCrit.Sts2.Core.MonsterMoves.Intents.AbstractIntent intent,
        Creature creature)
    {
        var data = new Dictionary<string, object?>
        {
            ["type"] = intent.IntentType.ToString()
        };
        try
        {
            var targets = creature.CombatState?.PlayerCreatures;
            if (targets != null)
            {
                string label = intent.GetIntentLabel(targets, creature).GetFormattedText();
                data["label"] = StripRichTextTags(label);

                var hoverTip = intent.GetHoverTip(targets, creature);
                if (hoverTip.Title != null)
                    data["title"] = StripRichTextTags(hoverTip.Title);
                if (hoverTip.Description != null)
                    data["description"] = StripRichTextTags(hoverTip.Description);
            }
        }
        catch { }
        return data;
    }
}




