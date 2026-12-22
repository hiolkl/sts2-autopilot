using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text;
using System.Threading.Tasks;
using MegaCrit.Sts2.Core.ControllerInput;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Rewards;
using MegaCrit.Sts2.Core.Nodes.Screens;
using MegaCrit.Sts2.Core.Nodes.Screens.Capstones;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.CustomRun;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes.Relics;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Nodes.Screens.TreasureRoomRelic;
using MegaCrit.Sts2.Core.Entities.Merchant;
using MegaCrit.Sts2.Core.Models.Events;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.Events.Custom;
using MegaCrit.Sts2.Core.Nodes.Events.Custom.CrystalSphere;
using MegaCrit.Sts2.Core.Nodes.Screens.Shops;
using MegaCrit.Sts2.Core.Nodes.Potions;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Map;
using MegaCrit.Sts2.Core.Rooms;
using MegaCrit.Sts2.Core.Nodes.RestSite;
using MegaCrit.Sts2.Core.Nodes.Combat;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Rewards;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Commands;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Entities.Potions;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Models.Potions;
using MegaCrit.Sts2.Core.GameActions;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.Nodes.Screens.CharacterSelect;
using MegaCrit.Sts2.Core.Nodes.Screens.MainMenu;
using MegaCrit.Sts2.Core.Nodes.Screens.GameOverScreen;
using MegaCrit.Sts2.Core.Nodes.Screens.Timeline;
using MegaCrit.Sts2.Core.Nodes.Screens.ProfileScreen;
using Godot;

namespace STS2_MCP;

public static partial class McpMod
{
    private static Dictionary<string, object?> ExecuteAction(string action, Dictionary<string, JsonElement> data)
    {
        if (!RunManager.Instance.IsInProgress)
            return Error("No run in progress");

        var runState = RunManager.Instance.DebugOnlyGetState()!;
        var player = LocalContext.GetMe(runState);
        if (player == null)
            return Error("Could not find local player");

        var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
        if (tree?.Root != null && IsAnyFtueVisible(tree.Root))
            return Error("Blocking popup active. Use menu_select with one of the advertised popup options before gameplay actions.");

        return action switch
        {
            "play_card" => ExecutePlayCard(player, data),
            "use_potion" => ExecuteUsePotion(player, data),
            "use_polluted_potion_on_merchant" => ExecuteUsePollutedPotionOnMerchant(player, data),
            "discard_potion" => ExecuteDiscardPotion(player, data),
            "end_turn" => ExecuteEndTurn(player),
            "choose_map_node" => ExecuteChooseMapNode(data),
            "choose_event_option" => ExecuteChooseEventOption(player, data),
            "advance_dialogue" => ExecuteAdvanceDialogue(),
            "choose_rest_option" => ExecuteChooseRestOption(data),
            "shop_purchase" => ExecuteShopPurchase(player, data),
            "open_shop" => ExecuteOpenShop(player),
            "claim_reward" => ExecuteClaimReward(data),
            "select_card_reward" => ExecuteSelectCardReward(data),
            "skip_card_reward" => ExecuteSkipCardReward(),
            "card_reward_relic_action" => ExecuteCardRewardRelicAction(data),
            "proceed" => ExecuteProceed(),
            "select_card" => ExecuteSelectCard(data),
            "confirm_selection" => ExecuteConfirmSelection(),
            "cancel_selection" => ExecuteCancelSelection(),
            "select_bundle" => ExecuteSelectBundle(data),
            "confirm_bundle_selection" => ExecuteConfirmBundleSelection(),
            "cancel_bundle_selection" => ExecuteCancelBundleSelection(),
            "combat_select_card" => ExecuteCombatSelectCard(data),
            "combat_confirm_selection" => ExecuteCombatConfirmSelection(),
            "select_relic" => ExecuteSelectRelic(data),
            "skip_relic_selection" => ExecuteSkipRelicSelection(),
            "claim_treasure_relic" => ExecuteClaimTreasureRelic(data),
            "crystal_sphere_set_tool" => ExecuteCrystalSphereSetTool(data),
            "crystal_sphere_click_cell" => ExecuteCrystalSphereClickCell(data),
            "crystal_sphere_proceed" => ExecuteCrystalSphereProceed(),
            "map_share" => ExecuteMapShare(),
            "native_combat_solver_enable" => EnableNativeCombatSolver(),
            "native_combat_solver_set_potion_overflow" => SetNativeCombatPotionOverflow(data),
            "native_combat_solver_disable" => DisableNativeCombatSolver(),
            "native_combat_solver_recalculate" => RequestNativeCombatRecalculate(),
            "native_combat_solver_set_require_potion" => SetNativeCombatRequirePotion(data),
            "exact_combat_solve" => EnableNativeCombatSolver(),
            "exact_combat_poll" => Error("legacy exact combat solver removed; use native_combat_solver_enable"),
            "expand" => ExecuteExpand(data),
            "vakuu_play" => ExecuteVakuuPlay(),
            "debug_share" => ExecuteDebugShare(),
            "debug_map_screen" => ExecuteDebugMapScreen(),
            "map_share_method" => ExecuteMapShareMethod(),
            "map_render" => ExecuteMapRender(),
            "native_combat_solver_status" => GetNativeCombatSolverStatus(),
            _ => Error($"Unknown action: {action}")
        };
    }

    private static Dictionary<string, object?> EnableNativeCombatSolver()
    {
        try
        {
            var enabled = CombatSolverWorkshopBridge.TryEnableFullAuto(out var bridgeError);
            return enabled
                ? new Dictionary<string, object?>
                {
                    ["status"] = "enabled",
                    ["solver"] = "CombatSolver",
                    ["kernel"] = "CombatBeamSolver",
                    ["full_auto"] = true
                }
                : Error($"Workshop CombatSolver takeover unavailable: {bridgeError}");
        }
        catch (Exception ex)
        {
            return Error($"CombatSolver takeover failed: {ex.Message}");
        }
    }

    private static Dictionary<string, object?> SetNativeCombatPotionOverflow(
        Dictionary<string, JsonElement> data)
    {
        try
        {
            if (!data.TryGetValue("slot", out var slotValue)
                || slotValue.ValueKind != JsonValueKind.Number
                || !slotValue.TryGetInt32(out var slot)
                || slot < 0)
            {
                return Error("Potion overflow requires a non-negative slot");
            }
            if (!data.TryGetValue("potion_id", out var potionValue)
                || potionValue.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(potionValue.GetString()))
            {
                return Error("Potion overflow requires potion_id");
            }

            var directive = data.TryGetValue("directive", out var directiveValue)
                && directiveValue.ValueKind == JsonValueKind.String
                ? directiveValue.GetString() ?? "Force"
                : "Force";
            if (!string.Equals(directive, "Force", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(directive, "Smart", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(directive, "Disabled", StringComparison.OrdinalIgnoreCase))
            {
                return Error($"Unsupported potion directive: {directive}");
            }

            var potionId = potionValue.GetString()!;
            var updated = CombatSolverWorkshopBridge.TrySetPotionDirective(
                slot,
                potionId,
                directive,
                out var previousDirective,
                out var bridgeError);
            return updated
                ? new Dictionary<string, object?>
                {
                    ["status"] = "potion_directive_updated",
                    ["slot"] = slot,
                    ["potion_id"] = potionId,
                    ["directive"] = directive,
                    ["previous_directive"] = previousDirective,
                }
                : Error($"CombatSolver potion directive update failed: {bridgeError}");
        }
        catch (Exception ex)
        {
            return Error($"CombatSolver potion overflow update failed: {ex.Message}");
        }
    }

    private static Dictionary<string, object?> GetNativeCombatSolverStatus()
    {
        try
        {
            var status = CombatSolverWorkshopBridge.GetSolverStatus(out var bridgeError);
            if (status.Count == 0)
                return Error($"Workshop CombatSolver status unavailable: {bridgeError}");
            return status;
        }
        catch (Exception ex)
        {
            return Error($"CombatSolver status query failed: {ex.Message}");
        }
    }

    private static Dictionary<string, object?> DisableNativeCombatSolver()
    {
        try
        {
            return Error("Full Auto shutdown is owned by Workshop CombatSolver; MCP will not control solver lifecycle");
        }
        catch (Exception ex) { return Error($"CombatSolver disable failed: {ex.Message}"); }
    }

    private static Dictionary<string, object?> RequestNativeCombatRecalculate()
    {
        try
        {
            return CombatSolverWorkshopBridge.TryRequestManualRecalculate(out var bridgeError)
                ? new Dictionary<string, object?>
                {
                    ["status"] = "search_restarted",
                    ["solver"] = "CombatSolver",
                    ["reason"] = "manual_recalculate",
                }
                : Error($"Workshop CombatSolver recalculation unavailable: {bridgeError}");
        }
        catch (Exception ex) { return Error($"CombatSolver recalculate failed: {ex.Message}"); }
    }

    private static Dictionary<string, object?> SetNativeCombatRequirePotion(
        Dictionary<string, JsonElement> data)
    {
        try
        {
            var required = data.TryGetValue("required", out var value)
                && value.ValueKind == JsonValueKind.True;
            return CombatSolverWorkshopBridge.TrySetRequirePotion(required, out var bridgeError)
                ? new Dictionary<string, object?>
                {
                    ["status"] = "potion_policy_updated",
                    ["require_at_least_one"] = required,
                }
                : Error($"Workshop CombatSolver potion policy unavailable: {bridgeError}");
        }
        catch (Exception ex) { return Error($"CombatSolver potion policy update failed: {ex.Message}"); }
    }

    private static Dictionary<string, object?> ExecutePlayCard(Player player, Dictionary<string, JsonElement> data)
    {
        if (!CombatManager.Instance.IsInProgress)
            return Error("Not in combat");
        if (!IsPlayPhase(player))
            return Error("Not in play phase - cannot act during enemy turn");
        if (CombatManager.Instance.PlayerActionsDisabled)
            return Error("Player actions are currently disabled");
        if (!player.Creature.IsAlive)
            return Error("Player creature is dead - cannot play cards");

        var combatState = player.Creature.CombatState;
        if (combatState == null)
            return Error("No combat state");

        // Get card by index in hand
        if (!data.TryGetValue("card_index", out var indexElem))
            return Error("Missing 'card_index'");

        int cardIndex = indexElem.GetInt32();
        var hand = player.PlayerCombatState?.Hand;
        if (hand == null)
            return Error("No hand available");

        if (cardIndex < 0 || cardIndex >= hand.Cards.Count)
            return Error($"card_index {cardIndex} out of range (hand has {hand.Cards.Count} cards)");

        var card = hand.Cards[cardIndex];

        if (!card.CanPlay(out var reason, out _))
            return Error($"Card '{card.Title}' cannot be played: {reason}");

        // Resolve target
        Creature? target = null;
        if (card.TargetType == TargetType.AnyEnemy)
        {
            if (!data.TryGetValue("target", out var targetElem))
                return Error("Card requires a target. Provide 'target' with an entity_id.");

            string targetId = targetElem.GetString() ?? "";
            target = ResolveTarget(combatState, targetId);
            if (target == null)
                return Error($"Target '{targetId}' not found among alive enemies");
        }

        // Play the card via the action queue (same path as the game UI)
        RunManager.Instance.ActionQueueSynchronizer.RequestEnqueue(new PlayCardAction(card, target));

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Playing '{card.Title}'" + (target != null ? $" targeting {SafeGetText(() => target.Monster?.Title) ?? "target"}" : "")
        };
    }

    private static Dictionary<string, object?> ExecuteEndTurn(Player player)
    {
        if (!CombatManager.Instance.IsInProgress)
            return Error("Not in combat");
        if (!IsPlayPhase(player))
            return Error("Not in play phase - cannot act during enemy turn");
        if (CombatManager.Instance.PlayerActionsDisabled)
            return Error("Player actions are currently disabled (turn may already be ending)");

        // Match the game's own CanTurnBeEnded guard (NEndTurnButton.cs:114-123)
        var hand = NCombatRoom.Instance?.Ui?.Hand;
        if (hand != null && (hand.InCardPlay || hand.CurrentMode != NPlayerHand.Mode.Play))
            return Error("Cannot end turn while a card is being played or hand is in selection mode");

        PlayerCmd.EndTurn(player, canBackOut: false);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Ending turn"
        };
    }

    private static Dictionary<string, object?> ExecuteUsePotion(Player player, Dictionary<string, JsonElement> data)
    {
        if (!data.TryGetValue("slot", out var slotElem))
            return Error("Missing 'slot' (potion slot index)");

        int slot = slotElem.GetInt32();
        if (slot < 0 || slot >= player.PotionSlots.Count)
            return Error($"Potion slot {slot} out of range (player has {player.PotionSlots.Count} slots)");

        var potion = player.GetPotionAtSlotIndex(slot);
        if (potion == null)
            return Error($"No potion in slot {slot}");
        if (potion.IsQueued)
            return Error($"Potion '{SafeGetText(() => potion.Title)}' is already queued for use");
        if (potion.Owner.Creature.IsDead)
            return Error("Cannot use potion - player creature is dead");
        if (!potion.PassesCustomUsabilityCheck)
            return Error($"Potion '{SafeGetText(() => potion.Title)}' cannot be used right now");

        bool inCombat = CombatManager.Instance.IsInProgress;
        if (potion.Usage == PotionUsage.CombatOnly)
        {
            if (!inCombat)
                return Error($"Potion '{SafeGetText(() => potion.Title)}' can only be used in combat");
            if (!IsPlayPhase(player))
                return Error("Cannot use potions outside of play phase");
        }
        else if (potion.Usage == PotionUsage.Automatic)
            return Error($"Potion '{SafeGetText(() => potion.Title)}' is automatic and cannot be manually used");

        if (inCombat && CombatManager.Instance.PlayerActionsDisabled)
            return Error("Player actions are currently disabled");

        // Resolve target
        Creature? target = null;
        var combatState = player.Creature.CombatState;

        switch (potion.TargetType)
        {
            case TargetType.AnyEnemy:
                if (!data.TryGetValue("target", out var targetElem))
                    return Error("Potion requires a target enemy. Provide 'target' with an entity_id.");
                string targetId = targetElem.GetString() ?? "";
                if (combatState == null)
                    return Error("No combat state for target resolution");
                target = ResolveTarget(combatState, targetId);
                if (target == null)
                    return Error($"Target '{targetId}' not found among alive enemies");
                break;
            case TargetType.Self:
            case TargetType.AnyAlly:
            case TargetType.AnyPlayer:
                target = player.Creature;
                break;
            default:
                target = null;
                break;
        }

        potion.EnqueueManualUse(target);

        string targetMsg = potion.TargetType switch
        {
            TargetType.AnyEnemy => $" targeting {SafeGetText(() => target?.Monster?.Title) ?? "enemy"}",
            TargetType.Self or TargetType.AnyPlayer or TargetType.AnyAlly => " on self",
            _ => ""
        };

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Using potion '{SafeGetText(() => potion.Title)}' from slot {slot}{targetMsg}"
        };
    }

    /// <summary>
    /// Semantic out-of-combat action for FoulPotion.  It reuses the game's
    /// NPotionHolder targeting flow and resolves the merchant through the
    /// canonical FoulPotion target helper; no screen coordinates or index
    /// guesses are used.
    /// </summary>
    private static Dictionary<string, object?> ExecuteUsePollutedPotionOnMerchant(Player player, Dictionary<string, JsonElement> data)
    {
        if (CombatManager.Instance.IsInProgress || _pollutedPotionTargeting)
            return Error("Merchant potion use requires an idle out-of-combat state");
        if (!data.TryGetValue("slot", out var slotElem))
            return Error("Missing 'slot' (polluted potion slot index)");
        int slot = slotElem.GetInt32();
        if (slot < 0 || slot >= player.PotionSlots.Count)
            return Error($"Potion slot {slot} out of range (player has {player.PotionSlots.Count} slots)");
        var potion = player.GetPotionAtSlotIndex(slot);
        if (potion is not FoulPotion foulPotion)
            return Error("Selected potion is not the canonical FoulPotion");
        if (potion.IsQueued || player.Creature.IsDead) return Error("Potion is queued or its owner is dead");
        var room = player.RunState.CurrentRoom;
        var root = room is MerchantRoom ? (Node?)NMerchantRoom.Instance : NEventRoom.Instance;
        var inventory = root == null ? null : FindFirst<NMerchantInventory>(root);
        if (inventory == null) return Error("Merchant inventory unavailable");
        // 与状态层同一条判定：LocalMutableEvent 残留上一个事件时回退到 CanonicalEvent。
        var eventModel = (room as EventRoom)?.LocalMutableEvent as FakeMerchant
            ?? (room as EventRoom)?.CanonicalEvent as FakeMerchant;
        if (room is not MerchantRoom && !(eventModel != null && !eventModel.StartedFight))
            return Error("No available merchant in this room");
        var backButton = FindFirst<NBackButton>(inventory);
        if (inventory.IsOpen && backButton?.IsEnabled != true)
            return Error("Merchant inventory cannot close during its current transition");
        var container = NRun.Instance?.GlobalUi?.TopBar?.PotionContainer;
        if (container == null)
            return Error("Potion UI container unavailable");
        var holder = FindAll<NPotionHolder>(container).FirstOrDefault(x => x.Potion?.Model == foulPotion);
        if (holder == null || !holder.HasPotion)
            return Error("FoulPotion UI holder unavailable");
        if (NTargetManager.Instance.IsInSelection) return Error("Another target selection is already active");

        _pollutedPotionTargeting = true;
        _ = RunPollutedPotionTargeting(player, slot, foulPotion, holder, inventory, backButton);
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Merchant potion request accepted; close inventory, target merchant, then wait for potion consumption",
            ["target_type"] = room is MerchantRoom ? "MERCHANT" : "FAKE_MERCHANT",
            ["queued"] = true,
            ["semantic_action"] = "USE_POLLUTED_POTION_ON_MERCHANT"
        };
    }

    private static bool _pollutedPotionTargeting;

    private static async Task RunPollutedPotionTargeting(Player player, int slot, FoulPotion potion,
        NPotionHolder holder, NMerchantInventory inventory, NBackButton? backButton)
    {
        var room = player.RunState.CurrentRoom;
        bool ownsTargeting = false;
        var targetManager = NTargetManager.Instance;
        try
        {
            await MerchantPotionSequence.RunAsync(
                () => ReferenceEquals(player.RunState.CurrentRoom, room) && !CombatManager.Instance.IsInProgress
                    && !player.Creature.IsDead && player.GetPotionAtSlotIndex(slot) == potion
                    && GodotObject.IsInstanceValid(holder) && GodotObject.IsInstanceValid(inventory),
                () => inventory.IsOpen,
                () => backButton!.ForceClick(),
                () => Task.Delay(850),
                () =>
                {
                    // IsPotionUsable reads a popup that need not exist during API-driven targeting.
                    if (potion.IsQueued || !player.CanUseOrRemovePotions || !potion.PassesCustomUsabilityCheck)
                        throw new InvalidOperationException("FoulPotion not usable after closing merchant inventory");
                    ownsTargeting = true;
                    return holder.UsePotion();
                },
                () =>
                {
                    var manager = targetManager;
                    var target = FoulPotion.GetFoulPotionMerchantTarget(room).button;
                    if (!manager.IsInSelection || target == null || !target.Visible || !target.IsEnabled
                        || !manager.AllowedToTargetNode(target))
                        throw new InvalidOperationException("Merchant potion target unavailable");
                    manager.OnNodeHovered(target);
                    manager._Input(new InputEventAction { Action = MegaInput.select, Pressed = true });
                },
                () => { if (ownsTargeting && GodotObject.IsInstanceValid(targetManager) && targetManager.IsInSelection) targetManager.CancelTargeting(); },
                async () =>
                {
                    for (int i = 0; i < 100 && player.GetPotionAtSlotIndex(slot) == potion; i++) await Task.Delay(50);
                    if (player.GetPotionAtSlotIndex(slot) == potion)
                        throw new InvalidOperationException("Merchant potion was queued but its consumption was not observed");
                });
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[MCP] Merchant potion sequence failed: {ex}");
        }
        finally { _pollutedPotionTargeting = false; }
    }

    private static Dictionary<string, object?> ExecuteDiscardPotion(Player player, Dictionary<string, JsonElement> data)
    {
        if (!data.TryGetValue("slot", out var slotElem))
            return Error("Missing 'slot' (potion slot index)");

        int slot = slotElem.GetInt32();
        if (slot < 0 || slot >= player.PotionSlots.Count)
            return Error($"Potion slot {slot} out of range (player has {player.PotionSlots.Count} slots)");

        var potion = player.GetPotionAtSlotIndex(slot);
        if (potion == null)
            return Error($"No potion in slot {slot}");

        string potionName = SafeGetText(() => potion.Title) ?? "unknown";
        _ = PotionCmd.Discard(potion);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Discarded potion '{potionName}' from slot {slot}"
        };
    }

    private static string EventPageToken(EventModel eventModel, IReadOnlyList<NEventOptionButton> buttons)
    {
        var eventId = SafeGetText(() => eventModel.Id.Entry) ?? string.Empty;
        var rows = buttons.Select((button, index) =>
        {
            var option = button.Option;
            var textKey = SafeGetText(() => option.TextKey) ?? string.Empty;
            return $"{index}|{textKey}|{option.IsLocked.ToString().ToLowerInvariant()}|{option.WasChosen.ToString().ToLowerInvariant()}|{(!option.IsLocked).ToString().ToLowerInvariant()}";
        });
        var raw = eventId + "\n" + string.Join("\n", rows);
        return "DERIVED_PAGE_TOKEN:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw))).ToLowerInvariant();
    }

    private static Dictionary<string, object?> EventIdentityError(
        string expectedEventId, string actualEventId, string expectedTextKey,
        string actualTextKey, string expectedPageToken, string actualPageToken,
        int expectedIndex, string reason)
    {
        GD.PrintErr($"[STS2 MCP][EVENT_CORE_ERROR] ExpectedEventId={expectedEventId} ActualEventId={actualEventId} ExpectedOptionTextKey={expectedTextKey} ActualOptionTextKey={actualTextKey} ExpectedPageToken={expectedPageToken} ActualPageToken={actualPageToken} ExpectedIndex={expectedIndex} ActionRejected=true FailureReason={reason}");
        var result = Error("STALE_EVENT_ACTION");
        result["ExpectedEventId"] = expectedEventId;
        result["ActualEventId"] = actualEventId;
        result["ExpectedOptionTextKey"] = expectedTextKey;
        result["ActualOptionTextKey"] = actualTextKey;
        result["ExpectedPageToken"] = expectedPageToken;
        result["ActualPageToken"] = actualPageToken;
        result["ExpectedIndex"] = expectedIndex;
        result["ActionRejected"] = true;
        result["FailureReason"] = reason;
        return result;
    }

    private static Dictionary<string, object?> ExecuteChooseEventOption(Player player, Dictionary<string, JsonElement> data)
    {
        var uiRoom = NEventRoom.Instance;
        if (uiRoom == null)
            return Error("Event room is not open");

        if (!data.TryGetValue("expected_event_id", out var eventIdElem)
            || !data.TryGetValue("expected_option_text_key", out var textKeyElem)
            || !data.TryGetValue("expected_page_token", out var pageTokenElem))
            return Error("STALE_EVENT_ACTION: missing event identity assertions");
        var expectedEventId = eventIdElem.GetString() ?? string.Empty;
        var expectedTextKey = textKeyElem.GetString() ?? string.Empty;
        var expectedPageToken = pageTokenElem.GetString() ?? string.Empty;

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (event option index)");

        int index = indexElem.GetInt32();

        var buttons = FindAll<NEventOptionButton>(uiRoom);

        if (buttons.Count == 0)
            return Error("No event options available");
        if (index < 0 || index >= buttons.Count)
            return EventIdentityError(expectedEventId, string.Empty, expectedTextKey, string.Empty,
                expectedPageToken, string.Empty, index, "IndexOutOfRange");

        var eventRoom = player.RunState.CurrentRoom as EventRoom;
        var eventModel = eventRoom?.LocalMutableEvent ?? eventRoom?.CanonicalEvent;
        var actualEventId = eventModel == null ? string.Empty : SafeGetText(() => eventModel.Id.Entry) ?? string.Empty;
        var current = buttons[index].Option;
        var actualTextKey = SafeGetText(() => current.TextKey) ?? string.Empty;
        var actualPageToken = eventModel == null ? string.Empty : EventPageToken(eventModel, buttons);
        if (actualEventId != expectedEventId || actualPageToken != expectedPageToken
            || actualTextKey != expectedTextKey)
            return EventIdentityError(expectedEventId, actualEventId, expectedTextKey, actualTextKey,
                expectedPageToken, actualPageToken, index, "IdentityMismatch");

        var button = buttons[index];
        if (button.Option.IsLocked)
            return EventIdentityError(expectedEventId, actualEventId, expectedTextKey, actualTextKey,
                expectedPageToken, actualPageToken, index, "OptionLocked");
        if (button.Option.WasChosen)
            return EventIdentityError(expectedEventId, actualEventId, expectedTextKey, actualTextKey,
                expectedPageToken, actualPageToken, index, "OptionAlreadyChosen");
        string title = SafeGetText(() => button.Option.Title) ?? "option";
        button.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Choosing event option: {title}"
        };
    }

    private static Dictionary<string, object?> ExecuteAdvanceDialogue()
    {
        var uiRoom = NEventRoom.Instance;
        if (uiRoom == null)
            return Error("Event room is not open");

        var ancientLayout = FindFirst<NAncientEventLayout>(uiRoom);
        if (ancientLayout == null)
            return Error("No ancient dialogue active");

        var hitbox = ancientLayout.GetNodeOrNull<NClickableControl>("%DialogueHitbox");
        if (hitbox == null || !hitbox.Visible || !hitbox.IsEnabled)
            return Error("Dialogue hitbox not available - dialogue may have ended");

        hitbox.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Advancing dialogue"
        };
    }

    private static Dictionary<string, object?> ExecuteChooseRestOption(Dictionary<string, JsonElement> data)
    {
        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (rest site option index)");

        int index = indexElem.GetInt32();

        var restRoom = NRestSiteRoom.Instance;
        if (restRoom == null)
            return Error("Rest site room is not open");

        var buttons = FindAll<NRestSiteButton>(restRoom);

        if (buttons.Count == 0)
            return Error("No rest site options available");
        if (index < 0 || index >= buttons.Count)
            return Error($"Rest option index {index} out of range ({buttons.Count} options)");

        var button = buttons[index];
        if (!button.Option.IsEnabled)
            return Error($"Rest option {index} ({button.Option.OptionId}) is disabled");
        string optionName = SafeGetText(() => button.Option.Title) ?? button.Option.OptionId;
        button.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Selecting rest site option: {optionName}"
        };
    }

    private static Dictionary<string, object?> ExecuteOpenShop(Player player)
    {
        if (_pollutedPotionTargeting) return Error("Merchant potion action is still in progress");
        if (player.RunState.CurrentRoom is MerchantRoom)
        {
            var merchant = NMerchantRoom.Instance;
            if (merchant?.Inventory == null) return Error("Shop inventory not ready yet");
            if (!merchant.Inventory.IsOpen) merchant.OpenInventory();
            return new Dictionary<string, object?> { ["status"] = "ok" };
        }
        if (player.RunState.CurrentRoom is EventRoom eventRoom
            && eventRoom.CanonicalEvent is FakeMerchant
            && (eventRoom.LocalMutableEvent ?? eventRoom.CanonicalEvent) is FakeMerchant fakeMerchant
            && !fakeMerchant.StartedFight && NEventRoom.Instance is { } room)
        {
            var merchant = FindFirst<NFakeMerchant>(room);
            var inventory = merchant == null ? null : FindFirst<NMerchantInventory>(merchant);
            if (inventory == null) return Error("Shop inventory not ready yet");
            if (!inventory.IsOpen)
            {
                var button = merchant!.MerchantButton;
                if (button == null || !button.Visible || !button.IsEnabled) return Error("Merchant button unavailable");
                button.ForceClick();
            }
            return new Dictionary<string, object?> { ["status"] = "ok" };
        }
        return Error("Not in a shop");
    }

    private static Dictionary<string, object?> ExecuteShopPurchase(Player player, Dictionary<string, JsonElement> data)
    {
        if (_pollutedPotionTargeting) return Error("Merchant potion action is still in progress");
        MerchantInventory? inventory = null;

        if (player.RunState.CurrentRoom is MerchantRoom merchantRoom)
        {
            // Regular merchant - auto-open inventory if needed
            var merchUI = NMerchantRoom.Instance;
            if (merchUI?.Inventory != null && !merchUI.Inventory.IsOpen)
                merchUI.OpenInventory();
            // v0.107 split the merchant into per-player inventories; take the local one.
            inventory = RunManager.Instance.MerchantSynchronizer.GetLocalInventory();
        }
        else if (player.RunState.CurrentRoom is EventRoom eventRoom
                 && eventRoom.CanonicalEvent is FakeMerchant
                 && (eventRoom.LocalMutableEvent ?? eventRoom.CanonicalEvent) is FakeMerchant fakeMerchant)
        {
            // Fake merchant event - auto-open via button if needed
            if (!fakeMerchant.StartedFight)
            {
                var uiRoom = NEventRoom.Instance;
                if (uiRoom != null)
                {
                    var fmNode = FindFirst<NFakeMerchant>(uiRoom);
                    if (fmNode != null)
                    {
                        var inventoryUI = FindFirst<NMerchantInventory>(fmNode);
                        if (inventoryUI != null && !inventoryUI.IsOpen)
                        {
                            var btn = fmNode.MerchantButton;
                            if (btn != null && btn.Visible && btn.IsEnabled)
                                btn.ForceClick();
                        }
                    }
                }
            }
            inventory = fakeMerchant.Inventory;
        }
        else
        {
            return Error("Not in a shop");
        }

        if (inventory == null)
            return Error("Shop inventory not ready yet; wait a moment and retry");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (shop item index)");

        int index = indexElem.GetInt32();

        var allEntries = inventory.AllEntries.ToList();
        if (index < 0 || index >= allEntries.Count)
            return Error($"Shop item index {index} out of range ({allEntries.Count} items)");

        var entry = allEntries[index];
        if (!entry.IsStocked)
            return Error("Item is sold out");
        if (!entry.EnoughGold)
            return Error($"Not enough gold (need {entry.Cost}, have {player.Gold})");

        // Fire-and-forget purchase (same path as AutoSlay)
        _ = RunManager.Instance.MerchantSynchronizer.PurchaseLocalEntry(entry);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Purchasing item for {entry.Cost} gold"
        };
    }

    private static Dictionary<string, object?> ExecuteChooseMapNode(Dictionary<string, JsonElement> data)
    {
        var mapScreen = NMapScreen.Instance;
        if (mapScreen == null || (!mapScreen.IsOpen && !IsNodeVisible(mapScreen)))
            return Error("Map screen is not open");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (map node index from next_options)");

        int index = indexElem.GetInt32();

        var travelable = FindAll<NMapPoint>(mapScreen)
            .Where(mp => mp.State == MapPointState.Travelable && mp.Point != null)
            .OrderBy(mp => mp.Point!.coord.col)
            .ToList();

        if (travelable.Count == 0)
            return Error("No travelable map nodes available");
        if (index < 0 || index >= travelable.Count)
            return Error($"Map node index {index} out of range ({travelable.Count} options available)");

        var target = travelable[index];
        var pt = target.Point!;
        if (data.TryGetValue("expected_col", out var col) && col.GetInt32() != pt.coord.col
            || data.TryGetValue("expected_row", out var row) && row.GetInt32() != pt.coord.row)
            return new Dictionary<string, object?> { ["status"] = "error", ["ActionRejected"] = true,
                ["RejectReason"] = "MapTargetChanged", ["error"] = "地图候选位置已变化，取消旧节点操作" };
        mapScreen.OnMapPointSelectedLocally(target);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Traveling to {pt.PointType} at ({pt.coord.col},{pt.coord.row})"
        };
    }

    private static Dictionary<string, object?> ExecuteClaimReward(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NRewardsScreen rewardsScreen)
            return Error("Rewards screen is not open");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (reward index)");

        int index = indexElem.GetInt32();

        var enabledButtons = FindAll<NRewardButton>(rewardsScreen)
            .Where(b => b.IsEnabled && b.Reward != null)
            .ToList();

        if (index < 0 || index >= enabledButtons.Count)
            return Error($"Reward index {index} out of range (screen has {enabledButtons.Count} claimable rewards)");

        var button = enabledButtons[index];
        var reward = button.Reward!;
        string rewardDesc = GetRewardTypeName(reward);
        if (reward is GoldReward g)
            rewardDesc = $"gold ({g.Amount})";
        else if (reward is PotionReward p)
            rewardDesc = $"potion ({SafeGetText(() => p.Potion?.Title)})";
        else if (reward is CardReward)
            rewardDesc = "card (opens card selection)";

        button.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Claiming reward: {rewardDesc}"
        };
    }

    private static Dictionary<string, object?> ExecuteSelectCardReward(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCardRewardSelectionScreen cardScreen)
            return Error("Card reward selection screen is not open");

        if (!data.TryGetValue("card_index", out var indexElem))
            return Error("Missing 'card_index'");

        int cardIndex = indexElem.GetInt32();

        var cardHolders = FindAllSortedByPosition<NCardHolder>(cardScreen);
        if (cardIndex < 0 || cardIndex >= cardHolders.Count)
            return Error($"Card index {cardIndex} out of range (screen has {cardHolders.Count} cards)");

        var holder = cardHolders[cardIndex];
        string cardName = SafeGetText(() => holder.CardModel?.Title) ?? "unknown";
        holder.EmitSignal(NCardHolder.SignalName.Pressed, holder);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Selecting card: {cardName}"
        };
    }

    private static Dictionary<string, object?> ExecuteSkipCardReward()
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCardRewardSelectionScreen cardScreen)
            return Error("Card reward selection screen is not open");

        var altButtons = FindAll<NCardRewardAlternativeButton>(cardScreen);
        if (altButtons.Count == 0)
            return Error("No skip option available on this card reward");

        altButtons[0].ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Skipping card reward"
        };
    }

    private static Dictionary<string, object?> ExecuteCardRewardRelicAction(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCardRewardSelectionScreen cardScreen)
            return Error("Card reward selection screen is not open");
        if (!data.TryGetValue("action_type", out var typeElem)
            || !data.TryGetValue("node_path", out var pathElem))
            return Error("Missing 'action_type' or 'node_path'");

        var actionType = typeElem.GetString() ?? "";
        if (actionType is not ("RerollCardReward" or "SacrificeCardRewardForRelic"))
            return Error("Unsupported card reward relic action");
        var path = pathElem.GetString() ?? "";
        if (data.TryGetValue("selection_page_stamp", out var stampElem))
        {
            var expectedStamp = stampElem.GetString() ?? "";
            var currentCards = FindAllSortedByPosition<NCardHolder>(cardScreen);
            var currentStamp = string.Join("|", currentCards.Select((holder, index) =>
                $"{holder.CardModel?.Id}:{index}"));
            if (!string.Equals(expectedStamp, currentStamp, StringComparison.Ordinal))
                return Error("Card reward selection action is stale");
        }
        var button = cardScreen.GetNodeOrNull<NClickableControl>(new NodePath(path));
        if (button == null || !button.IsVisibleInTree() || !button.IsEnabled)
            return Error("Card reward relic action is no longer legal");

        var legal = FindCardRewardRelicActions(cardScreen).Any(x =>
            string.Equals(x["ActionType"]?.ToString(), actionType, StringComparison.Ordinal)
            && string.Equals(x["NodePath"]?.ToString(), path, StringComparison.Ordinal));
        if (!legal)
            return Error("Card reward relic action is stale or mismatched");

        button.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Executed card reward relic action: {actionType}",
        };
    }

    private static Dictionary<string, object?>? TryConfirmSimpleCardsView()
    {
        if (NCapstoneContainer.Instance?.CurrentCapstoneScreen is not NSimpleCardsViewScreen simpleCardsView)
            return null;
        var confirmBtn = simpleCardsView.GetNodeOrNull<NButton>("ConfirmButton")
                         ?? typeof(NSimpleCardsViewScreen).GetField("_confirmButton", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(simpleCardsView) as NButton;
        if (confirmBtn is { IsEnabled: true })
        {
            confirmBtn.ForceClick();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Confirmed simple cards view overlay"
            };
        }
        NCapstoneContainer.Instance.Close();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Closed simple cards view overlay"
        };
    }

    private static Dictionary<string, object?> ExecuteProceed()
    {
        if (TryConfirmSimpleCardsView() is { } simpleViewResult) return simpleViewResult;
        // Try rewards overlay
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is NRewardsScreen rewardsScreen)
        {
            var btn = FindFirst<NProceedButton>(rewardsScreen);
            if (btn is { IsEnabled: true })
            {
                btn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from rewards" };
            }
        }

        // Try rest site
        if (NRestSiteRoom.Instance is { } restRoom && restRoom.ProceedButton.IsEnabled)
        {
            restRoom.ProceedButton.ForceClick();
            return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from rest site" };
        }

        // Try merchant - close inventory first if open, then proceed
        if (NMerchantRoom.Instance is { } merchRoom)
        {
            if (merchRoom.Inventory?.IsOpen == true)
            {
                var backBtn = FindFirst<NBackButton>(merchRoom);
                if (backBtn is { IsEnabled: true })
                    backBtn.ForceClick();
                else
                    merchRoom.Inventory.Close();
            }
            if (merchRoom.ProceedButton.IsEnabled)
            {
                merchRoom.ProceedButton.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from shop" };
            }
            if (RunManager.Instance != null)
            {
                RunManager.Instance.Proceed();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from shop via RunManager" };
            }
        }

        // Try fake merchant - close inventory first if open, then proceed
        if (NEventRoom.Instance is { } evtRoom)
        {
            var fmNode = FindFirst<NFakeMerchant>(evtRoom);
            if (fmNode != null)
            {
                var fmInventory = FindFirst<NMerchantInventory>(fmNode);
                if (fmInventory is { IsOpen: true })
                {
                    var backBtn = FindFirst<NBackButton>(fmNode);
                    if (backBtn is { IsEnabled: true })
                        backBtn.ForceClick();
                }
                var proceedBtn = FindFirst<NProceedButton>(fmNode);
                if (proceedBtn is { IsEnabled: true })
                {
                    proceedBtn.ForceClick();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from fake merchant" };
                }
            }
        }

        // Try treasure room
        var treasureUI = FindFirst<NTreasureRoom>(
            ((Godot.SceneTree)Godot.Engine.GetMainLoop()).Root);
        if (treasureUI != null && treasureUI.ProceedButton.IsEnabled)
        {
            treasureUI.ProceedButton.ForceClick();
            return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Proceeding from treasure room" };
        }

        return Error("No proceed button available or enabled");
    }

    private static Dictionary<string, object?> ExecuteSelectCard(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();

        if (overlay is NCardGridSelectionScreen gridScreen)
        {
            var grid = FindFirst<NCardGrid>(gridScreen);
            if (grid == null)
                return Error("Card grid not found in selection screen");

            var gridCards = GetSelectionGridCards(gridScreen);
            var runState = RunManager.Instance.DebugOnlyGetState();
            if (runState == null) return Error("Run state unavailable");
            var exact = ResolveExactCardSelection(gridScreen, runState, data, gridCards, out var exactIndex);
            if (exact != null && exact.Count > 0) return exact;
            int index;
            if (exact != null)
            {
                index = exactIndex; // index is only UI addressing after exact identity resolution.
            }
            else if (data.TryGetValue("index", out var indexElem))
            {
                index = indexElem.GetInt32();
            }
            else
            {
                return Error("Missing 'index' (card index in the grid)");
            }
            if (index < 0 || index >= gridCards.Count)
                return Error($"Card index {index} out of range ({gridCards.Count} cards available)");

            var targetCard = gridCards[index];
            string cardName = SafeGetText(() => targetCard.Title) ?? "unknown";
            var visibleHolder = FindAllSortedByPosition<NGridCardHolder>(gridScreen)
                .FirstOrDefault(h => ReferenceEquals(h.CardModel, targetCard));
            if (visibleHolder != null)
            {
                grid.EmitSignal(NCardGrid.SignalName.HolderPressed, visibleHolder);
            }
            else
            {
                var onCardClicked = typeof(NCardGridSelectionScreen).GetMethod(
                    "OnCardClicked",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
                if (onCardClicked == null)
                    return Error("Card selection handler unavailable for off-screen grid card");
                onCardClicked.Invoke(gridScreen, new object[] { targetCard });
            }
            GetRunIdentityScope(runState).Revision.Invalidate();

            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Toggling card selection: {cardName}",
                ["ActionRejected"] = false
            };
        }
        else if (overlay is NChooseACardSelectionScreen chooseScreen)
        {
            if (!data.TryGetValue("index", out var indexElem))
                return Error("Missing 'index' (card index in the grid)");
            int index = indexElem.GetInt32();
            var holders = FindAllSortedByPosition<NGridCardHolder>(chooseScreen);
            if (index < 0 || index >= holders.Count)
                return Error($"Card index {index} out of range ({holders.Count} cards available)");

            var holder = holders[index];
            string cardName = SafeGetText(() => holder.CardModel?.Title) ?? "unknown";
            holder.EmitSignal(NCardHolder.SignalName.Pressed, holder);

            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Choosing card: {cardName}"
            };
        }

        return Error("No card selection screen is open");
    }

    private static Dictionary<string, object?> ExecuteConfirmSelection()
    {
        if (TryConfirmSimpleCardsView() is { } simpleViewResult) return simpleViewResult;
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is NChooseACardSelectionScreen)
            return Error("Choose-a-card screen requires no confirmation - use select_card(index) to pick directly");
        if (overlay is not NCardGridSelectionScreen screen)
            return Error("No card selection screen is open");

        // Check all preview containers.  Enchant screens have dedicated
        // single/multi containers; they must be checked before the top-level
        // Confirm button, which only opens the preview and is still enabled
        // while the preview is visible.
        foreach (var containerName in new[]
        {
            "%EnchantSinglePreviewContainer", "%EnchantMultiPreviewContainer",
            "%UpgradeSinglePreviewContainer", "%UpgradeMultiPreviewContainer", "%PreviewContainer"
        })
        {
            var container = screen.GetNodeOrNull<Godot.Control>(containerName);
            if (container?.Visible == true)
            {
                var confirm = container.GetNodeOrNull<NConfirmButton>("Confirm")
                              ?? container.GetNodeOrNull<NConfirmButton>("%PreviewConfirm");
                if (confirm is { IsEnabled: true })
                {
                    confirm.ForceClick();
                    return new Dictionary<string, object?>
                    {
                        ["status"] = "ok",
                        ["message"] = "Confirming selection from preview"
                    };
                }
            }
        }

        // Try main confirm button
        var mainConfirm = screen.GetNodeOrNull<NConfirmButton>("Confirm")
                          ?? screen.GetNodeOrNull<NConfirmButton>("%Confirm");
        if (mainConfirm is { IsEnabled: true })
        {
            mainConfirm.ForceClick();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Confirming selection"
            };
        }

        // Fallback: find ANY enabled NConfirmButton in the screen tree.
        // Covers NCardGridSelectionScreen subclasses (like NDeckEnchantSelectScreen)
        // whose confirm button isn't in any of the known container paths above.
        var allConfirmButtons = FindAll<NConfirmButton>(screen);
        foreach (var btn in allConfirmButtons)
        {
            if (btn.IsEnabled && btn.IsVisibleInTree())
            {
                btn.ForceClick();
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = "Confirming selection"
                };
            }
        }

        return Error("No confirm button is currently enabled - select more cards first");
    }

    private static Dictionary<string, object?> ExecuteCancelSelection()
    {
        var overlay = NOverlayStack.Instance?.Peek();

        // Handle choose-a-card screen (skip button)
        if (overlay is NChooseACardSelectionScreen chooseScreen)
        {
            var skipButton = chooseScreen.GetNodeOrNull<NClickableControl>("SkipButton");
            if (skipButton is { IsEnabled: true })
            {
                skipButton.ForceClick();
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = "Skipping card choice"
                };
            }
            return Error("No skip option available - a card must be chosen");
        }

        if (overlay is not NCardGridSelectionScreen screen)
            return Error("No card selection screen is open");

        // If preview is showing, cancel back to selection
        foreach (var containerName in new[]
        {
            "%EnchantSinglePreviewContainer", "%EnchantMultiPreviewContainer",
            "%UpgradeSinglePreviewContainer", "%UpgradeMultiPreviewContainer", "%PreviewContainer"
        })
        {
            var container = screen.GetNodeOrNull<Godot.Control>(containerName);
            if (container?.Visible == true)
            {
                var cancelBtn = container.GetNodeOrNull<NBackButton>("Cancel")
                                ?? container.GetNodeOrNull<NBackButton>("%PreviewCancel");
                if (cancelBtn is { IsEnabled: true })
                {
                    cancelBtn.ForceClick();
                    return new Dictionary<string, object?>
                    {
                        ["status"] = "ok",
                        ["message"] = "Cancelling preview - returning to card selection"
                    };
                }
            }
        }

        // Close the screen entirely
        var closeButton = screen.GetNodeOrNull<NBackButton>("%Close");
        if (closeButton is { IsEnabled: true })
        {
            closeButton.ForceClick();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Closing card selection screen"
            };
        }

        return Error("No cancel/close button is currently enabled - selection may be mandatory");
    }

    private static Dictionary<string, object?> ExecuteSelectBundle(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NChooseABundleSelectionScreen screen)
            return Error("No bundle selection screen is open");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (bundle index)");

        int index = indexElem.GetInt32();
        var previewContainer = screen.GetNodeOrNull<Godot.Control>("%BundlePreviewContainer");
        if (previewContainer?.Visible == true)
            return Error("A bundle preview is already open - confirm or cancel it first");

        var bundles = FindAll<NCardBundle>(screen);
        if (index < 0 || index >= bundles.Count)
            return Error($"Bundle index {index} out of range ({bundles.Count} bundles available)");

        bundles[index].Hitbox.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Selecting bundle {index}"
        };
    }

    private static Dictionary<string, object?> ExecuteConfirmBundleSelection()
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NChooseABundleSelectionScreen screen)
            return Error("No bundle selection screen is open");

        var confirmButton = screen.GetNodeOrNull<NConfirmButton>("%Confirm");
        if (confirmButton is not { IsEnabled: true })
            return Error("Bundle confirm button is not enabled");

        confirmButton.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Confirming bundle selection"
        };
    }

    private static Dictionary<string, object?> ExecuteCancelBundleSelection()
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NChooseABundleSelectionScreen screen)
            return Error("No bundle selection screen is open");

        var cancelButton = screen.GetNodeOrNull<NBackButton>("%Cancel");
        if (cancelButton is not { IsEnabled: true })
            return Error("Bundle cancel button is not enabled");

        cancelButton.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Cancelling bundle selection"
        };
    }

    private static Dictionary<string, object?> ExecuteCombatSelectCard(Dictionary<string, JsonElement> data)
    {
        var hand = NPlayerHand.Instance;
        if (hand == null || !hand.IsInCardSelection)
            return Error("No in-combat card selection is active");

        if (!data.TryGetValue("card_index", out var indexElem))
            return Error("Missing 'card_index' (index of the card in hand)");

        int index = indexElem.GetInt32();
        var holders = hand.ActiveHolders;
        if (index < 0 || index >= holders.Count)
            return Error($"Card index {index} out of range ({holders.Count} selectable cards)");

        var holder = holders[index];
        string cardName = SafeGetText(() => holder.CardModel?.Title) ?? "unknown";

        // Emit the Pressed signal - same path the game UI uses
        holder.EmitSignal(NCardHolder.SignalName.Pressed, holder);

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Selecting card from hand: {cardName}"
        };
    }

    private static Dictionary<string, object?> ExecuteCombatConfirmSelection()
    {
        var hand = NPlayerHand.Instance;
        if (hand == null || !hand.IsInCardSelection)
            return Error("No in-combat card selection is active");

        var confirmBtn = hand.GetNodeOrNull<NConfirmButton>("%SelectModeConfirmButton");
        if (confirmBtn == null || !confirmBtn.IsEnabled)
            return Error("Confirm button is not enabled - select more cards first");

        confirmBtn.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Confirming combat card selection"
        };
    }

    private static Dictionary<string, object?> ExecuteSelectRelic(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NChooseARelicSelection screen)
            return Error("No relic selection screen is open");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (relic index)");

        int index = indexElem.GetInt32();

        var holders = FindAll<NRelicBasicHolder>(screen);
        if (index < 0 || index >= holders.Count)
            return Error($"Relic index {index} out of range ({holders.Count} relics available)");

        var holder = holders[index];
        string relicName = SafeGetText(() => holder.Relic?.Model?.Title) ?? "unknown";
        holder.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Selecting relic: {relicName}"
        };
    }

    private static Dictionary<string, object?> ExecuteSkipRelicSelection()
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NChooseARelicSelection screen)
            return Error("No relic selection screen is open");

        var skipButton = screen.GetNodeOrNull<NClickableControl>("SkipButton");
        if (skipButton is not { IsEnabled: true })
            return Error("No skip option available");

        skipButton.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Skipping relic selection"
        };
    }

    private static Dictionary<string, object?> ExecuteClaimTreasureRelic(Dictionary<string, JsonElement> data)
    {
        var treasureUI = FindFirst<NTreasureRoom>(
            ((Godot.SceneTree)Godot.Engine.GetMainLoop()).Root);
        if (treasureUI == null)
            return Error("Treasure room is not open");

        var relicCollection = treasureUI.GetNodeOrNull<NTreasureRoomRelicCollection>("%RelicCollection");
        if (relicCollection?.Visible != true)
            return Error("Relic collection is not visible - chest may not be opened yet");

        if (!data.TryGetValue("index", out var indexElem))
            return Error("Missing 'index' (relic index)");

        int index = indexElem.GetInt32();

        var holders = GetActiveTreasureRelicHolders(relicCollection);

        if (index < 0 || index >= holders.Count)
            return Error($"Relic index {index} out of range ({holders.Count} relics available)");

        var holder = holders[index];
        string relicName = SafeGetText(() => holder.Relic?.Model?.Title) ?? "unknown";
        holder.ForceClick();

        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Claiming treasure relic: {relicName}"
        };
    }

    private static Dictionary<string, object?> ExecuteCrystalSphereSetTool(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCrystalSphereScreen screen)
            return Error("Crystal Sphere screen is not open");

        if (!data.TryGetValue("tool", out var toolElem))
            return Error("Missing 'tool' (expected 'big' or 'small')");

        string tool = toolElem.GetString() ?? "";
        var button = tool switch
        {
            "big" => screen.GetNodeOrNull<NClickableControl>("%BigDivinationButton"),
            "small" => screen.GetNodeOrNull<NClickableControl>("%SmallDivinationButton"),
            _ => null
        };

        if (button == null)
            return Error($"Unknown Crystal Sphere tool: {tool}");
        if (!button.Visible || !button.IsEnabled)
            return Error($"Crystal Sphere tool '{tool}' is not available");

        button.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Setting Crystal Sphere tool to {tool}"
        };
    }

    private static Dictionary<string, object?> ExecuteCrystalSphereClickCell(Dictionary<string, JsonElement> data)
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCrystalSphereScreen screen)
            return Error("Crystal Sphere screen is not open");

        if (data.TryGetValue("expected_sphere_state", out var expected))
        {
            var run = RunManager.Instance.DebugOnlyGetState();
            if (run == null) return Error("球面对局不存在");
            var actual = BuildCrystalSphereState(screen, run);
            var prediction = actual.GetValueOrDefault("sequence_prediction") as Dictionary<string, object?>;
            if (prediction?.GetValueOrDefault("state_key")?.ToString() != expected.GetString()
                || data.TryGetValue("expected_tool", out var expectedTool) && actual.GetValueOrDefault("tool")?.ToString() != expectedTool.GetString())
                return new Dictionary<string, object?> { ["status"] = "error", ["success"] = false,
                    ["error"] = "球面状态或工具已改变，取消旧计划点击", ["ActionRejected"] = true, ["RejectReason"] = "SphereStateChanged" };
        }

        if (!data.TryGetValue("x", out var xElem))
            return Error("Missing 'x' (cell x-coordinate)");
        if (!data.TryGetValue("y", out var yElem))
            return Error("Missing 'y' (cell y-coordinate)");

        int x = xElem.GetInt32();
        int y = yElem.GetInt32();

        var cell = FindAll<NCrystalSphereCell>(screen)
            .FirstOrDefault(c => c.Entity.X == x && c.Entity.Y == y);
        if (cell == null)
            return Error($"Crystal Sphere cell ({x}, {y}) was not found");
        if (!cell.Entity.IsHidden || !cell.Visible)
            return Error($"Crystal Sphere cell ({x}, {y}) is not clickable");

        cell.EmitSignal(NClickableControl.SignalName.Released, cell);
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = $"Clicking Crystal Sphere cell ({x}, {y})"
        };
    }

    private static Dictionary<string, object?> ExecuteCrystalSphereProceed()
    {
        var overlay = NOverlayStack.Instance?.Peek();
        if (overlay is not NCrystalSphereScreen screen)
            return Error("Crystal Sphere screen is not open");

        var proceedButton = FindCrystalSphereProceedButton(screen);
        if (proceedButton == null)
            return Error("Crystal Sphere proceed button is not enabled");

        proceedButton.ForceClick();
        return new Dictionary<string, object?>
        {
            ["status"] = "ok",
            ["message"] = "Proceeding from Crystal Sphere"
        };
    }

    private class MapShareBorrow
    {
        public SubViewport Vp = null!;
        public Control SubParent = null!;
        public List<(Control ctrl, Node origParent, int index, Vector2 pos)> Borrowed = new();
    }

    private static MapShareBorrow? _mapSharePending = null;

    private static void BorrowNode(Control ctrl, Node tempParent, List<(Control, Node, int, Vector2)> borrowed)
    {
        borrowed.Add((ctrl, ctrl.GetParent(), ctrl.GetIndex(), ctrl.Position));
        ctrl.Reparent(tempParent, keepGlobalTransform: false);
    }

    private static void RestoreBorrowed(List<(Control, Node, int, Vector2)> borrowed)
    {
        foreach (var entry in borrowed.OrderBy(b => b.Item3))
        {
            var (ctrl, origParent, index, pos) = entry;
            try
            {
                if (GodotObject.IsInstanceValid(ctrl) && GodotObject.IsInstanceValid(origParent))
                {
                    ctrl.Reparent(origParent, keepGlobalTransform: false);
                    ctrl.Position = pos;
                    origParent.MoveChild(ctrl, Math.Min(index, origParent.GetChildCount() - 1));
                }
            }
            catch { }
        }
    }

    /// <summary>
    /// 用RandomForeseer模拟器【真实执行】候选战斗方案（玩家牌=游戏内核执行，敌人回合按意图数值结算），
    /// 返回每个方案的胜利/掉血/回合——让"最优方案"由真实游戏逻辑裁定，而不是近似解析。
    /// data: {"plans":[{"plays":[{"card":"名"|"__end_turn","target":"entity_id"}...]}...],
    ///        "intents":[[每敌攻击值,...],...每回合]}
    /// </summary>
﻿    private static Dictionary<string, object?> ExecuteSimulatePlan(Dictionary<string, JsonElement> data)
    {
        try
        {
            if (!CombatManager.Instance.IsInProgress)
                return Error("Not in combat");
            var combatState = CombatManager.Instance.DebugOnlyGetState();
            if (combatState == null)
                return Error("No combat state");
            var player = GetLocalPlayer(combatState);
            if (player == null)
                return Error("No local player");
            if (!data.TryGetValue("plans", out var plansElem) || plansElem.ValueKind != JsonValueKind.Array)
                return Error("Missing 'plans'");
            bool trace = false;
            if (data.TryGetValue("trace", out var traceElem) && traceElem.ValueKind == JsonValueKind.True)
                trace = true;
            var intents = new List<List<int>>();
            if (data.TryGetValue("intents", out var itElem) && itElem.ValueKind == JsonValueKind.Array)
            {
                foreach (var row in itElem.EnumerateArray())
                {
                    var r = new List<int>();
                    foreach (var v in row.EnumerateArray())
                        r.Add(v.GetInt32());
                    intents.Add(r);
                }
            }
            var enemies = new List<Creature>();
            try { if (combatState.Enemies != null) enemies = combatState.Enemies.ToList(); } catch { }
            var results = new List<Dictionary<string, object?>>();
            int planIdx = 0;
            foreach (var planElem in plansElem.EnumerateArray())
            {
                planIdx++;
                var res = new Dictionary<string, object?>
                {
                    ["index"] = planIdx - 1,
                    ["win"] = false,
                    ["hp_loss"] = 0,
                    ["turns"] = 0,
                };
                var traceSteps = new List<Dictionary<string, object?>>();
                try
                {
                    var sim = new RandomForeseer.InCombat.Simulation.CombatPredictionSimulator(combatState);
                    var ps = sim.State.GetPlayerCombatState(player);
                    var pc = sim.State.GetCreature(player.Creature);
                    int hpStart = pc.CurrentHp;
                    int turns = 0;
                    bool win = false;
                    int energyLeft = 0;

                    if (trace)
                        traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "start", win, pc.CurrentHp <= 0));

                    if (planElem.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var step in planElem.EnumerateArray())
                        {
                            string cname = step.TryGetProperty("card", out var cn) ? (cn.GetString() ?? "") : "";
                            string tgtId = step.TryGetProperty("target", out var tg) ? (tg.GetString() ?? "") : "";
                            if (cname == "__end_turn")
                            {
                                if (turns < intents.Count)
                                {
                                    var row = intents[turns];
                                    for (int ei = 0; ei < row.Count && ei < enemies.Count; ei++)
                                    {
                                        int atk = row[ei];
                                        if (atk <= 0) continue;
                                        int blocked = Math.Min(pc.Block, atk);
                                        pc.Block -= blocked;
                                        pc.CurrentHp -= atk - blocked;
                                    }
                                }
                                var handCards = ps.Hand.Cards.ToList();
                                if (handCards.Count > 0)
                                    sim.Discard(handCards);
                                sim.Shuffle(player);
                                sim.Draw(player, 5);
                                turns++;
                                if (pc.CurrentHp <= 0)
                                {
                                    win = false;
                                    if (trace)
                                        traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "end_turn", win, true));
                                    break;
                                }
                                if (trace)
                                    traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "end_turn", win, false));
                                continue;
                            }
                            string cnameNorm = cname.Replace("+", "").Trim();
                            var card = ps.Hand.Cards.FirstOrDefault(c =>
                            {
                                try { return SafeGetText(() => c.Preview.Title).Replace("+", "").Trim() == cnameNorm; }
                                catch { return false; }
                            });
                            if (card == null)
                            {
                                if (trace)
                                    traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "skip:" + cname, win, pc.CurrentHp <= 0));
                                continue;
                            }
                            Creature? target = null;
                            if (!string.IsNullOrEmpty(tgtId))
                                target = ResolveTarget(combatState, tgtId);
                            sim.ManualPlay(card, target, out _);
                            bool allDead = true;
                            foreach (var e in enemies)
                            {
                                try { if (!sim.State.GetCreature(e).IsDead) { allDead = false; break; } }
                                catch { }
                            }
                            if (allDead)
                            {
                                win = true;
                                energyLeft = ps.Energy;
                                if (trace)
                                    traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "play:" + cname, win, pc.CurrentHp <= 0));
                                break;
                            }
                            if (pc.CurrentHp <= 0)
                            {
                                win = false;
                                if (trace)
                                    traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "play:" + cname, win, true));
                                break;
                            }
                            if (trace)
                                traceSteps.Add(BuildTraceStep(sim, ps, pc, enemies, turns, "play:" + cname, win, false));
                        }
                    }
                    if (!win && enemies.Count > 0)
                    {
                        bool allDead = true;
                        foreach (var e in enemies)
                        {
                            try { if (!sim.State.GetCreature(e).IsDead) { allDead = false; break; } }
                            catch { }
                        }
                        win = allDead;
                    }
                    int hpLoss = Math.Max(0, hpStart - pc.CurrentHp);
                    res["win"] = win;
                    res["dead"] = pc.CurrentHp <= 0;
                    res["hp_loss"] = hpLoss;
                    res["turns"] = turns;
                    res["energy_left"] = energyLeft;
                    var finalEnemyHps = new List<int>();
                    foreach (var e in enemies)
                    {
                        try { finalEnemyHps.Add(sim.State.GetCreature(e).CurrentHp); }
                        catch { finalEnemyHps.Add(0); }
                    }
                    res["enemy_hps"] = finalEnemyHps;
                    if (trace)
                        res["trace"] = traceSteps;
                }
                catch (Exception ex)
                {
                    res["error"] = ex.Message;
                }
                results.Add(res);
            }
            return new Dictionary<string, object?> { ["status"] = "ok", ["results"] = results };
        }
        catch (Exception ex)
        {
            return Error($"simulate_plan failed: {ex.Message}");
        }
    }

    private static Dictionary<string, object?> BuildTraceStep(
        RandomForeseer.InCombat.Simulation.CombatPredictionSimulator sim,
        RandomForeseer.InCombat.Simulation.SimPlayerCombatState ps,
        RandomForeseer.InCombat.Simulation.SimCreatureState pc,
        List<Creature> enemies, int turns, string stepType, bool win, bool dead)
    {
        var hand = new List<string>();
        try
        {
            foreach (var c in ps.Hand.Cards)
            {
                try { hand.Add(SafeGetText(() => c.Preview.Title) ?? "?"); }
                catch { }
            }
        }
        catch { }
        var enemyHps = new List<int>();
        foreach (var e in enemies)
        {
            try { enemyHps.Add(sim.State.GetCreature(e).CurrentHp); }
            catch { enemyHps.Add(0); }
        }
        return new Dictionary<string, object?>
        {
            ["step"] = stepType,
            ["turn"] = turns,
            ["hand"] = hand,
            ["energy"] = ps.Energy,
            ["block"] = pc.Block,
            ["hp"] = pc.CurrentHp,
            ["enemy_hps"] = enemyHps,
            ["win"] = win,
            ["dead"] = dead,
        };
    }

    private static Dictionary<string, object?> ExecuteExpand(Dictionary<string, JsonElement> data)
    {
        try
        {
            if (!CombatManager.Instance.IsInProgress)
                return Error("Not in combat");
            var combatState = CombatManager.Instance.DebugOnlyGetState();
            if (combatState == null)
                return Error("No combat state");
            var player = GetLocalPlayer(combatState);
            if (player == null)
                return Error("No local player");

            var prefix = new List<Dictionary<string, string>>();
            if (data.TryGetValue("prefix", out var prefixElem) && prefixElem.ValueKind == JsonValueKind.Array)
            {
                foreach (var step in prefixElem.EnumerateArray())
                {
                    var card = step.TryGetProperty("card", out var cn) ? (cn.GetString() ?? "") : "";
                    var tgt = step.TryGetProperty("target", out var tg) ? (tg.GetString() ?? "") : "";
                    prefix.Add(new Dictionary<string, string> { ["card"] = card, ["target"] = tgt });
                }
            }

            var intents = new List<List<int>>();
            if (data.TryGetValue("intents", out var itElem) && itElem.ValueKind == JsonValueKind.Array)
            {
                foreach (var row in itElem.EnumerateArray())
                {
                    var r = new List<int>();
                    foreach (var v in row.EnumerateArray())
                        r.Add(v.GetInt32());
                    intents.Add(r);
                }
            }

            var sim = new RandomForeseer.InCombat.Simulation.CombatPredictionSimulator(combatState);
            var ps = sim.State.GetPlayerCombatState(player);
            var pc = sim.State.GetCreature(player.Creature);
            int turns = 0;

            foreach (var step in prefix)
            {
                string cname = step["card"];
                string tgtId = step.TryGetValue("target", out var tg) ? tg : "";
                if (cname == "__end_turn")
                {
                    if (turns < intents.Count)
                    {
                        var row = intents[turns];
                        var enemies = sim.State.Enemies;
                        for (int ei = 0; ei < row.Count && ei < enemies.Count; ei++)
                        {
                            int atk = row[ei];
                            if (atk <= 0) continue;
                            int blocked = Math.Min(pc.Block, atk);
                            pc.Block -= blocked;
                            pc.CurrentHp -= atk - blocked;
                        }
                    }
                    var handCards = ps.Hand.Cards.ToList();
                    if (handCards.Count > 0)
                        sim.Discard(handCards);
                    sim.Shuffle(player);
                    sim.Draw(player, 5);
                    turns++;
                    if (pc.CurrentHp <= 0)
                        break;
                    continue;
                }
                if (cname.StartsWith("__potion_"))
                {
                    if (int.TryParse(cname.Substring("__potion_".Length), out int slot))
                    {
                        var pot = player.GetPotionAtSlotIndex(slot);
                        if (pot != null)
                        {
                            Creature? pt = null;
                            if (!string.IsNullOrEmpty(tgtId))
                                pt = ResolveTarget(combatState, tgtId);
                            sim.ManualUse(pot, pt, out _);
                        }
                    }
                    continue;
                }
                string cnameNorm = cname.Replace("+", "").Trim();
                var card = ps.Hand.Cards.FirstOrDefault(c =>
                {
                    try { return SafeGetText(() => c.Preview.Title).Replace("+", "").Trim() == cnameNorm; }
                    catch { return false; }
                });
                if (card == null)
                    continue;
                Creature? target = null;
                if (!string.IsNullOrEmpty(tgtId))
                    target = ResolveTarget(combatState, tgtId);
                sim.ManualPlay(card, target, out _);
                if (pc.CurrentHp <= 0)
                    break;
            }

            var handInfo = new List<Dictionary<string, object?>>();
            var actions = new List<Dictionary<string, object?>>();
            foreach (var c in ps.Hand.Cards)
            {
                string title = SafeGetText(() => c.Preview.Title) ?? "?";
                CardModel pm = c.Preview;
                bool canPlay = false;
                string reason = "";
                try
                {
                    UnplayableReason ur;
                    AbstractModel? preventer;
                    canPlay = pm.CanPlay(out ur, out preventer);
                    if (!canPlay)
                        reason = ur.ToString();
                }
                catch { canPlay = false; reason = "error"; }

                handInfo.Add(new Dictionary<string, object?>
                {
                    ["name"] = title,
                    ["cost"] = GetCostDisplay(pm),
                    ["target_type"] = pm.TargetType.ToString(),
                    ["can_play"] = canPlay,
                    ["unplayable_reason"] = canPlay ? null : reason,
                });

                if (!canPlay)
                    continue;

                var legalTargets = new List<string>();
                try
                {
                    var targets = combatState.Creatures.Where(target => pm.IsValidTarget(target));
                    foreach (var t in targets)
                    {
                        string id = BuildEntityId(combatState, t);
                        if (id != null)
                            legalTargets.Add(id);
                    }
                }
                catch { }

                if (legalTargets.Count > 0)
                {
                    foreach (var lt in legalTargets)
                    {
                        actions.Add(new Dictionary<string, object?>
                        {
                            ["type"] = "play_card",
                            ["card"] = title,
                            ["target"] = lt,
                        });
                    }
                }
                else
                {
                    actions.Add(new Dictionary<string, object?>
                    {
                        ["type"] = "play_card",
                        ["card"] = title,
                        ["target"] = null,
                    });
                }
            }

            for (int slot = 0; slot < player.PotionSlots.Count; slot++)
            {
                var pot = player.GetPotionAtSlotIndex(slot);
                if (pot == null)
                    continue;
                bool usable = true;
                string unusable = "";
                if (pot.IsQueued) { usable = false; unusable = "queued"; }
                else if (pot.Owner.Creature.IsDead) { usable = false; unusable = "dead"; }
                else if (!pot.PassesCustomUsabilityCheck) { usable = false; unusable = "custom_check"; }
                else if (pot.Usage == PotionUsage.Automatic) { usable = false; unusable = "automatic"; }
                else if (pot.Usage == PotionUsage.CombatOnly && !CombatManager.Instance.IsInProgress) { usable = false; unusable = "not_in_combat"; }
                else if (CombatManager.Instance.PlayerActionsDisabled) { usable = false; unusable = "actions_disabled"; }

                if (!usable)
                    continue;

                var legalTargets = new List<string>();
                try
                {
                    var targets = combatState.Creatures.Where(target => pot.IsValidTarget(target));
                    foreach (var t in targets)
                    {
                        string id = BuildEntityId(combatState, t);
                        if (id != null)
                            legalTargets.Add(id);
                    }
                }
                catch { }

                if (legalTargets.Count > 0)
                {
                    foreach (var lt in legalTargets)
                    {
                        actions.Add(new Dictionary<string, object?>
                        {
                            ["type"] = "use_potion",
                            ["slot"] = slot,
                            ["target"] = lt,
                        });
                    }
                }
                else
                {
                    actions.Add(new Dictionary<string, object?>
                    {
                        ["type"] = "use_potion",
                        ["slot"] = slot,
                        ["target"] = null,
                    });
                }
            }

            actions.Add(new Dictionary<string, object?>
            {
                ["type"] = "end_turn",
            });

            var enemyHps = new List<int>();
            foreach (var e in sim.State.Enemies)
            {
                try { enemyHps.Add(sim.State.GetCreature(e).CurrentHp); }
                catch { enemyHps.Add(0); }
            }

            // 玩家持久状态（power 列表）：跨回合状态签名需要（能力牌/力量/敏捷等）
            var playerStatus = new List<Dictionary<string, object?>>();
            try
            {
                foreach (var pw in player.Creature.Powers)
                {
                    if (pw == null)
                        continue;
                    try
                    {
                        playerStatus.Add(new Dictionary<string, object?>
                        {
                            ["id"] = SafeGetText(() => pw.Id.ToString()),
                            ["amount"] = (int)(pw.Amount),
                        });
                    }
                    catch { }
                }
            }
            catch { }

            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["hand"] = handInfo,
                ["actions"] = actions,
                ["energy"] = ps.Energy,
                ["block"] = pc.Block,
                ["hp"] = pc.CurrentHp,
                ["enemy_hps"] = enemyHps,
                ["turn"] = turns,
                ["player_status"] = playerStatus,
            };
        }
        catch (Exception ex)
        {
            return Error($"expand failed: {ex.Message}");
        }
    }

    private static string? BuildEntityId(ICombatState combatState, Creature creature)
    {
        try
        {
            if (!creature.IsAlive)
                return null;
            string baseId = creature.Monster?.Id.Entry ?? "unknown";
            int count = 0;
            foreach (var e in combatState.Enemies)
            {
                if (!e.IsAlive)
                    continue;
                if (ReferenceEquals(e, creature))
                    return $"{baseId}_{count}";
                if (e.Monster?.Id.Entry == baseId)
                    count++;
            }
            return $"{baseId}_{count}";
        }
        catch
        {
            return null;
        }
    }



    private static Dictionary<string, object?> ExecuteVakuuPlay()
    {
        try
        {
            // 直接反射调用 Sts2CombatAI 的 VakuuExecutor.RunPlannedTurn，
            // 与它的 Vakuu Play 按钮 handler 完全等价，但绕开 Godot 按钮事件触发限制。
            // fire-and-forget：不等待异步执行，避免主线程死锁。
            var combatState = CombatManager.Instance?.DebugOnlyGetState();
            if (combatState == null)
                return Error("Not in combat");
            var player = GetLocalPlayer(combatState);
            if (player == null)
                return Error("No local player");

            var asm = AppDomain.CurrentDomain.GetAssemblies()
                .FirstOrDefault(a => a.GetName().Name == "Sts2CombatAI");
            if (asm == null)
                return Error("Sts2CombatAI not loaded");
            var executorType = asm.GetType("Sts2CombatAI.Modes.Vakuu.VakuuExecutor");
            if (executorType == null)
                return Error("VakuuExecutor type not found");
            var method = executorType.GetMethod("RunPlannedTurn",
                System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public
                | System.Reflection.BindingFlags.NonPublic);
            if (method == null)
                return Error("RunPlannedTurn method not found");

            // 构造 BlockingPlayerChoiceContext（反射，避免编译期引用）
            object ctx;
            try
            {
                ctx = System.Activator.CreateInstance(
                    Type.GetType("MegaCrit.Sts2.Core.GameActions.Multiplayer.BlockingPlayerChoiceContext, sts2")
                    ?? throw new Exception("BlockingPlayerChoiceContext type not found"));
            }
            catch (Exception ex)
            {
                return Error($"ctx create failed: {ex.Message}");
            }

            // 参数：player, ctx, relicForVfx=null, maxSteps=13, isPartialTurn=false
            object[] args = { player, ctx, null, 13, false };
            RunOnMainThread(() =>
            {
                try
                {
                    var task = (System.Threading.Tasks.Task)method.Invoke(null, args);
                    // fire-and-forget：不 await
                }
                catch (Exception ex)
                {
                    GD.Print("[STS2 MCP] vakuu_play invoke failed: " + ex);
                }
            });
            return new Dictionary<string, object?>
            {
                ["status"] = "queued",
                ["asm_loaded"] = true,
            };
        }
        catch (Exception ex)
        {
            return Error($"vakuu_play failed: {ex.Message}");
        }
    }


    private static Dictionary<string, object?> ExecuteMapShare()
    {
        try
        {
            // 第二阶段：取图保存 + 归还borrow
            if (_mapSharePending != null)
            {
                var pending = _mapSharePending;
                _mapSharePending = null;
                string path = "";
                string size = "";
                try
                {
                    var img = pending.Vp.GetTexture().GetImage();
                    if (img == null || img.GetWidth() == 0)
                        return Error("Map viewport image is empty (render failed?)");
                    size = $"{img.GetWidth()}x{img.GetHeight()}";
                    string dir = GetScreenshotDir();
                    Directory.CreateDirectory(dir);
                    path = System.IO.Path.Combine(dir, $"map_share_{DateTime.Now:yyyyMMdd_HHmmss}.png");
                    img.SavePng(path);
                }
                catch (System.Exception ex)
                {
                    return Error($"map capture failed: {ex.Message}");
                }
                finally
                {
                    RestoreBorrowed(pending.Borrowed);
                    pending.Vp.QueueFree();
                }
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = path,
                    ["size"] = size
                };
            }

            // 第一阶段：borrow地图容器进离屏viewport（复刻官方CopyMapScreenshot）
            var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
            if (tree?.Root == null)
                return Error("No scene tree");
            var node = FindShareNode(tree.Root);
            if (node == null)
                return Error("Map share button not found (are you on the map screen?)");
            var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                        System.Reflection.BindingFlags.Instance;
            var mapScreenField = node.GetType().GetField("_mapScreen", flags);
            if (mapScreenField == null)
                return Error("_mapScreen field not found");
            var mapScreen = mapScreenField.GetValue(node) as Control;
            if (mapScreen == null)
                return Error("_mapScreen is null");
            var mapContainer = mapScreen.GetType().GetField("_mapContainer", flags)?.GetValue(mapScreen) as Control;
            var mapBg = mapScreen.GetType().GetField("_mapBgContainer", flags)?.GetValue(mapScreen) as Control;
            if (mapContainer == null)
                return Error("_mapContainer is null");
            float w = mapBg != null ? mapBg.Size.X : mapContainer.Size.X;
            float h = mapBg != null ? mapBg.Size.Y : mapContainer.Size.Y;
            if (w <= 10 || h <= 10)
                return Error($"Bad map size {w}x{h}");

            var pending2 = new MapShareBorrow();
            var vp = new SubViewport();
            pending2.Vp = vp;
            vp.Name = "STS2MCP_MapShare";
            vp.Size = new Vector2I((int)w, (int)h);
            vp.RenderTargetUpdateMode = SubViewport.UpdateMode.Once;
            var subParent = new Control();
            pending2.SubParent = subParent;
            vp.AddChild(subParent);
            BorrowNode(mapContainer, subParent, pending2.Borrowed);
            mapScreen.AddChild(vp);
            subParent.Size = mapScreen.Size;
            subParent.Position = mapBg != null ? -mapBg.Position : Vector2.Zero;
            mapContainer.Size = subParent.Size;
            mapContainer.Position = Vector2.Zero;
            _mapSharePending = pending2;
            return new Dictionary<string, object?>
            {
                ["status"] = "pending",
                ["message"] = "Map borrow started. Call map_share again in ~1s to capture.",
                ["w"] = w,
                ["h"] = h
            };
        }
        catch (System.Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] map_share failed: {ex}");
            return Error($"map_share failed: {ex.Message}");
        }
    }

    private static Dictionary<string, object?> ExecuteDebugMapScreen()
    {
        try
        {
            var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
            if (tree?.Root == null)
                return Error("No scene tree");
            var node = FindShareNode(tree.Root);
            if (node == null)
                return Error("Share node not found (are you on the map screen?)");
            var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                        System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static |
                        System.Reflection.BindingFlags.DeclaredOnly;
            var sb = new System.Text.StringBuilder();
            var mapScreenField = node.GetType().GetField("_mapScreen", flags);
            if (mapScreenField != null)
            {
                var mapScreen = mapScreenField.GetValue(node);
                if (mapScreen != null)
                {
                    sb.AppendLine("MAPSCREEN TYPE: " + mapScreen.GetType().FullName);
                    foreach (var m in mapScreen.GetType().GetMethods(flags))
                        sb.AppendLine("MS M: " + m.Name);
                    foreach (var f in mapScreen.GetType().GetFields(flags))
                        sb.AppendLine("MS F: " + f.Name + " : " + (f.FieldType.Name ?? ""));
                    foreach (var p in mapScreen.GetType().GetProperties(flags))
                        sb.AppendLine("MS P: " + p.Name + " : " + (p.PropertyType.Name ?? ""));
                }
            }
            // 场景树里所有SubViewport
            var viewports = new List<string>();
            CollectSubViewports(tree.Root, viewports, 0);
            sb.AppendLine("VIEWPORTS:");
            foreach (var v in viewports)
                sb.AppendLine("  " + v);
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["debug"] = sb.ToString()
            };
        }
        catch (System.Exception ex)
        {
            return Error($"debug_map_screen failed: {ex}");
        }
    }

    private static void CollectSubViewports(Godot.Node node, List<string> result, int depth)
    {
        try
        {
            if (node is SubViewport vp)
            {
                var tex = vp.GetTexture();
                result.Add($"{node.GetPath()} size={vp.Size} tex={(tex != null ? tex.GetWidth() + "x" + tex.GetHeight() : "null")}");
            }
            if (depth > 12)
                return;
            foreach (var child in node.GetChildren())
                CollectSubViewports(child, result, depth + 1);
        }
        catch
        {
        }
    }

    private static SubViewport? _mapRenderVp = null;

    private static Dictionary<string, object?> ExecuteMapShareMethod()
    {
        try
        {
            var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
            if (tree?.Root == null)
                return Error("No scene tree");
            var node = FindShareNode(tree.Root);
            if (node == null)
                return Error("Share node not found (are you on the map screen?)");
            var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                        System.Reflection.BindingFlags.Instance;
            var sb = new System.Text.StringBuilder();
            // 反射调用 CopyMapScreenshot（按钮自身的截图逻辑）
            var copyMethod = node.GetType().GetMethod("CopyMapScreenshot", flags);
            if (copyMethod != null)
            {
                sb.AppendLine("CopyMapScreenshot params: " + string.Join(",", Array.ConvertAll(
                    copyMethod.GetParameters(), p => p.ParameterType.Name + " " + p.Name)));
                try
                {
                    var result = copyMethod.Invoke(node, null);
                    sb.AppendLine("Invoked CopyMapScreenshot -> " + (result ?? "null"));
                }
                catch (System.Exception ex)
                {
                    sb.AppendLine("CopyMapScreenshot threw: " + ex.InnerException?.Message ?? ex.Message);
                }
            }
            else
            {
                sb.AppendLine("CopyMapScreenshot not found");
            }
            // 读剪贴板图像
            try
            {
                var img = DisplayServer.ClipboardGetImage();
                sb.AppendLine("Clipboard image: " + (img != null ? $"{img.GetWidth()}x{img.GetHeight()}" : "null"));
                if (img != null && img.GetWidth() > 0)
                {
                    string dir = GetScreenshotDir();
                    Directory.CreateDirectory(dir);
                    string path = System.IO.Path.Combine(dir, $"map_clip_{DateTime.Now:yyyyMMdd_HHmmss}.png");
                    img.SavePng(path);
                    sb.AppendLine("Saved: " + path);
                }
            }
            catch (System.Exception ex)
            {
                sb.AppendLine("Clipboard read threw: " + ex.Message);
            }
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["debug"] = sb.ToString()
            };
        }
        catch (System.Exception ex)
        {
            return Error($"map_share_method failed: {ex}");
        }
    }

    /// <summary>
    /// 解析截图输出目录：优先读取环境变量 STS2_MCP_SCREENSHOT_DIR，未设置时回退到系统临时目录。
    /// </summary>
    private static string GetScreenshotDir()
    {
        var configured = System.Environment.GetEnvironmentVariable("STS2_MCP_SCREENSHOT_DIR");
        if (!string.IsNullOrWhiteSpace(configured))
            return configured;
        return System.IO.Path.Combine(System.IO.Path.GetTempPath(), "STS2_MCP", "screenshots");
    }

    private static Dictionary<string, object?> ExecuteMapRender()
    {
        try
        {
            // 第二阶段：上次创建的viewport已渲染完，取图保存
            if (_mapRenderVp != null)
            {
                var img = _mapRenderVp.GetTexture().GetImage();
                var vp2 = _mapRenderVp;
                _mapRenderVp = null;
                vp2.QueueFree();
                if (img == null || img.GetWidth() == 0)
                    return Error("Viewport image is empty (render failed?)");
                string dir = GetScreenshotDir();
                Directory.CreateDirectory(dir);
                string path = System.IO.Path.Combine(dir, $"map_render_{DateTime.Now:yyyyMMdd_HHmmss}.png");
                img.SavePng(path);
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = path,
                    ["size"] = $"{img.GetWidth()}x{img.GetHeight()}"
                };
            }

            // 第一阶段：创建离屏viewport渲染整张地图（不阻塞主线程，等游戏跑几帧后再取图）
            var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
            if (tree?.Root == null)
                return Error("No scene tree");
            var node = FindShareNode(tree.Root);
            if (node == null)
                return Error("Share node not found (are you on the map screen?)");
            var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                        System.Reflection.BindingFlags.Instance;
            var mapScreenField = node.GetType().GetField("_mapScreen", flags);
            if (mapScreenField == null)
                return Error("_mapScreen field not found");
            var mapScreen = mapScreenField.GetValue(node);
            if (mapScreen == null)
                return Error("_mapScreen is null");
            var mapContainerField = mapScreen.GetType().GetField("_mapContainer", flags);
            var mapContainer = mapContainerField?.GetValue(mapScreen) as Control;
            if (mapContainer == null)
                return Error("_mapContainer is null");
            var bgField = mapScreen.GetType().GetField("_mapBgContainer", flags);
            Control? bgContainer = bgField?.GetValue(mapScreen) as Control;
            // 全图尺寸：官方用 _mapBgContainer.Size（背景即全图尺寸），拿不到再退回容器
            float w = 0, h = 0;
            if (bgContainer != null && bgContainer.Size.X > 10 && bgContainer.Size.Y > 10)
            {
                w = bgContainer.Size.X;
                h = bgContainer.Size.Y;
            }
            else
            {
                try
                {
                    var wF = mapScreen.GetType().GetField("_totalWidth", flags);
                    var hF = mapScreen.GetType().GetField("_totalHeight", flags);
                    if (wF != null && hF != null)
                    {
                        w = (float)(wF.GetValue(mapScreen) ?? 0f);
                        h = (float)(hF.GetValue(mapScreen) ?? 0f);
                    }
                }
                catch { }
            }
            if (w <= 10 || h <= 10)
            {
                w = mapContainer.Size.X;
                h = mapContainer.Size.Y;
            }
            if (w <= 10 || h <= 10)
                return Error($"Bad map size {w}x{h}");

            var vp = new SubViewport();
            vp.Name = "STS2MCP_MapRender";
            vp.Size = new Vector2I((int)w, (int)h);
            vp.RenderTargetUpdateMode = SubViewport.UpdateMode.Always;
            vp.TransparentBg = true;
            tree.Root.AddChild(vp);
            try
            {
                var mapCopy = (Control)mapContainer.Duplicate(15);
                mapCopy.Position = Vector2.Zero;
                vp.AddChild(mapCopy);
            }
            catch (System.Exception ex2)
            {
                vp.QueueFree();
                return Error($"duplicate failed: {ex2.Message}");
            }
            _mapRenderVp = vp;
            return new Dictionary<string, object?>
            {
                ["status"] = "pending",
                ["message"] = "Map render started. Wait ~1s then call map_render again to retrieve the image.",
                ["w"] = w,
                ["h"] = h,
                ["bg"] = bgContainer != null ? $"{bgContainer.Size.X}x{bgContainer.Size.Y}" : "null",
                ["container"] = $"{mapContainer.Size.X}x{mapContainer.Size.Y}"
            };
        }
        catch (System.Exception ex)
        {
            return Error($"map_render failed: {ex}");
        }
    }

    private static Dictionary<string, object?> ExecuteDebugShare()
    {
        try
        {
            var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
            if (tree?.Root == null)
                return Error("No scene tree");
            var node = FindShareNode(tree.Root);
            if (node == null)
                return Error("share node not found");
            var sb = new System.Text.StringBuilder();
            sb.AppendLine("TYPE: " + node.GetType().FullName);
            sb.AppendLine("NAME: " + node.Name);
            sb.AppendLine("BASE: " + node.GetType().BaseType?.FullName);
            var flags = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic |
                        System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static |
                        System.Reflection.BindingFlags.DeclaredOnly;
            foreach (var m in node.GetType().GetMethods(flags))
                sb.AppendLine("M: " + m.Name);
            foreach (var f in node.GetType().GetFields(flags))
                sb.AppendLine("F: " + f.Name + " : " + (f.FieldType.Name ?? ""));
            foreach (var p in node.GetType().GetProperties(flags))
                sb.AppendLine("P: " + p.Name + " : " + (p.PropertyType.Name ?? ""));
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["debug"] = sb.ToString()
            };
        }
        catch (System.Exception ex)
        {
            return Error($"debug_share failed: {ex}");
        }
    }

    private static Godot.Node? FindShareNode(Godot.Node node)
    {
        try
        {
            var typeName = node.GetType().Name;
            var nodeName = node.Name.ToString();
            if ((typeName.Contains("Share") || nodeName.Contains("share", System.StringComparison.OrdinalIgnoreCase))
                && (node is Godot.Button || node is NClickableControl))
                return node;
        }
        catch
        {
            return null;
        }
        foreach (var child in node.GetChildren())
        {
            var found = FindShareNode(child);
            if (found != null)
                return found;
        }
        return null;
    }

    private static NProceedButton? FindCrystalSphereProceedButton(NCrystalSphereScreen screen)
    {
        var namedButton = screen.GetNodeOrNull<NProceedButton>("%ProceedButton");
        if (IsControlVisibleOrActionable(namedButton))
            return namedButton;

        return FindAll<NProceedButton>(screen)
            .FirstOrDefault(IsControlVisibleOrActionable);
    }

    private static Creature? ResolveTarget(ICombatState combatState, string entityId)
    {
        // Try to match by entity_id pattern: "model_entry_N"
        // First try matching by combat_id if it's a pure number
        if (uint.TryParse(entityId, out uint combatId))
            return combatState.GetCreature(combatId);

        // Match by entity_id pattern (e.g., "jaw_worm_0")
        // We rebuild the entity IDs the same way as BuildEnemyState
        var entityCounts = new Dictionary<string, int>();
        foreach (var creature in combatState.Enemies)
        {
            if (!creature.IsAlive) continue;
            string baseId = creature.Monster?.Id.Entry ?? "unknown";
            if (!entityCounts.TryGetValue(baseId, out int count))
                count = 0;
            entityCounts[baseId] = count + 1;
            string generatedId = $"{baseId}_{count}";

            if (generatedId == entityId)
                return creature;
        }

        return null;
    }

    internal static Dictionary<string, object?> ExecuteMenuSelect(string option, string? seed = null)
    {
        option = option.Trim();

        if (string.IsNullOrEmpty(option))
            return Error("Missing menu option");

        var tree = (Engine.GetMainLoop()) as SceneTree;
        if (tree?.Root == null)
            return Error("Cannot access scene tree");

        // Game over screen. Prefer the active overlay stack entry so hidden or
        // preloaded game-over nodes cannot hijack normal menu navigation.
        var gameOver = NOverlayStack.Instance?.Peek() as NGameOverScreen;
        gameOver ??= FindAll<NGameOverScreen>(tree.Root).FirstOrDefault(IsNodeVisible);
        if (gameOver != null)
        {
            if (string.Equals(option, "continue", System.StringComparison.OrdinalIgnoreCase))
                return Error("Game-over option 'continue' is not actionable. Use: main_menu");

            if (!string.Equals(option, "main_menu", System.StringComparison.OrdinalIgnoreCase))
                return Error($"Unknown game over option: {option}. Use: main_menu");

            var result = ClickMenuButtonField(gameOver, "_mainMenuButton", "Returning to main menu");
            if ((string?)result["status"] == "ok")
                return result;

            var returnMethod = gameOver.GetType().GetMethod(
                "ReturnToMainMenu",
                System.Reflection.BindingFlags.Public |
                System.Reflection.BindingFlags.NonPublic |
                System.Reflection.BindingFlags.Instance);
            if (returnMethod != null)
            {
                returnMethod.Invoke(gameOver, null);
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Returning to main menu" };
            }

            return Error("Game-over main_menu option is not available");
        }

        // Tutorial/FTUE popup - "Enable Tutorials?" dialog
        var tutorialFtue = FindVisibleAcceptTutorialsFtue(tree.Root);
        if (tutorialFtue != null && IsFtueNodeActive(tutorialFtue))
        {
            if (!string.Equals(option, "yes", System.StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(option, "no", System.StringComparison.OrdinalIgnoreCase))
            {
                return Error($"Unknown tutorial prompt option: {option}. Use: yes, no");
            }

            var popup = tutorialFtue.GetType().GetField("_verticalPopup", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(tutorialFtue);
            if (popup != null)
            {
                var isYes = string.Equals(option, "yes", System.StringComparison.OrdinalIgnoreCase);
                var btnField = isYes ? "<YesButton>k__BackingField" : "<NoButton>k__BackingField";
                var btn = popup.GetType().GetField(btnField, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(popup);
                if (btn is NClickableControl clickable &&
                    IsPopupButtonActionable(clickable))
                {
                    clickable.ForceClick();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = $"Tutorials: {(isYes ? "enabled" : "disabled")}" };
                }
            }
            return Error("Tutorial popup visible but buttons not accessible");
        }

        // Any other FTUE/tutorial popup with a confirm button.
        var ftue = FindVisibleGenericFtue(tree.Root);
        if (ftue != null)
        {
            if (!string.Equals(option, "advance", System.StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(option, "proceed", System.StringComparison.OrdinalIgnoreCase))
            {
                return Error($"Unknown tutorial option: {option}. Use: advance, proceed");
            }

            var ftueClickable = FindFtueAdvanceButton(ftue);
            if (ftueClickable != null)
            {
                ftueClickable.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Dismissed tutorial popup" };
            }

            return Error("Tutorial popup visible but no actionable advance/proceed control is available; retry after the next state poll");
        }

        // Generic blocking menu popups, such as the first-run warning that appears
        // over character select on fresh profiles.
        var verticalPopup = FindVisibleVerticalPopup(tree.Root);
        if (verticalPopup != null)
            return ExecutePopupOption(GetPopupOptions(verticalPopup), option);

        var popupButtonOptions = GetVisiblePopupButtonOptions(tree.Root);
        if (popupButtonOptions.Count > 0)
            return ExecutePopupOption(popupButtonOptions, option);

        // Timeline screen - advance through epoch reveals.
        var timelineScreen = FindFirst<NTimelineScreen>(tree.Root);
        if (timelineScreen != null && IsNodeVisible(timelineScreen))
        {
            if (string.Equals(option, "advance", System.StringComparison.OrdinalIgnoreCase) ||
                string.Equals(option, "proceed", System.StringComparison.OrdinalIgnoreCase))
            {
                // Check for timeline tutorial screen (first-time "Proceed" button).
                var tutorial = FindFirst<NTimelineTutorial>(tree.Root);
                if (tutorial != null && IsNodeVisible(tutorial))
                {
                    var ackBtn = tutorial.GetType().GetField("_acknowledgeButton", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(tutorial);
                    if (ackBtn is NClickableControl ackClickable &&
                        ackClickable.IsEnabled &&
                        IsNodeVisible(ackClickable))
                    {
                        ackClickable.ForceClick();
                        return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Clicked tutorial proceed button" };
                    }
                }

                // Check for confirm button
                var confirmBtn = FindFirst<NConfirmButton>(tree.Root);
                if (confirmBtn != null && IsNodeVisible(confirmBtn) && confirmBtn.IsEnabled)
                {
                    confirmBtn.ForceClick();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Clicked confirm button" };
                }

                // Check for any clickable proceed button
                var proceedBtn = FindFirst<NProceedButton>(tree.Root);
                if (proceedBtn != null && IsNodeVisible(proceedBtn) && proceedBtn.IsEnabled)
                {
                    proceedBtn.ForceClick();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Clicked proceed button" };
                }

                // Check for inspect screen (epoch detail view) - close it.
                var inspectScreen = FindFirst<NEpochInspectScreen>(tree.Root);
                if (inspectScreen != null && IsNodeVisible(inspectScreen))
                {
                    var closeBtn = inspectScreen.GetType().GetField("_closeButton", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(inspectScreen);
                    if (closeBtn is NClickableControl closeClickable &&
                        closeClickable.IsEnabled &&
                        IsNodeVisible(closeClickable))
                    {
                        closeClickable.ForceClick();
                        return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Closed epoch inspect screen" };
                    }
                    inspectScreen.Close();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Closed epoch inspect screen" };
                }

                // Check for queued unlock screens.
                var queuedUnlockResult = TryHandleQueuedTimelineUnlock(timelineScreen);
                if (queuedUnlockResult != null)
                    return queuedUnlockResult;

                var unrevealedEpochs = GetProgressEpochIdsByState("Obtained", "ObtainedNoSlot");
                if (unrevealedEpochs.Count > 0)
                    return new Dictionary<string, object?>
                    {
                        ["status"] = "ok",
                        ["message"] = "Epoch unlocks are obtained but not revealed; not forcing timeline reveal from automation",
                        ["pending_epoch_ids"] = unrevealedEpochs,
                        ["manual_action_required"] = true,
                        ["done"] = true
                    };

                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "No more epochs to advance", ["done"] = true };
            }
            else if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
            {
                // Try NBackButton directly on NTimelineScreen
                var backBtn = timelineScreen.GetType().GetField("_backButton", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(timelineScreen);
                if (backBtn is NClickableControl backClickable)
                {
                    if (backClickable.IsEnabled)
                    {
                        backClickable.ForceClick();
                        return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Going back from timeline" };
                    }
                }
                // Try the submenu stack
                var stack = timelineScreen.GetType().GetField("_stack", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)?.GetValue(timelineScreen);
                if (stack != null)
                {
                    var popMethod = stack.GetType().GetMethod("Pop");
                    popMethod?.Invoke(stack, null);
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Popped timeline from stack" };
                }
                return Error("Back button not available on timeline");
            }
            return Error($"Unknown timeline option: {option}. Use: advance, back");
        }

        // Multiplayer Join Friend screen — friend list, refresh, back, or join_<index>/<player_id>.
        var joinScreen = FindFirst<NJoinFriendScreen>(tree.Root);
        if (joinScreen != null && IsNodeVisible(joinScreen))
        {
            return ExecuteJoinScreenMenuOption(joinScreen, option);
        }

        // Multiplayer Load Game lobby — confirm/embark/unready/back to resume saved MP run.
        var loadLobby = FindFirst<NMultiplayerLoadGameScreen>(tree.Root);
        if (loadLobby != null && IsNodeVisible(loadLobby))
        {
            return ExecuteLoadLobbyMenuOption(loadLobby, option);
        }

        var blitz = FindFirst<MegaCrit.Sts2.Core.Nodes.Screens.Blitz.NBlitzScreen>(tree.Root);
        if (blitz != null && IsNodeVisible(blitz)) return ExecuteGameModeMenuOption(blitz, option, seed);
        var dread = FindFirst<MegaCrit.Sts2.Core.Nodes.Screens.Dread.NDreadScreen>(tree.Root);
        if (dread != null && IsNodeVisible(dread)) return ExecuteGameModeMenuOption(dread, option, seed);

        var customRun = FindFirst<NCustomRunScreen>(tree.Root);
        if (customRun != null && IsNodeVisible(customRun))
        {
            return ExecuteCustomRunMenuOption(customRun, option, seed);
        }

        // Character select can outlive or be mounted separately from NMainMenu,
        // so handle it before main-menu-specific routing.
        var charSelect = FindFirst<NCharacterSelectScreen>(tree.Root);
        if (charSelect != null && IsNodeVisible(charSelect))
        {
            return ExecuteCharacterSelectMenuOption(charSelect, option, seed);
        }

        var profileScreen = FindFirst<NProfileScreen>(tree.Root);
        if (profileScreen != null && IsNodeVisible(profileScreen))
        {
            return ExecuteProfileSelectMenuOption(profileScreen, option);
        }

        // Main menu — click a menu button
        var mainMenu = FindFirst<NMainMenu>(tree.Root);
        if (mainMenu != null)
        {
            // Check if we're on singleplayer submenu
            var spSubmenu = FindFirst<NSingleplayerSubmenu>(tree.Root);
            if (spSubmenu != null && IsNodeVisible(spSubmenu))
            {
                if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
                {
                    return ClickMenuButtonField(spSubmenu, "_backButton", "Going back", "Back button is not available");
                }

                var fieldName = option.ToLowerInvariant() switch
                {
                    "standard" => "_standardButton",
                    "daily" => "_dailyButton",
                    "custom" => "_customButton",
                    "blitz" => "_blitzButton",
                    "dread" => "_dreadButton",
                    _ => null
                };
                if (fieldName == null)
                    return Error($"Unknown singleplayer option: {option}. Use: standard, daily, custom, back");

                return ClickMenuButtonField(spSubmenu, fieldName, $"Selected {option}", $"Option '{option}' is not available (locked)");
            }

            // Check if we're on multiplayer host submenu
            var mpHostSubmenu = FindFirst<NMultiplayerHostSubmenu>(tree.Root);
            if (mpHostSubmenu != null && IsNodeVisible(mpHostSubmenu))
            {
                if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
                {
                    return ClickMenuButtonField(mpHostSubmenu, "_backButton", "Going back", "Back button is not available");
                }

                var fieldName = option.ToLowerInvariant() switch
                {
                    "standard" => "_standardButton",
                    "daily" => "_dailyButton",
                    "custom" => "_customButton",
                    "blitz" => "_blitzButton",
                    "dread" => "_dreadButton",
                    _ => null
                };
                if (fieldName == null)
                    return Error($"Unknown multiplayer host option: {option}. Use: standard, daily, custom, back");

                return ClickMenuButtonField(mpHostSubmenu, fieldName, $"Selected {option}", $"Option '{option}' is not available (locked)");
            }

            // Check if we're on multiplayer submenu
            var mpSubmenu = FindFirst<NMultiplayerSubmenu>(tree.Root);
            if (mpSubmenu != null && IsNodeVisible(mpSubmenu))
            {
                if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
                {
                    return ClickMenuButtonField(mpSubmenu, "_backButton", "Going back", "Back button is not available");
                }

                var fieldName = option.ToLowerInvariant() switch
                {
                    "host" => "_hostButton",
                    "join" => "_joinButton",
                    "load" => "_loadButton",
                    "abandon" => "_abandonButton",
                    _ => null
                };
                if (fieldName == null)
                    return Error($"Unknown multiplayer option: {option}. Use: host, join, load, abandon, back");

                return ClickMenuButtonField(mpSubmenu, fieldName, $"Selected {option}", $"Option '{option}' is not available");
            }

            if (string.Equals(option, "back", StringComparison.OrdinalIgnoreCase) && !RunManager.Instance.IsInProgress)
            {
                var stack = FindAll<NSubmenuStack>(tree.Root).FirstOrDefault(candidate => candidate.Peek() is { } top && IsNodeVisible(top));
                if (stack != null)
                {
                    stack.Pop();
                    return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Returned from submenu" };
                }
            }

            // Main menu buttons
            var normalizedMainMenuOption = option.ToLowerInvariant();
            if (normalizedMainMenuOption == "timeline")
            {
                var unrevealedEpochs = GetProgressEpochIdsByState("Obtained", "ObtainedNoSlot");
                if (unrevealedEpochs.Count > 0)
                    return TimelineUnlocksNeedManualReveal(unrevealedEpochs);
            }

            var menuFieldName = normalizedMainMenuOption switch
            {
                "singleplayer" => "_singleplayerButton",
                "multiplayer" => "_multiplayerButton",
                "compendium" => "_compendiumButton",
                "timeline" => "_timelineButton",
                "settings" => "_settingsButton",
                "continue" => "_continueButton",
                "abandon_run" => "_abandonRunButton",
                "quit" => "_quitButton",
                _ => null
            };
            if (menuFieldName == null)
                return Error($"Unknown menu option: {option}");

            return ClickMenuButtonField(mainMenu, menuFieldName, $"Selected {option}", $"Option '{option}' is not available");
        }

        return Error("Not on a menu screen");
    }

    private static Dictionary<string, object?> TimelineUnlocksNeedManualReveal(List<string> unrevealedEpochs)
    {
        return new Dictionary<string, object?>
        {
            ["status"] = "error",
            ["error"] = "Timeline has obtained epochs that still need to be revealed manually; not opening Timeline because this game state logs invalid unlock-state errors when entered through automation",
            ["pending_epoch_ids"] = unrevealedEpochs,
            ["manual_action_required"] = true
        };
    }

    private static Dictionary<string, object?> ExecutePopupOption(
        List<(string Name, NClickableControl Button)> options,
        string option)
    {
        foreach (var candidate in options)
        {
            if (!string.Equals(candidate.Name, option, System.StringComparison.OrdinalIgnoreCase))
                continue;

            if (!IsPopupButtonActionable(candidate.Button))
                return Error($"Popup option '{candidate.Name}' is disabled");

            candidate.Button.ForceClick();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Selected popup option: {candidate.Name}"
            };
        }

        return Error($"Popup option '{option}' is not actionable. Use: {string.Join(", ", options.Select(candidate => candidate.Name))}");
    }

    private static Dictionary<string, object?> ExecuteProfileSelectMenuOption(
        NProfileScreen profileScreen,
        string option)
    {
        if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
        {
            var backBtn = GetInstanceFieldValue(profileScreen, "_backButton")
                ?? FindFirst<NBackButton>(profileScreen);
            if (backBtn is NClickableControl backClickable &&
                backClickable.IsEnabled &&
                IsNodeVisible(backClickable))
            {
                backClickable.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Going back from profile select" };
            }
            return Error("Back button not available on profile select");
        }

        var normalized = option.ToLowerInvariant();
        if (normalized.StartsWith("profile_", System.StringComparison.Ordinal))
            normalized = normalized["profile_".Length..];
        else if (normalized.StartsWith("slot_", System.StringComparison.Ordinal))
            normalized = normalized["slot_".Length..];

        if (int.TryParse(normalized, out var profileId))
            return ExecuteProfileAction("switch", profileId);

        return Error($"Unknown profile select option: {option}. Use: profile_1, profile_2, profile_3, back");
    }

    private static Dictionary<string, object?> ExecuteJoinScreenMenuOption(
        NJoinFriendScreen joinScreen,
        string option)
    {
        var normalized = option.ToLowerInvariant();

        if (normalized == "back")
        {
            return ClickMenuButtonField(joinScreen, "_backButton", "Going back from join screen", "Back button is not available");
        }

        if (normalized == "refresh")
        {
            var refreshBtn = GetInstanceFieldValue(joinScreen, "_refreshButton") as NClickableControl;
            if (refreshBtn != null && refreshBtn.IsEnabled && IsNodeVisible(refreshBtn))
            {
                refreshBtn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Refreshing friend list" };
            }
            return Error("Refresh button not available");
        }

        // join_<index> or join_<player_id>
        if (normalized.StartsWith("join_", System.StringComparison.Ordinal))
        {
            var key = normalized["join_".Length..];
            var buttonContainer = GetInstanceFieldValue(joinScreen, "_buttonContainer") as Control;
            if (buttonContainer == null)
                return Error("Friend list container not available");

            // Build the in-order friend list once
            var friendButtons = new List<NJoinFriendButton>();
            foreach (var child in buttonContainer.GetChildren())
            {
                if (child is NJoinFriendButton fbtn)
                    friendButtons.Add(fbtn);
            }

            if (friendButtons.Count == 0)
                return Error("No friends with open lobbies. Use 'refresh' to retry.");

            // Try as index first
            if (int.TryParse(key, out int idx))
            {
                if (idx < 0 || idx >= friendButtons.Count)
                    return Error($"Friend index {idx} out of range (0..{friendButtons.Count - 1})");
                if (!friendButtons[idx].IsEnabled)
                    return Error($"Friend at index {idx} is not joinable right now");
                friendButtons[idx].ForceClick();
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = $"Joining friend at index {idx}"
                };
            }

            // Otherwise treat as ulong player id
            if (ulong.TryParse(key, out ulong playerId))
            {
                var match = friendButtons.FirstOrDefault(b => b.PlayerId == playerId);
                if (match == null)
                    return Error($"No friend with player_id {playerId} in current list. Available indices: 0..{friendButtons.Count - 1}");
                if (!match.IsEnabled)
                    return Error($"Friend {playerId} is not joinable right now");
                match.ForceClick();
                return new Dictionary<string, object?>
                {
                    ["status"] = "ok",
                    ["message"] = $"Joining friend {playerId}"
                };
            }

            return Error($"Unknown join target: '{key}'. Use join_<index> (e.g. join_0) or join_<player_id>.");
        }

        return Error($"Unknown join screen option: {option}. Use: refresh, back, join_<index>, join_<player_id>");
    }

    private static Dictionary<string, object?> ExecuteLoadLobbyMenuOption(
        NMultiplayerLoadGameScreen loadLobby,
        string option)
    {
        var normalized = option.ToLowerInvariant();

        if (normalized == "confirm" || normalized == "embark" || normalized == "ready")
        {
            var confirmBtn = GetInstanceFieldValue(loadLobby, "_confirmButton") as NClickableControl;
            if (confirmBtn != null && confirmBtn.IsEnabled && IsNodeVisible(confirmBtn))
            {
                confirmBtn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Readied up to load saved MP run" };
            }
            return Error("Confirm button not available — already ready, or lobby not yet initialized");
        }

        if (normalized == "unready")
        {
            var unreadyBtn = GetInstanceFieldValue(loadLobby, "_unreadyButton") as NClickableControl;
            if (unreadyBtn != null && unreadyBtn.IsEnabled && IsNodeVisible(unreadyBtn))
            {
                unreadyBtn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Retracted ready vote" };
            }
            return Error("Unready button not available — you have not confirmed yet");
        }

        if (normalized == "back")
        {
            return ClickMenuButtonField(loadLobby, "_backButton", "Going back from load lobby", "Back button is not available");
        }

        return Error($"Unknown load lobby option: {option}. Use: confirm, embark, unready, back");
    }

    private static Dictionary<string, object?> ExecuteCharacterSelectMenuOption(
        NCharacterSelectScreen charSelect,
        string option,
        string? seed)
    {
        if (string.Equals(option, "back", System.StringComparison.OrdinalIgnoreCase))
        {
            // _backButton leaves the lobby (and disconnects in MP). _unreadyButton is a
            // separate control that only becomes enabled after the player has hit
            // confirm/embark in MP — it retracts the ready vote without leaving. Surface
            // them as distinct options so callers can pick deliberately. Fall back to
            // unready when only it is actionable so older callers don't get stuck.
            var backBtn = GetInstanceFieldValue(charSelect, "_backButton") as NClickableControl;
            if (backBtn != null && backBtn.IsEnabled && IsControlVisibleOrActionable(backBtn))
            {
                backBtn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Going back" };
            }
            var unreadyFallback = GetInstanceFieldValue(charSelect, "_unreadyButton") as NClickableControl;
            if (unreadyFallback != null && unreadyFallback.IsEnabled && IsControlVisibleOrActionable(unreadyFallback))
            {
                unreadyFallback.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Retracted ready vote (back fell through to unready)" };
            }
            return Error("Back button not available");
        }

        if (string.Equals(option, "unready", System.StringComparison.OrdinalIgnoreCase))
        {
            var unreadyBtn = GetInstanceFieldValue(charSelect, "_unreadyButton") as NClickableControl;
            if (unreadyBtn != null && unreadyBtn.IsEnabled && IsControlVisibleOrActionable(unreadyBtn))
            {
                unreadyBtn.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Retracted ready vote" };
            }
            return Error("Unready button not available — you have not confirmed yet");
        }

        if (string.Equals(option, "confirm", System.StringComparison.OrdinalIgnoreCase) ||
            string.Equals(option, "embark", System.StringComparison.OrdinalIgnoreCase))
        {
            if (!string.IsNullOrWhiteSpace(seed))
            {
                seed = seed.Trim();
                if (charSelect.Lobby == null)
                {
                    return Error("Seeded embark is not supported for standard singleplayer from this API. Seed was not applied and the run was not started.");
                }

                try
                {
                    charSelect.Lobby.SetSeed(seed);
                }
                catch (System.Exception ex)
                {
                    return Error($"Seeded embark failed before starting the run: {ex.Message}");
                }
            }

            var embarkBtn = GetInstanceFieldValue(charSelect, "_embarkButton");
            if (embarkBtn is NClickableControl embarkClickable && embarkClickable.IsEnabled)
            {
                var msg = string.IsNullOrEmpty(seed) ? "Embarking on run" : $"Embarking on run (seed: {seed})";
                embarkClickable.ForceClick();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = msg };
            }
            return Error("Embark button not available — select a character first");
        }

        var buttons = FindAll<NCharacterSelectButton>(charSelect);
        foreach (var btn in buttons)
        {
            if (btn.Character != null && (
                string.Equals(btn.Character.Id.Entry, option, System.StringComparison.OrdinalIgnoreCase) ||
                string.Equals(SafeGetText(() => btn.Character.Title), option, System.StringComparison.OrdinalIgnoreCase)))
            {
                if (btn.IsLocked)
                    return Error($"Character '{option}' is locked");
                btn.Select();
                return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = $"Selected {SafeGetText(() => btn.Character.Title)}. Use 'confirm' to embark." };
            }
        }
        return Error($"Character '{option}' not found. Available: {string.Join(", ", buttons.Where(b => !b.IsLocked).Select(b => b.Character?.Id.Entry))}");
    }

    private static Dictionary<string, object?> ExecuteCustomRunMenuOption(
        NCustomRunScreen customRun,
        string option,
        string? seed)
    {
        if (option.StartsWith("game_mode_", StringComparison.Ordinal))
        {
            var dropdown = FindFirst<MegaCrit.Sts2.Core.Nodes.Screens.CustomRun.NCustomGameModeDropdown>(customRun);
            var choice = FindAll<MegaCrit.Sts2.Core.Nodes.Screens.CustomRun.NCustomGameModeDropdownItem>(customRun)
                .FirstOrDefault(item => "game_mode_" + item.GameMode.ToString().ToLowerInvariant() == option);
            if (dropdown == null || choice == null || !dropdown.IsEnabled) return Error("Custom game mode is unavailable or locked");
            dropdown.SetSelectedGameMode(choice.GameMode);
            return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Custom game mode selected" };
        }

        var normalized = option.Trim();
        if (seed is not null &&
            !string.Equals(normalized, "confirm", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(normalized, "embark", StringComparison.OrdinalIgnoreCase))
        {
            return Error("A seed can only be supplied with confirm/embark on the custom run screen");
        }

        if (string.Equals(normalized, "back", StringComparison.OrdinalIgnoreCase))
        {
            return ClickMenuButtonField(customRun, "_backButton", "Going back from custom run", "Back button is not available");
        }

        if (string.Equals(normalized, "confirm", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(normalized, "embark", StringComparison.OrdinalIgnoreCase))
        {
            var confirmButton = GetInstanceFieldValue(customRun, "_confirmButton") as NClickableControl;
            if (confirmButton == null || !confirmButton.IsEnabled || !IsControlVisibleOrActionable(confirmButton))
            {
                return Error("Custom run confirm button is not available — select a character first");
            }

            if (seed is not null)
            {
                seed = seed.Trim();
                if (seed.Length == 0)
                {
                    return Error("Custom run seed cannot be empty; the run was not started");
                }

                try
                {
                    var lobby = customRun.Lobby;
                    if (lobby == null)
                    {
                        return Error("Custom run lobby is not initialized; seed was not applied and the run was not started");
                    }

                    var seedInput = GetInstanceFieldValue(customRun, "_seedInput") as LineEdit;
                    if (seedInput == null)
                    {
                        return Error("Custom run seed input is not available; the run was not started");
                    }

                    // In singleplayer, Lobby.SetSeed updates the lobby but the game's
                    // SeedChanged callback does not write the value back to this control.
                    seedInput.Text = seed;
                    lobby.SetSeed(seed);
                    if (!string.Equals(lobby.Seed, seed, StringComparison.Ordinal) ||
                        !string.Equals(seedInput.Text, seed, StringComparison.Ordinal))
                    {
                        return Error("Custom run seed input did not confirm the requested seed; the run was not started");
                    }
                }
                catch (Exception ex)
                {
                    return Error($"Custom run seed input failed before starting the run: {ex.Message}");
                }
            }

            confirmButton.ForceClick();
            var message = seed is null ? "Starting custom run" : $"Starting custom run (seed: {seed})";
            return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = message };
        }

        foreach (var button in FindAll<NCharacterSelectButton>(customRun))
        {
            if (button.Character == null ||
                (!string.Equals(button.Character.Id.Entry, normalized, StringComparison.OrdinalIgnoreCase) &&
                 !string.Equals(SafeGetText(() => button.Character.Title), normalized, StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            if (button.IsLocked)
            {
                return Error($"Character '{option}' is locked");
            }
            if (!IsControlVisibleOrActionable(button))
            {
                return Error($"Character '{option}' is not available on the custom run screen");
            }

            button.Select();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Selected {SafeGetText(() => button.Character.Title)} for the custom run. Use 'confirm' to embark."
            };
        }

        return Error($"Unknown custom run option: {option}. Use an available character ID/name, confirm, or back");
    }

    private static Dictionary<string, object?>? TryHandleQueuedTimelineUnlock(NTimelineScreen timelineScreen)
    {
        bool isQueued;
        try
        {
            isQueued = timelineScreen.IsScreenQueued();
        }
        catch (System.ObjectDisposedException)
        {
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Timeline changed while checking queued unlocks; retry after the next state poll",
                ["retry"] = true
            };
        }

        if (!isQueued)
            return null;

        var queuedScreen = TryPeekQueuedTimelineScreen(timelineScreen);
        var queuedType = queuedScreen?.GetType().Name ?? "unlock";
        var queuedEpochIds = GetQueuedTimelineEpochIds(queuedScreen);
        var alreadyRevealed = queuedEpochIds
            .Where(id => string.Equals(GetProgressEpochState(id), "Revealed", System.StringComparison.OrdinalIgnoreCase))
            .Distinct(System.StringComparer.OrdinalIgnoreCase)
            .ToList();

        if (alreadyRevealed.Count > 0)
        {
            var alreadyRevealedSet = new HashSet<string>(alreadyRevealed, System.StringComparer.OrdinalIgnoreCase);
            var pendingEpochIds = queuedEpochIds
                .Where(id => !alreadyRevealedSet.Contains(id))
                .Distinct(System.StringComparer.OrdinalIgnoreCase)
                .ToList();

            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Queued timeline unlock references already revealed epochs; not opening it to avoid an invalid unlock path",
                ["queued_unlock_type"] = queuedType,
                ["already_revealed_epoch_ids"] = alreadyRevealed,
                ["pending_epoch_ids"] = pendingEpochIds,
                ["manual_action_required"] = pendingEpochIds.Count > 0,
                ["done"] = true
            };
        }

        if (string.Equals(queuedType, "NUnlockTimelineScreen", System.StringComparison.Ordinal) &&
            IsTimelineScreenBusy(timelineScreen))
        {
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Timeline expansion is queued, but the timeline is still animating; retry after the next state poll",
                ["queued_unlock_type"] = queuedType,
                ["pending_epoch_ids"] = queuedEpochIds,
                ["retry"] = true
            };
        }

        try
        {
            timelineScreen.OpenQueuedScreen();
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Opening queued {queuedType}",
                ["queued_unlock_type"] = queuedType,
                ["pending_epoch_ids"] = queuedEpochIds
            };
        }
        catch (System.ObjectDisposedException)
        {
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = "Timeline changed before the queued unlock could open; retry after the next state poll",
                ["queued_unlock_type"] = queuedType,
                ["retry"] = true
            };
        }
        catch (System.Exception ex)
        {
            return new Dictionary<string, object?>
            {
                ["status"] = "ok",
                ["message"] = $"Skipped queued {queuedType}: {ex.Message}",
                ["queued_unlock_type"] = queuedType,
                ["retry"] = true
            };
        }
    }

    private static object? TryPeekQueuedTimelineScreen(NTimelineScreen timelineScreen)
    {
        try
        {
            var queue = GetInstanceFieldValue(timelineScreen, "_unlockScreens");
            if (queue == null)
                return null;

            var count = queue.GetType().GetProperty("Count")?.GetValue(queue) as int?;
            if (count <= 0)
                return null;

            return queue.GetType().GetMethod("Peek")?.Invoke(queue, null);
        }
        catch
        {
            return null;
        }
    }

    private static bool IsTimelineScreenBusy(NTimelineScreen timelineScreen)
    {
        try
        {
            var isUiVisible = GetInstanceFieldValue(timelineScreen, "_isUiVisible") as bool?;
            if (isUiVisible == false)
                return true;

            var inputBlocker = GetInstanceFieldValue(timelineScreen, "_inputBlocker") as Control;
            if (inputBlocker != null && IsNodeVisible(inputBlocker))
                return true;
        }
        catch (System.ObjectDisposedException)
        {
            return true;
        }

        return false;
    }

    private static List<string> GetQueuedTimelineEpochIds(object? queuedScreen)
    {
        var ids = new List<string>();
        if (queuedScreen == null)
            return ids;

        AddEpochIdsFromObject(GetInstanceFieldValue(queuedScreen, "_epoch"), ids);
        AddEpochIdsFromObject(GetInstanceFieldValue(queuedScreen, "_unlockedEpochs"), ids);
        AddEpochIdsFromObject(GetInstanceFieldValue(queuedScreen, "_erasToUnlock"), ids);

        return ids.Distinct(System.StringComparer.OrdinalIgnoreCase).ToList();
    }

    private static void AddEpochIdsFromObject(object? value, List<string> ids)
    {
        if (value == null)
            return;

        if (value is string id)
        {
            ids.Add(id);
            return;
        }

        if (value is System.Collections.IEnumerable enumerable && value is not string)
        {
            foreach (var item in enumerable)
                AddEpochIdsFromObject(item, ids);
            return;
        }

        var model = value.GetType().GetProperty("Model")?.GetValue(value) ?? value;
        var modelId = model.GetType().GetProperty("Id")?.GetValue(model)?.ToString();
        if (!string.IsNullOrEmpty(modelId))
            ids.Add(modelId);
    }

    private static string? GetProgressEpochState(string epochId)
    {
        try
        {
            var progress = MegaCrit.Sts2.Core.Saves.SaveManager.Instance?.Progress;
            return progress?.Epochs
                .FirstOrDefault(epoch => string.Equals(epoch.Id, epochId, System.StringComparison.OrdinalIgnoreCase))
                ?.State
                .ToString();
        }
        catch
        {
            return null;
        }
    }

    private static List<string> GetProgressEpochIdsByState(params string[] states)
    {
        var stateSet = new HashSet<string>(states, System.StringComparer.OrdinalIgnoreCase);
        try
        {
            var progress = MegaCrit.Sts2.Core.Saves.SaveManager.Instance?.Progress;
            if (progress == null)
                return new List<string>();

            return progress.Epochs
                .Where(epoch => stateSet.Contains(epoch.State.ToString()))
                .Select(epoch => epoch.Id)
                .ToList();
        }
        catch
        {
            return new List<string>();
        }
    }

    private static Dictionary<string, object?> ClickMenuButtonField(
        object owner,
        string fieldName,
        string successMessage,
        string? disabledMessage = null)
    {
        var btn = GetInstanceFieldValue(owner, fieldName);
        if (btn is NClickableControl clickable)
        {
            if (!clickable.Visible || !clickable.IsVisibleInTree())
                return Error(disabledMessage ?? $"Option '{fieldName}' is not available");

            if (!clickable.IsEnabled)
                return Error(disabledMessage ?? $"Option '{fieldName}' is not available");

            clickable.ForceClick();
            return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = successMessage };
        }

        return Error($"Could not find button '{fieldName}'");
    }
}
