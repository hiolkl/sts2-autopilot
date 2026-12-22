using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using MegaCrit.Sts2.Core.Saves;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Ascension;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Models.Dread;
using MegaCrit.Sts2.Core.Entities.Creatures;
using MegaCrit.Sts2.Core.HoverTips;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Entities.Potions;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Models.Potions;
using MegaCrit.Sts2.Core.MonsterMoves.Intents;
using MegaCrit.Sts2.Core.MonsterMoves.MonsterMoveStateMachine;
using MegaCrit.Sts2.Core.Entities.Merchant;
using MegaCrit.Sts2.Core.Entities.RestSite;
using MegaCrit.Sts2.Core.Events;
using MegaCrit.Sts2.Core.Models.Events;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.Events.Custom;
using MegaCrit.Sts2.Core.Nodes.Events.Custom.CrystalSphere;
using MegaCrit.Sts2.Core.Nodes.GodotExtensions;
using MegaCrit.Sts2.Core.Map;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.Combat;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Rewards;
using MegaCrit.Sts2.Core.Nodes.Screens;
using MegaCrit.Sts2.Core.Nodes.Screens.Capstones;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.CustomRun;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes.Relics;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Nodes.Screens.Shops;
using MegaCrit.Sts2.Core.Nodes.Screens.TreasureRoomRelic;
using MegaCrit.Sts2.Core.Rewards;
using MegaCrit.Sts2.Core.Models.Monsters;
using MegaCrit.Sts2.Core.Rooms;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.Models.RelicPools;
using MegaCrit.Sts2.Core.Nodes.Screens.CharacterSelect;
using MegaCrit.Sts2.Core.Nodes.Screens.MainMenu;
using MegaCrit.Sts2.Core.Multiplayer;
using MegaCrit.Sts2.Core.Multiplayer.Game;
using MegaCrit.Sts2.Core.Multiplayer.Game.Lobby;
using MegaCrit.Sts2.Core.Entities.Multiplayer;
using MegaCrit.Sts2.Core.Platform;
using MegaCrit.Sts2.Core.Platform.Steam;
using MegaCrit.Sts2.Core.Helpers;
using MegaCrit.Sts2.Core.Nodes.Screens.GameOverScreen;
using MegaCrit.Sts2.Core.Nodes.Screens.Timeline;
using MegaCrit.Sts2.Core.Nodes.Screens.Settings;
using MegaCrit.Sts2.Core.Nodes.Screens.ProfileScreen;
using Godot;

namespace STS2_MCP;

public static partial class McpMod
{
    private static Dictionary<string, object?>? BuildPotionMerchantUse(Player player, PotionModel potion, int slot)
    {
        if (potion is not FoulPotion || CombatManager.Instance.IsInProgress || potion.IsQueued
            || _pollutedPotionTargeting || player.Creature.IsDead) return null;
        var room = player.RunState.CurrentRoom;
        // LocalMutableEvent 可能残留上一个事件（房间切换窗口），as 失败时必须回退 CanonicalEvent；
        // 这里不能用普通 ??——残留事件非 null，会把真正的假商人整段挡掉。
        var eventModel = (room as EventRoom)?.LocalMutableEvent as FakeMerchant
            ?? (room as EventRoom)?.CanonicalEvent as FakeMerchant;
        bool fake = eventModel != null && !eventModel.StartedFight;
        if (room is not MerchantRoom && !fake) return null;
        return new Dictionary<string, object?>
        {
            ["action"] = "use_polluted_potion_on_merchant", ["slot"] = slot,
            ["kind"] = fake ? "merchant_combat" : "merchant_exchange",
            ["gold_gain"] = fake ? null : potion.DynamicVars.Gold.BaseValue,
            ["combat_follows"] = fake,
            ["reward_scope"] = fake ? "event_relic_and_remaining_merchant_relics_after_victory" : null,
            ["victory_relic"] = fake ? BuildMerchantVictoryRelic() : null
        };
    }

    private static Dictionary<string, object?> BuildMerchantVictoryRelic()
    {
        var relic = ModelDb.Relic<MegaCrit.Sts2.Core.Models.Relics.FakeMerchantsRug>();
        return new Dictionary<string, object?>
        {
            ["id"] = relic.Id.Entry,
            ["name"] = SafeGetText(() => relic.Title),
            ["description"] = SafeGetText(() => relic.DynamicDescription)
        };
    }

    private static Dictionary<string, object?> BuildGameState()
    {
        var result = new Dictionary<string, object?>();
        var tree = (Godot.Engine.GetMainLoop()) as SceneTree;
        if (tree != null)
        {
            var blitz = FindFirst<MegaCrit.Sts2.Core.Nodes.Screens.Blitz.NBlitzScreen>(tree.Root);
            if (blitz != null && IsNodeVisible(blitz)) { AddGameModeMenuState(result, blitz, "blitz"); return result; }
            var dread = FindFirst<MegaCrit.Sts2.Core.Nodes.Screens.Dread.NDreadScreen>(tree.Root);
            if (dread != null && IsNodeVisible(dread)) { AddGameModeMenuState(result, dread, "dread"); return result; }
        }


        if (tree?.Root != null)
        {
            var ftueState = BuildVisibleFtueState(tree.Root);
            if (ftueState != null)
                return ftueState;
        }

        if (!RunManager.Instance.IsInProgress)
        {
            result["state_type"] = "menu";

            // Detect which menu screen is active
            if (tree?.Root != null)
            {
                if (!result.ContainsKey("menu_screen"))
                {
                // Check for singleplayer submenu (Standard / Daily / Custom)
                var spSubmenu = FindFirst<NSingleplayerSubmenu>(tree.Root);
                if (spSubmenu != null && IsNodeVisible(spSubmenu))
                {
                    result["menu_screen"] = "singleplayer";
                    result["message"] = "Select game mode.";

                    var modeOptions = new List<Dictionary<string, object?>>();
                    var modeFields = new[] { ("_standardButton", "standard"), ("_dailyButton", "daily"), ("_customButton", "custom"), ("_blitzButton", "blitz"), ("_dreadButton", "dread") };
                    foreach (var (fieldName, label) in modeFields)
                    {
                        try
                        {
                            var btn = GetInstanceFieldValue(spSubmenu, fieldName);
                            if (btn is Control ctrl && IsNodeVisible(ctrl))
                            {
                                var isEnabled = btn.GetType().GetProperty("IsEnabled")?.GetValue(btn) as bool?;
                                modeOptions.Add(new Dictionary<string, object?>
                                {
                                    ["name"] = label,
                                    ["enabled"] = isEnabled ?? true
                                });
                            }
                        }
                        catch { }
                    }
                    AddMenuOptionIfVisible(modeOptions, spSubmenu, "_backButton", "back");
                    result["options"] = modeOptions;
                }
                // Check for multiplayer host submenu (Standard / Daily / Custom for multiplayer)
                else
                {
                    var mpHostSubmenu = FindFirst<NMultiplayerHostSubmenu>(tree.Root);
                    if (mpHostSubmenu != null && IsNodeVisible(mpHostSubmenu))
                    {
                        result["menu_screen"] = "multiplayer_host";
                        result["message"] = "Multiplayer host: select game mode.";

                        var modeOptions = new List<Dictionary<string, object?>>();
                        var modeFields = new[] { ("_standardButton", "standard"), ("_dailyButton", "daily"), ("_customButton", "custom"), ("_blitzButton", "blitz"), ("_dreadButton", "dread") };
                        foreach (var (fieldName, label) in modeFields)
                        {
                            try
                            {
                                var btn = GetInstanceFieldValue(mpHostSubmenu, fieldName);
                                if (btn is Control ctrl && IsNodeVisible(ctrl))
                                {
                                    var isEnabled = btn.GetType().GetProperty("IsEnabled")?.GetValue(btn) as bool?;
                                    modeOptions.Add(new Dictionary<string, object?>
                                    {
                                        ["name"] = label,
                                        ["enabled"] = isEnabled ?? true
                                    });
                                }
                            }
                            catch { }
                        }
                        AddMenuOptionIfVisible(modeOptions, mpHostSubmenu, "_backButton", "back");
                        result["options"] = modeOptions;
                    }
                    else
                    {
                        // Check for multiplayer submenu (Host / Join / Load / Abandon)
                        var mpSubmenu = FindFirst<NMultiplayerSubmenu>(tree.Root);
                        if (mpSubmenu != null && IsNodeVisible(mpSubmenu))
                        {
                            result["menu_screen"] = "multiplayer";
                            result["message"] = "Multiplayer menu.";

                            var mpOptions = new List<Dictionary<string, object?>>();
                            var mpFields = new[] { ("_hostButton", "host"), ("_joinButton", "join"), ("_loadButton", "load"), ("_abandonButton", "abandon") };
                            foreach (var (fieldName, label) in mpFields)
                            {
                                try
                                {
                                    var btn = GetInstanceFieldValue(mpSubmenu, fieldName);
                                    if (btn is Control ctrl && IsNodeVisible(ctrl))
                                    {
                                        var isEnabled = btn.GetType().GetProperty("IsEnabled")?.GetValue(btn) as bool?;
                                        mpOptions.Add(new Dictionary<string, object?>
                                        {
                                            ["name"] = label,
                                            ["enabled"] = isEnabled ?? true
                                        });
                                    }
                                }
                                catch { }
                            }
                            AddMenuOptionIfVisible(mpOptions, mpSubmenu, "_backButton", "back");
                            result["options"] = mpOptions;
                        }
                    }
                }
                // Multiplayer Join Friend screen (lives in the same submenu stack as
                // NMultiplayerSubmenu; pushed when the user clicks "join")
                if (result.ContainsKey("menu_screen") == false)
                {
                    var joinScreen = FindFirst<NJoinFriendScreen>(tree.Root);
                    if (joinScreen != null && IsNodeVisible(joinScreen))
                    {
                        AddMultiplayerJoinMenuState(result, joinScreen);
                    }
                }

                // Multiplayer Load lobby — resume saved MP run. Pushed by NMultiplayerSubmenu
                // when "load" is clicked (host) or by JoinFlow when joining a save in progress (client).
                if (result.ContainsKey("menu_screen") == false)
                {
                    var loadLobby = FindFirst<NMultiplayerLoadGameScreen>(tree.Root);
                    if (loadLobby != null && IsNodeVisible(loadLobby))
                    {
                        AddMultiplayerLoadLobbyMenuState(result, loadLobby);
                    }
                }

                // Check for character select screen
                if (result.ContainsKey("menu_screen") == false)
                {
                    var customRun = FindFirst<NCustomRunScreen>(tree.Root);
                    if (customRun != null && IsNodeVisible(customRun))
                    {
                        AddCustomRunMenuState(result, customRun);
                    }
                    else
                    {
                        var charSelect = FindFirst<NCharacterSelectScreen>(tree.Root);
                        if (charSelect != null && IsNodeVisible(charSelect))
                        {
                            AddCharacterSelectMenuState(result, charSelect);
                        }
                        else
                        {
                            // Check for other screens
                            var timelineScreen = FindFirst<NTimelineScreen>(tree.Root);
                            var compendiumSubmenu = FindFirst<NCompendiumSubmenu>(tree.Root);
                            var settingsScreen = FindFirst<NSettingsScreen>(tree.Root);

                        if (timelineScreen != null && IsNodeVisible(timelineScreen))
                        {
                            result["menu_screen"] = "timeline";
                            result["message"] = "Timeline screen.";
                            result["options"] = new List<Dictionary<string, object?>>
                            {
                                new() { ["name"] = "advance", ["enabled"] = true },
                                new() { ["name"] = "back", ["enabled"] = true }
                            };

                            // Read epochs from ProgressState (stable, not hover-dependent)
                            try
                            {
                                var progress = SaveManager.Instance?.Progress;
                                if (progress != null)
                                {
                                    var epochList = new List<Dictionary<string, object?>>();
                                    var revealedCount = 0;
                                    var obtainedCount = 0;
                                    var lockedCount = 0;
                                    var noSlotCount = 0;
                                    foreach (var epoch in progress.Epochs)
                                    {
                                        var eraName = epoch.Id;
                                        var state = epoch.State.ToString();
                                        // Clean up ID to readable name
                                        var name = System.Text.RegularExpressions.Regex.Replace(eraName, @"(\d+)$", "");
                                        name = System.Text.RegularExpressions.Regex.Replace(name, @"(?<=[a-z])(?=[A-Z])", " ");

                                        switch (epoch.State)
                                        {
                                            case EpochState.Revealed:
                                                revealedCount++;
                                                break;
                                            case EpochState.Obtained:
                                            case EpochState.ObtainedNoSlot:
                                                obtainedCount++;
                                                break;
                                            case EpochState.NotObtained:
                                                lockedCount++;
                                                break;
                                            case EpochState.NoSlot:
                                                noSlotCount++;
                                                break;
                                        }

                                        epochList.Add(new Dictionary<string, object?>
                                        {
                                            ["id"] = eraName,
                                            ["name"] = name,
                                            ["state"] = state,
                                            ["obtained"] = epoch.ObtainDate
                                        });
                                    }

                                    result["epochs"] = epochList;
                                    result["total_slots"] = epochList.Count;
                                    result["completed_count"] = revealedCount;
                                    result["revealed_count"] = revealedCount;
                                    result["obtained_unrevealed_count"] = obtainedCount;
                                    result["locked_count"] = lockedCount;
                                    result["no_slot_count"] = noSlotCount;
                                }
                            }
                            catch { }
                        }
                        else if (compendiumSubmenu != null && IsNodeVisible(compendiumSubmenu))
                        {
                            result["menu_screen"] = "compendium";
                            result["message"] = "Compendium screen.";
                        }
                        else if (settingsScreen != null && IsNodeVisible(settingsScreen))
                        {
                            result["menu_screen"] = "settings";
                            result["message"] = "Settings screen.";
                        }
                        else
                        {
                            var profileScreen = FindFirst<NProfileScreen>(tree.Root);
                            if (profileScreen != null && IsNodeVisible(profileScreen))
                            {
                                result["menu_screen"] = "profile_select";
                                result["message"] = "Profile select screen.";
                                result["current_profile_id"] = SaveManager.Instance?.CurrentProfileId;

                                var options = new List<Dictionary<string, object?>>();
                                var buttons = GetInstanceFieldValue(profileScreen, "_profileButtons") as System.Collections.IEnumerable;
                                if (buttons != null)
                                {
                                    foreach (var btn in buttons)
                                    {
                                        var btnId = GetInstanceFieldValue(btn, "_profileId");
                                        if (btnId is int id)
                                        {
                                            var enabled = btn.GetType().GetProperty("IsEnabled")?.GetValue(btn) as bool?;
                                            options.Add(new Dictionary<string, object?>
                                            {
                                                ["name"] = $"profile_{id}",
                                                ["enabled"] = enabled ?? true
                                            });
                                        }
                                    }
                                }

                                var backBtn = GetInstanceFieldValue(profileScreen, "_backButton")
                                    ?? FindFirst<NBackButton>(profileScreen);
                                if (backBtn is NClickableControl backClickable && IsNodeVisible(backClickable))
                                {
                                    options.Add(new Dictionary<string, object?>
                                    {
                                        ["name"] = "back",
                                        ["enabled"] = backClickable.IsEnabled
                                    });
                                }

                                if (options.Count > 0)
                                    result["options"] = options;
                            }
                        }
                        if (!result.ContainsKey("menu_screen"))
                        {
                            result["menu_screen"] = "main";
                            result["message"] = "Main menu.";

                        var mainMenu = FindFirst<NMainMenu>(tree.Root);
                        if (mainMenu != null)
                        {
                            var options = new List<string>();
                            var blockedOptions = new List<Dictionary<string, object?>>();
                            var fields = new[] { "_continueButton", "_abandonRunButton", "_singleplayerButton", "_multiplayerButton", "_compendiumButton", "_timelineButton", "_settingsButton", "_quitButton" };
                            var labels = new[] { "continue", "abandon_run", "singleplayer", "multiplayer", "compendium", "timeline", "settings", "quit" };
                            var unrevealedEpochs = GetProgressEpochIdsByState("Obtained", "ObtainedNoSlot");
                            for (int i = 0; i < fields.Length; i++)
                            {
                                try
                                {
                                    var btn = GetInstanceFieldValue(mainMenu, fields[i]);
                                    if (btn is NClickableControl clickable &&
                                        clickable.IsEnabled &&
                                        clickable.Visible &&
                                        clickable.IsVisibleInTree())
                                    {
                                        if (labels[i] == "timeline" && unrevealedEpochs.Count > 0)
                                        {
                                            blockedOptions.Add(new Dictionary<string, object?>
                                            {
                                                ["name"] = "timeline",
                                                ["enabled"] = false,
                                                ["reason"] = "manual_epoch_reveal_required",
                                                ["pending_epoch_ids"] = unrevealedEpochs
                                            });
                                            continue;
                                        }

                                        options.Add(labels[i]);
                                    }
                                }
                                catch { }
                            }
                            if (options.Count > 0)
                                result["options"] = options;
                            if (blockedOptions.Count > 0)
                                result["blocked_options"] = blockedOptions;
                        }
                            }
                        }
                    }
                }
            }
            } // close if (!result.ContainsKey("menu_screen"))
            else
            {
                result["message"] = "No run in progress.";
            }

            if (tree?.Root != null && result.TryGetValue("menu_screen", out var menuName)
                && menuName is string currentMenu && currentMenu is "main" or "compendium" or "settings")
            {
                var active = FindAll<NSubmenuStack>(tree.Root).Select(stack => stack.Peek())
                    .FirstOrDefault(top => top != null && IsNodeVisible(top));
                if (active != null)
                {
                    result["menu_screen"] = active.GetType().Name;
                    result["message"] = "Menu submenu.";
                    result["options"] = new[] { new { name = "back", enabled = true } };
                }
            }
            return result;
        }

        var runState = RunManager.Instance.DebugOnlyGetState();
        if (runState == null)
        {
            if (tree?.Root != null)
            {
                var activeCustomRun = FindFirst<NCustomRunScreen>(tree.Root);
                if (activeCustomRun != null && IsNodeVisible(activeCustomRun))
                {
                    AddCustomRunMenuState(result, activeCustomRun);
                    return result;
                }

                var activeCharSelect = FindFirst<NCharacterSelectScreen>(tree.Root);
                if (activeCharSelect != null && IsNodeVisible(activeCharSelect))
                {
                    AddCharacterSelectMenuState(result, activeCharSelect);
                    return result;
                }
            }

            result["state_type"] = "unknown";
            return result;
        }
        var identityScope = BeginIdentitySnapshot(runState);
        result["run_session_id"] = identityScope.RunSessionId;
        result["state_revision"] = identityScope.StateRevision;

        // Overlays can appear on top of any room (events, rest sites, combat).
        // Rewards/card-reward overlays defer to the map - they may linger on the
        // overlay stack while the map opens after the player clicks proceed.
        var capstoneScreen = NCapstoneContainer.Instance?.CurrentCapstoneScreen;
        var topOverlay = NOverlayStack.Instance?.Peek();
        var currentRoom = runState.CurrentRoom;
        result["combat_in_progress"] = currentRoom is CombatRoom && CombatManager.Instance.IsInProgress;
        bool mapIsOpen = IsMapScreenOpenOrVisible();
        if (capstoneScreen is NSimpleCardsViewScreen simpleCardsView)
        {
            var confirmBtn = simpleCardsView.GetNodeOrNull<NButton>("ConfirmButton");
            var infoText = typeof(NCardsViewScreen).GetField("_infoText", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(simpleCardsView) as MegaCrit.Sts2.Core.Localization.LocString;
            var viewCards = typeof(NCardsViewScreen).GetField("_cards", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(simpleCardsView) as List<CardModel>;
            result["state_type"] = "overlay";
            result["overlay"] = new Dictionary<string, object?>
            {
                ["screen_type"] = "simple_cards_view",
                ["title"] = infoText?.GetFormattedText() ?? "SimpleCardsView",
                ["can_confirm"] = confirmBtn is { IsEnabled: true } || confirmBtn == null,
                ["can_proceed"] = true,
                ["cards"] = viewCards?.Select((c, i) => new Dictionary<string, object?>
                {
                    ["index"] = i,
                    ["id"] = c.Id?.Entry ?? c.GetType().Name,
                    ["name"] = c.Title ?? c.Id?.Entry ?? c.GetType().Name,
                }).ToList() ?? new List<Dictionary<string, object?>>()
            };
        }
        else if (topOverlay is NCardGridSelectionScreen cardSelectScreen)
        {
            result["state_type"] = "card_select";
            result["card_select"] = BuildCardSelectState(cardSelectScreen, runState);
        }
        else if (topOverlay is NChooseACardSelectionScreen chooseCardScreen)
        {
            result["state_type"] = "card_select";
            result["card_select"] = BuildChooseCardState(chooseCardScreen, runState);
        }
        else if (topOverlay is NChooseABundleSelectionScreen bundleScreen)
        {
            result["state_type"] = "bundle_select";
            result["bundle_select"] = BuildBundleSelectState(bundleScreen, runState);
        }
        else if (topOverlay is NChooseARelicSelection relicSelectScreen)
        {
            result["state_type"] = "relic_select";
            result["relic_select"] = BuildRelicSelectState(relicSelectScreen, runState);
        }
        else if (!mapIsOpen && topOverlay is NCrystalSphereScreen crystalSphereScreen)
        {
            // Mirror the NRewardsScreen guard below: the Crystal Sphere overlay
            // lingers on the stack after proceed is clicked (only ClearScreens
            // on the next room transition pops it). Once the map opens on top,
            // report "map" so state matches the screen the player can interact
            // with. See issue #73.
            result["state_type"] = "crystal_sphere";
            result["crystal_sphere"] = BuildCrystalSphereState(crystalSphereScreen, runState);
        }
        else if (!mapIsOpen && topOverlay is NCardRewardSelectionScreen cardRewardScreen)
        {
            result["state_type"] = "card_reward";
            result["card_reward"] = BuildCardRewardState(cardRewardScreen);
        }
        else if (!mapIsOpen && topOverlay is NRewardsScreen rewardsScreen)
        {
            result["state_type"] = "rewards";
            result["rewards"] = BuildRewardsState(rewardsScreen, runState);
        }
        else if (topOverlay is NGameOverScreen gameOverScreen)
        {
            var screenHistory = typeof(NGameOverScreen).GetField("_history", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(gameOverScreen)
                as MegaCrit.Sts2.Core.Runs.RunHistory;
            bool won = screenHistory?.Win ?? RunManager.Instance.History?.Win ?? (runState.CurrentRoom?.IsVictoryRoom ?? false);
            result["state_type"] = "game_over";
            result["game_over"] = new Dictionary<string, object?>
            {
                ["outcome"] = won ? "victory" : "loss",
                ["victory"] = won,
                ["outcome_source"] = screenHistory != null ? "game_over_screen_history" : "run_history_or_victory_room",
                ["message"] = "Run ended.",
                ["options"] = new List<string> { "main_menu" }
            };
        }
        else if (topOverlay is IOverlayScreen
                 && topOverlay is not NRewardsScreen
                 && topOverlay is not NCardRewardSelectionScreen
                 && topOverlay is not NCrystalSphereScreen)
        {
            // Catch-all for unhandled overlays - prevents soft-locks.
            // Overlays that linger on the stack while the map takes over
            // (rewards, card reward, Crystal Sphere) are excluded so the
            // fallback below reports "map" once mapIsOpen is true.
            result["state_type"] = "overlay";
            result["overlay"] = new Dictionary<string, object?>
            {
                ["screen_type"] = topOverlay.GetType().Name,
                ["message"] = $"An overlay ({topOverlay.GetType().Name}) is active. It may require manual interaction in-game."
            };
        }
        else if (mapIsOpen)
        {
            result["state_type"] = "map";
            result["map"] = BuildMapState(runState);
        }
        else if (currentRoom is CombatRoom combatRoom)
        {
            if (CombatManager.Instance.IsInProgress)
            {
                // Check for in-combat hand card selection (e.g., "Select a card to exhaust")
                var playerHand = NPlayerHand.Instance;
                if (playerHand != null && playerHand.IsInCardSelection)
                {
                    result["state_type"] = "hand_select";
                    result["hand_select"] = BuildHandSelectState(playerHand, runState);
                    result["battle"] = BuildBattleState(runState, combatRoom);
                }
                else
                {
                    result["state_type"] = combatRoom.RoomType.ToString().ToLower(); // monster, elite, boss
                    result["battle"] = BuildBattleState(runState, combatRoom);
                }
            }
            else
            {
                // After combat ends - reward/card overlays are caught by top-level checks above.
                // Only handle map and the brief transition before rewards appear.
                if (IsMapScreenOpenOrVisible())
                {
                    result["state_type"] = "map";
                    result["map"] = BuildMapState(runState);
                }
                else
                {
                    result["state_type"] = combatRoom.RoomType.ToString().ToLower();
                    result["message"] = "Combat ended. Waiting for rewards...";
                }
            }
        }
        else if (currentRoom is EventRoom eventRoom)
        {
            if (IsMapScreenOpenOrVisible())
            {
                result["state_type"] = "map";
                result["map"] = BuildMapState(runState);
            }
            else if (eventRoom.CanonicalEvent is FakeMerchant)
            {
                result["state_type"] = "fake_merchant";
                result["fake_merchant"] = BuildFakeMerchantState(eventRoom, runState);
            }
            else
            {
                result["state_type"] = "event";
                result["event"] = BuildEventState(eventRoom, runState);
            }
        }
        else if (currentRoom is MapRoom)
        {
            result["state_type"] = "map";
            result["map"] = BuildMapState(runState);
        }
        else if (currentRoom is MerchantRoom merchantRoom)
        {
            if (IsMapScreenOpenOrVisible())
            {
                result["state_type"] = "map";
                result["map"] = BuildMapState(runState);
            }
            else
            {
                result["state_type"] = "shop";
                result["shop"] = BuildShopState(merchantRoom, runState);
            }
        }
        else if (currentRoom is RestSiteRoom restSiteRoom)
        {
            if (IsMapScreenOpenOrVisible())
            {
                result["state_type"] = "map";
                result["map"] = BuildMapState(runState);
            }
            else
            {
                result["state_type"] = "rest_site";
                result["rest_site"] = BuildRestSiteState(restSiteRoom, runState);
            }
        }
        else if (currentRoom is TreasureRoom treasureRoom)
        {
            if (IsMapScreenOpenOrVisible())
            {
                result["state_type"] = "map";
                result["map"] = BuildMapState(runState);
            }
            else
            {
                result["state_type"] = "treasure";
                result["treasure"] = BuildTreasureState(treasureRoom, runState);
            }
        }
        else if (currentRoom == null && tree?.Root != null)
        {
            var activeCharSelect = FindFirst<NCharacterSelectScreen>(tree.Root);
            if (activeCharSelect != null && IsNodeVisible(activeCharSelect))
            {
                AddCharacterSelectMenuState(result, activeCharSelect);
            }
            else
            {
                result["state_type"] = "unknown";
                result["room_type"] = currentRoom?.GetType().Name;
            }
        }
        else
        {
            result["state_type"] = "unknown";
            result["room_type"] = currentRoom?.GetType().Name;
        }

        // Event/Ancient pages still belong to the same active run as the map
        // screen.  Keep the canonical map snapshot in the single BuildGameState
        // envelope so C3.1 can bind ancient_map_facts to the exact M0 observed
        // at this revision.  This deliberately reuses BuildMapState; it does
        // not create an event-specific serializer or perform a second request.
        if (result.TryGetValue("state_type", out var stateTypeValue)
            && string.Equals(stateTypeValue?.ToString(), "event", StringComparison.Ordinal)
            && runState.Map != null)
        {
            try
            {
                result["map"] = BuildMapState(runState);
            }
            catch (Exception ex)
            {
                // A transient/incomplete map must not make the event API crash;
                // C3.1 will fail closed when the canonical snapshot is absent.
                GD.PrintErr($"[STS2 MCP] Event map snapshot unavailable: {ex.Message}");
            }
        }

        // Common run info
        result["run"] = new Dictionary<string, object?>
        {
            ["act"] = runState.CurrentActIndex + 1,
            ["floor"] = runState.TotalFloor,
            ["ascension"] = runState.AscensionLevel,
            ["game_mode"] = runState.IsCustomGame ? "custom" : runState.GameMode.ToString().ToLowerInvariant(),
            ["base_game_mode"] = runState.GameMode.ToString().ToLowerInvariant(),
            ["seed"] = runState.Rng.StringSeed
        };

        if (runState.Dominion is { } dominion)
        {
            ((Dictionary<string, object?>)result["run"]!)["dominion"] = new Dictionary<string, object?>
            {
                ["id"] = dominion.Id.Entry,
                ["description"] = SafeGetText(() => dominion.Description.GetFormattedText()),
                ["keywords"] = BuildHoverTips(dominion.ExtraHoverTips)
            };
        }

        // 恐惧模式：把游戏原生的恐惧进阶规则（1..当前等级）与「后续换幕是否仍会塞入进阶之灾」
        // 直接投影给决策端，避免规则文本随版本漂移；非恐惧局不写这两个字段。
        if (runState.GameMode == GameMode.Dread)
        {
            var runDict = (Dictionary<string, object?>)result["run"]!;
            var dreadLevel = AscensionManager.ClampToMode(runState.GameMode, runState.AscensionLevel);
            var dreadRules = new List<string>();
            for (int i = 1; i <= dreadLevel; i++)
            {
                int level = i;
                var rule = SafeGetText(() => AscensionHelper.GetDescription(level, GameMode.Dread)?.GetFormattedText());
                if (!string.IsNullOrWhiteSpace(rule)) dreadRules.Add(rule!.Trim());
            }
            runDict["dread_rules"] = dreadRules;
            // DreadRunModel.AfterActEntered 在进入新一幕（CurrentActIndex > 0）时塞入 AscendersBane：
            // 只要还有下一幕未进入，后续换幕就会继续塞入。
            runDict["curse_on_act_entry"] =
                runState.RunModels.Any(m => m is DreadRunModel)
                && runState.CurrentActIndex + 1 < runState.Acts.Count;
        }

        // 已消耗的普通遭遇序列包含问号转战斗；不向决策端暴露未来敌人。
        try
        {
            var act = runState.Acts[runState.CurrentActIndex];
            var weakProperty = act.GetType().GetProperty("NumberOfWeakEncounters",
                System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
            var weakCount = weakProperty?.GetValue(act) as int?;
            var visited = act.ToSave().SerializableRooms.NormalEncountersVisited;
            result["encounter_progress"] = new Dictionary<string, object?>
            {
                ["act_id"] = act.Id.Entry,
                ["normal_encounters_visited"] = visited,
                ["weak_encounter_count"] = weakCount,
                ["source"] = "ActModel.NumberOfWeakEncounters/RoomSet.normalEncountersVisited",
                ["scope"] = "本幕实际普通遭遇序列进度，包含问号转战斗；不是地图Monster图标计数，也不是未来房间预测"
            };
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Encounter progress unavailable: {ex.Message}");
        }

        // Always include full player data (relics, potions, deck, etc.) on every screen
        var _player = LocalContext.GetMe(runState);
        if (_player != null)
        {
            result["player"] = BuildPlayerState(_player);
        }

        return result;
    }

    private static void AddCustomRunMenuState(
        Dictionary<string, object?> result,
        NCustomRunScreen customRun)
    {
        result["state_type"] = "menu";
        result["menu_screen"] = "custom_run";
        result["message"] = "Configure the custom run, choose a character, and confirm.";

        var options = new List<Dictionary<string, object?>>();
        foreach (var button in FindAll<NCharacterSelectButton>(customRun))
        {
            try
            {
                if (button.Character is { } character && IsNodeVisible(button))
                {
                    options.Add(new Dictionary<string, object?>
                    {
                        ["name"] = character.Id.Entry,
                        ["enabled"] = !button.IsLocked
                    });
                }
            }
            catch { }
        }

        var seedInput = GetInstanceFieldValue(customRun, "_seedInput") as LineEdit;
        result["custom_seed"] = seedInput?.Text ?? customRun.Lobby?.Seed ?? string.Empty;
        result["custom_game_mode"] = customRun.Lobby?.GameMode.ToString().ToLowerInvariant();
        foreach (var item in FindAll<MegaCrit.Sts2.Core.Nodes.Screens.CustomRun.NCustomGameModeDropdownItem>(customRun))
            options.Add(new Dictionary<string, object?> { ["name"] = "game_mode_" + item.GameMode.ToString().ToLowerInvariant(), ["enabled"] = true });


        var confirmButton = GetInstanceFieldValue(customRun, "_confirmButton") as NClickableControl;
        if (confirmButton != null && IsNodeVisible(confirmButton))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "confirm",
                ["enabled"] = confirmButton.IsEnabled
            });
        }

        var backButton = GetInstanceFieldValue(customRun, "_backButton") as NClickableControl;
        if (backButton != null && IsNodeVisible(backButton))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "back",
                ["enabled"] = backButton.IsEnabled
            });
        }

        result["options"] = options;
    }

    private static void AddCharacterSelectMenuState(
        Dictionary<string, object?> result,
        NCharacterSelectScreen charSelect)
    {
        result["state_type"] = "menu";
        result["menu_screen"] = "character_select";
        result["message"] = "Select a character.";

        var buttons = FindAll<NCharacterSelectButton>(charSelect);
        var characters = new List<Dictionary<string, object?>>();
        var options = new List<Dictionary<string, object?>>();
        foreach (var btn in buttons)
        {
            try
            {
                if (btn.Character is { } cm && IsNodeVisible(btn))
                {
                    var characterId = cm.Id.Entry;
                    var characterName = SafeGetText(() => cm.Title);
                    options.Add(new Dictionary<string, object?>
                    {
                        ["name"] = characterId,
                        ["enabled"] = !btn.IsLocked
                    });

                    var charData = new Dictionary<string, object?>
                    {
                        ["name"] = characterName,
                        ["id"] = characterId,
                        ["locked"] = btn.IsLocked,
                        ["hp"] = cm.StartingHp,
                        ["gold"] = cm.StartingGold,
                        ["energy"] = cm.MaxEnergy,
                        ["description"] = SafeGetText(() => cm.CardsModifierDescription),
                    };

                    var startRelics = new List<Dictionary<string, object?>>();
                    foreach (var relic in cm.StartingRelics)
                    {
                        startRelics.Add(new Dictionary<string, object?>
                        {
                            ["name"] = SafeGetText(() => relic.Title),
                            ["description"] = SafeGetText(() => relic.DynamicDescription)
                        });
                    }
                    if (startRelics.Count > 0)
                        charData["starting_relics"] = startRelics;

                    var deckCards = new List<string>();
                    foreach (var card in cm.StartingDeck)
                        deckCards.Add(SafeGetText(() => card.Title) ?? "?");
                    if (deckCards.Count > 0)
                        charData["starting_deck"] = deckCards;

                    try
                    {
                        var allCards = cm.CardPool?.AllCards;
                        if (allCards != null)
                            charData["total_cards"] = System.Linq.Enumerable.Count(allCards);
                    }
                    catch { }

                    try
                    {
                        var allRelics = cm.RelicPool?.AllRelics;
                        if (allRelics != null)
                            charData["total_relics"] = System.Linq.Enumerable.Count(allRelics);
                    }
                    catch { }

                    try
                    {
                        var allPotions = cm.PotionPool?.AllPotions;
                        if (allPotions != null)
                            charData["total_potions"] = System.Linq.Enumerable.Count(allPotions);
                    }
                    catch { }

                    characters.Add(charData);
                }
            }
            catch { }
        }
        if (characters.Count > 0)
            result["characters"] = characters;

        var embarkBtn = GetInstanceFieldValue(charSelect, "_embarkButton");
        if (embarkBtn is NClickableControl embarkClickable && IsNodeVisible(embarkClickable))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "confirm",
                ["enabled"] = embarkClickable.IsEnabled
            });
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "embark",
                ["enabled"] = embarkClickable.IsEnabled
            });
        }

        // _backButton and _unreadyButton are surfaced as distinct options so MP callers
        // can distinguish "leave the lobby" from "retract my ready vote". In SP, only
        // _backButton ever becomes enabled. See NCharacterSelectScreen.OnEmbarkPressed /
        // OnUnreadyPressed for the toggle logic.
        var backBtn = GetInstanceFieldValue(charSelect, "_backButton");
        if (backBtn is NClickableControl backClickable && IsNodeVisible(backClickable))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "back",
                ["enabled"] = backClickable.IsEnabled
            });
        }

        // MP lobby block — surfaces roster / ready state / ascension when this character
        // select is part of a host or client lobby. SP runs leave the field absent.
        bool isMpCharSelect = false;
        try
        {
            var lobby = charSelect.Lobby;
            if (lobby != null && lobby.NetService != null && lobby.NetService.Type.IsMultiplayer())
            {
                isMpCharSelect = true;
                result["lobby"] = BuildStartRunLobbyState(lobby);
            }
        }
        catch { }

        // _unreadyButton is part of the scene in SP too but never becomes enabled there.
        // Only surface it as an option in MP, where it has a real role.
        if (isMpCharSelect)
        {
            var unreadyBtn = GetInstanceFieldValue(charSelect, "_unreadyButton");
            if (unreadyBtn is NClickableControl unreadyClickable && IsNodeVisible(unreadyClickable))
            {
                options.Add(new Dictionary<string, object?>
                {
                    ["name"] = "unready",
                    ["enabled"] = unreadyClickable.IsEnabled
                });
            }
        }

        if (options.Count > 0)
            result["options"] = options;
    }

    private static Dictionary<string, object?> BuildStartRunLobbyState(StartRunLobby lobby)
    {
        var lobbyState = new Dictionary<string, object?>
        {
            ["type"] = lobby.NetService.Type switch
            {
                NetGameType.Host => "host",
                NetGameType.Client => "client",
                NetGameType.Singleplayer => "singleplayer",
                _ => lobby.NetService.Type.ToString().ToLowerInvariant()
            },
            ["game_mode"] = lobby.GameMode.ToString().ToLowerInvariant(),
            // StartRunLobby.MaxPlayers was removed from the game API; report current player count.
            ["max_players"] = lobby.Players.Count,
            ["ascension"] = lobby.Ascension,
            ["max_ascension"] = lobby.MaxAscension,
            ["all_ready"] = lobby.Players.Count > 0 && lobby.Players.All(p => p.isReady),
            ["is_about_to_begin"] = SafeIsAboutToBeginGame(lobby)
        };

        // is_local_ready === local player has hit Embark in MP and is now waiting.
        // Mirrors NCharacterSelectScreen._readyAndWaitingContainer.Visible.
        try
        {
            var local = lobby.LocalPlayer;
            lobbyState["is_local_ready"] = local.isReady;
            lobbyState["local_player_id"] = local.id.ToString();
        }
        catch { }

        var players = new List<Dictionary<string, object?>>();
        ulong localId;
        try { localId = lobby.LocalPlayer.id; } catch { localId = 0; }
        ulong hostId = lobby.NetService.Type == NetGameType.Host ? localId : 0;

        foreach (var p in lobby.Players)
        {
            var entry = new Dictionary<string, object?>
            {
                ["id"] = p.id.ToString(),
                ["slot_id"] = p.slotId,
                ["is_local"] = p.id == localId,
                // We can only positively identify the host as "us" when we ARE the host;
                // a client doesn't know which remote id is the host without inspecting
                // the net service. Keep it simple and only flag is_host=true for self
                // when hosting — clients can infer host-ness by player_id when needed.
                ["is_host"] = p.id == hostId && hostId != 0,
                ["character"] = SafeGetText(() => p.character?.Title)
                                ?? p.character?.Id.Entry,
                ["character_id"] = p.character?.Id.Entry,
                ["is_ready"] = p.isReady,
                ["platform_name"] = SafeGetPlayerName(lobby.NetService.Platform, p.id)
            };
            players.Add(entry);
        }
        lobbyState["players"] = players;
        lobbyState["player_count"] = players.Count;

        if (!string.IsNullOrEmpty(lobby.Seed))
            lobbyState["seed"] = lobby.Seed;

        return lobbyState;
    }

    private static bool SafeIsAboutToBeginGame(StartRunLobby lobby)
    {
        try { return lobby.IsAboutToBeginGame(); }
        catch { return false; }
    }

    private static string? SafeGetPlayerName(PlatformType platform, ulong playerId)
    {
        try { return PlatformUtil.GetPlayerName(platform, playerId); }
        catch { return null; }
    }

    private static void AddMultiplayerJoinMenuState(
        Dictionary<string, object?> result,
        NJoinFriendScreen joinScreen)
    {
        result["state_type"] = "menu";
        result["menu_screen"] = "multiplayer_join";

        // FastMP: when Steam isn't initialized OR --fastmp is set, OnSubmenuOpened auto-
        // joins localhost:33771 instead of presenting friends. This is a debug/local-dev
        // path. We surface it so callers don't try to hit "refresh" expecting a list.
        bool fastMp = !SteamInitializer.Initialized || CommandLineHelper.HasArg("fastmp");
        result["fast_mp"] = fastMp;

        var loadingFriends = GetInstanceFieldValue(joinScreen, "_loadingFriendsIndicator") as Control;
        var loadingOverlay = GetInstanceFieldValue(joinScreen, "_loadingOverlay") as Control;
        bool loading = (loadingFriends != null && loadingFriends.Visible)
                       || (loadingOverlay != null && loadingOverlay.Visible);
        result["loading"] = loading;

        var noFriendsLabel = GetInstanceFieldValue(joinScreen, "_noFriendsLabel") as Control;
        bool noFriends = noFriendsLabel != null && noFriendsLabel.Visible;
        result["no_friends"] = noFriends;

        var friends = new List<Dictionary<string, object?>>();
        var options = new List<Dictionary<string, object?>>();

        var buttonContainer = GetInstanceFieldValue(joinScreen, "_buttonContainer") as Control;
        if (buttonContainer != null)
        {
            int index = 0;
            foreach (var child in buttonContainer.GetChildren())
            {
                if (child is NJoinFriendButton friendBtn)
                {
                    string? name = null;
                    try { name = PlatformUtil.GetPlayerName(PlatformUtil.PrimaryPlatform, friendBtn.PlayerId); }
                    catch { }

                    friends.Add(new Dictionary<string, object?>
                    {
                        ["index"] = index,
                        ["name"] = name,
                        ["player_id"] = friendBtn.PlayerId.ToString(),
                        ["enabled"] = friendBtn.IsEnabled
                    });
                    options.Add(new Dictionary<string, object?>
                    {
                        ["name"] = $"join_{index}",
                        ["enabled"] = friendBtn.IsEnabled
                    });
                    index++;
                }
            }
        }
        result["friends"] = friends;

        var refreshBtn = GetInstanceFieldValue(joinScreen, "_refreshButton") as NClickableControl;
        if (refreshBtn != null && IsNodeVisible(refreshBtn))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "refresh",
                ["enabled"] = refreshBtn.IsEnabled && !loading
            });
        }
        AddMenuOptionIfVisible(options, joinScreen, "_backButton", "back");

        if (fastMp)
        {
            result["message"] = loading
                ? "FastMP join flow is connecting to localhost:33771..."
                : "FastMP mode (no Steam): join screen auto-connects to localhost:33771.";
        }
        else if (loading)
        {
            result["message"] = "Refreshing friend list...";
        }
        else if (noFriends)
        {
            result["message"] = "No friends with open lobbies. Use 'refresh' to retry, or 'back' to return.";
        }
        else
        {
            result["message"] = "Pick a friend to join, or 'refresh' to update the list.";
        }

        result["options"] = options;
    }

    private static void AddMultiplayerLoadLobbyMenuState(
        Dictionary<string, object?> result,
        NMultiplayerLoadGameScreen loadLobby)
    {
        result["state_type"] = "menu";
        result["menu_screen"] = "multiplayer_load_lobby";

        var lobby = GetInstanceFieldValue(loadLobby, "_runLobby") as LoadRunLobby;
        if (lobby != null)
        {
            var info = new Dictionary<string, object?>
            {
                ["type"] = lobby.NetService.Type switch
                {
                    NetGameType.Host => "host",
                    NetGameType.Client => "client",
                    _ => lobby.NetService.Type.ToString().ToLowerInvariant()
                },
                ["game_mode"] = lobby.GameMode.ToString().ToLowerInvariant(),
                ["ascension"] = lobby.Run?.Ascension ?? 0,
                ["act"] = (lobby.Run?.CurrentActIndex ?? 0) + 1,
                ["floor"] = lobby.Run?.VisitedMapCoords?.Count ?? 0
            };

            try
            {
                var localPlayer = lobby.Run?.Players?.FirstOrDefault(p => p.NetId == lobby.NetService.NetId);
                if (localPlayer != null)
                {
                    info["character_id"] = localPlayer.CharacterId?.Entry;
                    info["current_hp"] = localPlayer.CurrentHp;
                    info["max_hp"] = localPlayer.MaxHp;
                    info["gold"] = localPlayer.Gold;
                }
            }
            catch { }

            info["expected_player_count"] = lobby.Run?.Players?.Count ?? 0;
            info["connected_player_count"] = lobby.PlayerIds?.Count() ?? 0;

            // LoadRunLobby no longer exposes IsAboutToBeginGame in the public game API,
            // so derive the same readiness summary from connected players and ready flags.
            // Without these fields, FormatLobbyMarkdown printed "All ready: false" unconditionally for load lobbies.
            bool aboutToBegin = false;
            try
            {
                var runPlayers = lobby.Run?.Players;
                var connectedPlayerIds = lobby.PlayerIds;
                aboutToBegin = runPlayers != null
                    && connectedPlayerIds != null
                    && runPlayers.Count > 0
                    && runPlayers.All(player => connectedPlayerIds.Contains(player.NetId) && lobby.IsPlayerReady(player.NetId));
            }
            catch { }
            info["all_ready"] = aboutToBegin;
            info["is_about_to_begin"] = aboutToBegin;

            // Per-player ready/connected breakdown
            var players = new List<Dictionary<string, object?>>();
            try
            {
                if (lobby.Run?.Players != null)
                {
                    foreach (var sp in lobby.Run.Players)
                    {
                        bool isConnected = lobby.PlayerIds?.Contains(sp.NetId) ?? false;
                        bool isReady = false;
                        try { isReady = lobby.IsPlayerReady(sp.NetId); } catch { }
                        players.Add(new Dictionary<string, object?>
                        {
                            ["id"] = sp.NetId.ToString(),
                            ["is_local"] = sp.NetId == lobby.NetService.NetId,
                            ["character_id"] = sp.CharacterId?.Entry,
                            ["is_connected"] = isConnected,
                            ["is_ready"] = isReady,
                            ["platform_name"] = SafeGetPlayerName(lobby.NetService.Platform, sp.NetId)
                        });
                    }
                }
            }
            catch { }
            info["players"] = players;

            result["lobby"] = info;
        }

        var options = new List<Dictionary<string, object?>>();

        var confirmBtn = GetInstanceFieldValue(loadLobby, "_confirmButton") as NClickableControl;
        if (confirmBtn != null && IsNodeVisible(confirmBtn))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "confirm",
                ["enabled"] = confirmBtn.IsEnabled
            });
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "embark",
                ["enabled"] = confirmBtn.IsEnabled
            });
        }

        var backBtn2 = GetInstanceFieldValue(loadLobby, "_backButton") as NClickableControl;
        if (backBtn2 != null && IsNodeVisible(backBtn2))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "back",
                ["enabled"] = backBtn2.IsEnabled
            });
        }

        var unreadyBtn2 = GetInstanceFieldValue(loadLobby, "_unreadyButton") as NClickableControl;
        if (unreadyBtn2 != null && IsNodeVisible(unreadyBtn2))
        {
            options.Add(new Dictionary<string, object?>
            {
                ["name"] = "unready",
                ["enabled"] = unreadyBtn2.IsEnabled
            });
        }

        result["options"] = options;
        result["message"] = "Multiplayer load lobby. Confirm to ready up; once everyone is connected and ready, the run resumes.";
    }

    private static Dictionary<string, object?> BuildBattleState(RunState runState, CombatRoom combatRoom)
    {
        var combatState = CombatManager.Instance.DebugOnlyGetState();
        var battle = new Dictionary<string, object?>();

        if (combatState == null)
        {
            battle["error"] = "Combat state unavailable";
            return battle;
        }

        battle["round"] = combatState.RoundNumber;
        battle["turn"] = combatState.CurrentSide.ToString().ToLower();
        battle["is_play_phase"] = IsPlayPhase(combatState);

        // Enemies
        var enemies = new List<Dictionary<string, object?>>();
        var entityCounts = new Dictionary<string, int>();
        foreach (var creature in combatState.Enemies)
        {
            if (creature.IsAlive)
            {
                enemies.Add(BuildEnemyState(creature, entityCounts));
            }
        }
        battle["enemies"] = enemies;

        return battle;
    }

    private static Dictionary<string, object?> BuildPlayerState(Player player)
    {
        var state = new Dictionary<string, object?>();
        var creature = player.Creature;
        var combatState = player.PlayerCombatState;

        state["character"] = SafeGetText(() => player.Character.Title);
        state["character_id"] = player.Character.Id.Entry;
        state["hp"] = creature.CurrentHp;
        state["max_hp"] = creature.MaxHp;
        state["block"] = creature.Block;

        // PlayerCombatState can linger after combat while on map/rest/shop. Energy/MaxEnergy getters
        // run hooks (e.g. Hook.ModifyMaxEnergy) that null-ref without a live combat - only serialize
        // combat fields when a fight is actually in progress.
        if (combatState != null && CombatManager.Instance.IsInProgress)
        {
            state["energy"] = combatState.Energy;
            state["max_energy"] = combatState.MaxEnergy;

            // Stars (The Regent's resource, conditionally shown)
            if (player.Character.ShouldAlwaysShowStarCounter || combatState.Stars > 0)
            {
                state["stars"] = combatState.Stars;
            }

            if (combatState.Arrows.Count > 0)
            {
                state["available_arrow_count"] = combatState.AvailableArrowCount;
                state["arrows"] = combatState.Arrows.Select((arrow, index) => new Dictionary<string, object?>
                {
                    ["index"] = index,
                    ["status"] = arrow.Status.ToString().ToLowerInvariant(),
                    ["is_available"] = arrow.IsAvailable
                }).ToList();
            }

            // Hand
            var hand = new List<Dictionary<string, object?>>();
            int cardIndex = 0;
            foreach (var card in combatState.Hand.Cards)
            {
                hand.Add(BuildCardState(card, cardIndex));
                cardIndex++;
            }
            state["hand"] = hand;

            // Pile counts
            state["draw_pile_count"] = combatState.DrawPile.Cards.Count;
            state["discard_pile_count"] = combatState.DiscardPile.Cards.Count;
            state["exhaust_pile_count"] = combatState.ExhaustPile.Cards.Count;

            // Pile contents (draw pile sorted by rarity then card ID, matching in-game display)
            var drawCards = combatState.DrawPile.Cards.ToList();
            drawCards.Sort((c1, c2) => c1.Rarity != c2.Rarity
                ? c1.Rarity.CompareTo(c2.Rarity)
                : string.Compare(c1.Id.Entry, c2.Id.Entry, StringComparison.Ordinal));
            state["draw_pile"] = BuildPileCardList(drawCards, PileType.Draw);
            // True draw order (top of pile first) - un-sorted, for AI planning
            state["draw_pile_order"] = BuildPileCardList(combatState.DrawPile.Cards, PileType.Draw);
            state["discard_pile"] = BuildPileCardList(combatState.DiscardPile.Cards, PileType.Discard);
            state["exhaust_pile"] = BuildPileCardList(combatState.ExhaustPile.Cards, PileType.Exhaust);

            // Orbs
            var orbQueue = combatState.OrbQueue;
            if (orbQueue != null && orbQueue.Capacity > 0)
            {
                var orbs = new List<Dictionary<string, object?>>();
                foreach (var orb in orbQueue.Orbs)
                {
                    // Populate SmartDescription placeholders with Focus-modified values,
                    // mirroring OrbModel.HoverTips getter (OrbModel.cs:92-94)
                    string? description = SafeGetText(() =>
                    {
                        var desc = orb.SmartDescription;
                        desc.Add("energyPrefix", orb.Owner.Character.CardPool.Title);
                        desc.Add("Passive", orb.PassiveVal);
                        desc.Add("Evoke", orb.EvokeVal);
                        return desc;
                    });
                    orbs.Add(new Dictionary<string, object?>
                    {
                        ["id"] = orb.Id.Entry,
                        ["name"] = SafeGetText(() => orb.Title),
                        ["description"] = description,
                        ["passive_val"] = orb.PassiveVal,
                        ["evoke_val"] = orb.EvokeVal,
                        ["keywords"] = BuildHoverTips(orb.HoverTips)
                    });
                }
                state["orbs"] = orbs;
                state["orb_slots"] = orbQueue.Capacity;
                state["orb_empty_slots"] = orbQueue.Capacity - orbQueue.Orbs.Count;
            }

            // Pets (Osty for Necrobinder)
            var pets = BuildPetsState(player);
            if (pets.Count > 0)
            {
                state["pets"] = pets;
            }
        }

        state["gold"] = player.Gold;

        // Out-of-combat decisions also need the real deck composition. Previously
        // the full deck was only indirectly visible during combat, so card-reward
        // decisions were asked to "consider the deck" without actually receiving it.
        var deck = new List<Dictionary<string, object?>>();
        try
        {
            int deckIndex = 0;
            foreach (var card in player.Deck.Cards)
            {
                var cardData = BuildCardInfo(card);
                if (player.RunState is RunState actualRunState)
                    AddMasterDeckIdentity(cardData, actualRunState, card);
                else
                {
                    cardData["identity_status"] = "Unresolved";
                    cardData["identity_reason"] = "Current player run state is not an authoritative RunState";
                }
                cardData["index"] = deckIndex++;
                deck.Add(cardData);
            }
        }
        catch { }
        state["deck"] = deck;

        // Powers (status effects)
        state["status"] = BuildPowersState(creature);

        // 玩家遗物（含启用/失效状态与蜡制熔化标记，供决策端识别已消耗遗物）
        var relics = new List<Dictionary<string, object?>>();
        foreach (var relic in player.Relics)
        {
            var entry = new Dictionary<string, object?>
            {
                ["id"] = relic.Id.Entry,
                ["name"] = SafeGetText(() => relic.Title),
                ["description"] = SafeGetText(() => relic.DynamicDescription),
                ["counter"] = relic.ShowCounter ? relic.DisplayAmount : null,
                ["status"] = relic.Status.ToString(),
                ["keywords"] = BuildHoverTips(relic.HoverTipsExcludingRelic)
            };
            if (relic.IsMelted) entry["is_melted"] = true;
            relics.Add(entry);
        }
        state["relics"] = relics;

        // Potions
        var potions = new List<Dictionary<string, object?>>();
        int slotIndex = 0;
        foreach (var potion in player.PotionSlots)
        {
            if (potion != null)
            {
                potions.Add(new Dictionary<string, object?>
                {
                    ["id"] = potion.Id.Entry,
                    ["name"] = SafeGetText(() => potion.Title),
                    ["description"] = SafeGetText(() => potion.DynamicDescription),
                    ["slot"] = slotIndex,
                    ["can_use_in_combat"] = potion.Usage == PotionUsage.CombatOnly || potion.Usage == PotionUsage.AnyTime,
                    ["can_use_outside_combat"] = !CombatManager.Instance.IsInProgress && potion.Usage == PotionUsage.AnyTime
                        && potion.PassesCustomUsabilityCheck && !potion.IsQueued && !player.Creature.IsDead,
                    ["out_of_combat_use"] = BuildPotionMerchantUse(player, potion, slotIndex),
                    ["target_type"] = potion.TargetType.ToString(),
                    ["keywords"] = BuildHoverTips(potion.ExtraHoverTips)
                });
            }
            slotIndex++;
        }
        state["potions"] = potions;
        state["max_potion_slots"] = player.MaxPotionCount;

        // 娇嫩蕨草：药水在下一场战斗开始时会被补齐，因此按瓶机会成本要降到 0，
        // 否则求解器会把可再生药水一路囤到死。
        DelicateFrondPotionRule.Tick(player);

        return state;
    }

    private static string GetCostDisplay(CardModel card)
        => card.EnergyCost.CostsX ? "X" : card.EnergyCost.GetAmountToSpend().ToString();

    private static string? GetStarCostDisplay(CardModel card)
    {
        if (card.HasStarCostX) return "X";
        if (card.CurrentStarCost >= 0) return card.GetStarCostWithModifiers().ToString();
        return null;
    }

    /// <summary>
    /// Builds the common card display fields shared across all card serialization contexts.
    /// Callers merge context-specific fields (e.g. index, can_play, target_type) on top.
    /// </summary>
    private static Dictionary<string, object?> BuildCardInfo(
        CardModel card,
        PileType pile = PileType.None,
        RunState? runState = null)
    {
        var info = new Dictionary<string, object?>
        {
            ["id"] = card.Id.Entry,
            ["name"] = SafeGetText(() => card.Title),
            ["type"] = card.Type.ToString(),
            ["cost"] = GetCostDisplay(card),
            ["star_cost"] = GetStarCostDisplay(card),
            ["description"] = SafeGetCardDescription(card, pile),
            ["rarity"] = card.Rarity.ToString(),
            ["is_upgraded"] = card.IsUpgraded,
            ["upgrades"] = card.CurrentUpgradeLevel,
            // Export the game's authoritative legality predicates.  Out-of-
            // combat target selection must not infer removability or
            // transformability from card ids, names, positions, or text.
            ["is_removable"] = card.IsRemovable,
            ["is_transformable"] = card.IsTransformable,
            ["is_upgradable"] = card.IsUpgradable,
            // 万花筒/跨职业奖励可能把其他角色牌混进来。保留实际牌池类型，
            // 让外部决策器能够区分当前职业牌、其他职业牌和无色牌。
            ["card_pool"] = card.VisualCardPool?.GetType().Name,
            ["keywords"] = BuildHoverTips(card.HoverTips)
        };
        if (card.Enchantment != null)
        {
            var enchantment = card.Enchantment;
            info["enchantments"] = new List<Dictionary<string, object?>>
            {
                new()
                {
                    ["id"] = enchantment.Id.Entry,
                    ["canonical_name"] = enchantment.GetType().Name,
                    ["localized_name"] = SafeGetText(() => enchantment.Title),
                    ["amount"] = enchantment.Amount,
                    ["status"] = enchantment.Status.ToString(),
                }
            };
        }
        else
        {
            // The current CardModel contract permits zero or one enchantment.
            info["enchantments"] = new List<Dictionary<string, object?>>();
        }

        // Upgrade selection previously exposed only the current card text.
        // Build the same temporary upgraded clone used by the game's upgrade
        // preview, so external decision makers can score the actual change
        // without mutating the live deck or consuming the upgrade.
        if (runState != null && card.IsUpgradable && !card.IsUpgraded)
        {
            try
            {
                var upgraded = runState.CloneCard(card);
                upgraded.UpgradeInternal(false);
                info["upgrade_name"] = SafeGetText(() => upgraded.Title);
                info["upgrade_description"] = SafeGetCardDescription(upgraded, pile);
                info["upgrade_cost"] = GetCostDisplay(upgraded);
                info["upgrade_keywords"] = BuildHoverTips(upgraded.HoverTips);
            }
            catch (Exception ex)
            {
                GD.PrintErr($"[STS2 MCP] failed to build upgrade preview for {card.Id.Entry}: {ex.Message}");
            }
        }

        return info;
    }

    private static Dictionary<string, object?> BuildCardState(CardModel card, int index)
    {
        card.CanPlay(out var unplayableReason, out _);

        var state = BuildCardInfo(card);
        state["index"] = index;
        state["description"] = SafeGetCardDescription(card); // hand cards use default pile
        state["target_type"] = card.TargetType.ToString();
        state["can_play"] = unplayableReason == UnplayableReason.None;
        state["unplayable_reason"] = unplayableReason != UnplayableReason.None ? unplayableReason.ToString() : null;
        return state;
    }

    private static void AddPreviewCardsFromContainer(
        Godot.Control? container,
        List<Dictionary<string, object?>> previewCards)
    {
        if (container?.Visible != true)
            return;

        var cardHolders = FindAllSortedByPosition<NCardHolder>(container);
        if (cardHolders.Count > 0)
        {
            foreach (var holder in cardHolders)
            {
                var card = holder.CardModel;
                if (card == null) continue;

                var cardInfo = BuildCardInfo(card);
                cardInfo["index"] = previewCards.Count;
                previewCards.Add(cardInfo);
            }
            return;
        }

        foreach (var holder in FindAll<NPreviewCardHolder>(container))
        {
            var card = holder.CardModel;
            if (card == null) continue;

            var cardInfo = BuildCardInfo(card);
            cardInfo["index"] = previewCards.Count;
            previewCards.Add(cardInfo);
        }
    }

    private static List<Dictionary<string, object?>> BuildPileCardList(IEnumerable<CardModel> cards, PileType pile)
    {
        var list = new List<Dictionary<string, object?>>();
        foreach (var card in cards)
        {
            // Pile cards only need a subset - keep it lightweight
            list.Add(new Dictionary<string, object?>
            {
                ["name"] = SafeGetText(() => card.Title),
                ["cost"] = GetCostDisplay(card),
                ["star_cost"] = GetStarCostDisplay(card),
                ["description"] = SafeGetCardDescription(card, pile)
            });
        }
        return list;
    }

    private static Dictionary<string, object?> BuildEnemyState(Creature creature, Dictionary<string, int> entityCounts)
    {
        var monster = creature.Monster;
        string baseId = monster?.Id.Entry ?? "unknown";

        // Generate entity_id like "jaw_worm_0"
        if (!entityCounts.TryGetValue(baseId, out int count))
            count = 0;
        entityCounts[baseId] = count + 1;
        string entityId = $"{baseId}_{count}";

        var state = new Dictionary<string, object?>
        {
            ["entity_id"] = entityId,
            ["combat_id"] = creature.CombatId,
            ["name"] = SafeGetText(() => monster?.Title),
            ["hp"] = creature.CurrentHp,
            ["max_hp"] = creature.MaxHp,
            ["block"] = creature.Block,
            ["status"] = BuildPowersState(creature)
        };

        // Intents
        if (monster?.NextMove is MoveState moveState)
        {
            var intents = new List<Dictionary<string, object?>>();
            foreach (var intent in moveState.Intents)
            {
                var intentData = new Dictionary<string, object?>
                {
                    ["type"] = intent.IntentType.ToString()
                };
                try
                {
                    var targets = creature.CombatState?.PlayerCreatures;
                    if (targets != null)
                    {
                        string label = intent.GetIntentLabel(targets, creature).GetFormattedText();
                        intentData["label"] = StripRichTextTags(label);

                        var hoverTip = intent.GetHoverTip(targets, creature);
                        if (hoverTip.Title != null)
                            intentData["title"] = StripRichTextTags(hoverTip.Title);
                        if (hoverTip.Description != null)
                            intentData["description"] = StripRichTextTags(hoverTip.Description);
                    }
                }
                catch { /* intent label may fail for some types */ }
                intents.Add(intentData);
            }
            state["intents"] = intents;
        }

        return state;
    }

    private static Dictionary<string, object?> BuildEventState(EventRoom eventRoom, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        // EventRoom.CanonicalEvent is only the shared template and normally has
        // no Owner. EventOptionPrediction needs the local mutable event because
        // it carries the active player and event RNG context.
        var eventModel = eventRoom.LocalMutableEvent ?? eventRoom.CanonicalEvent;
        bool isAncient = eventModel is AncientEventModel;
        state["event_id"] = eventModel.Id.Entry;
        state["event_name"] = SafeGetText(() => eventModel.Title);
        state["is_ancient"] = isAncient;

        // Check dialogue state for ancients
        bool inDialogue = false;
        var uiRoom = NEventRoom.Instance;
        if (isAncient && uiRoom != null)
        {
            var ancientLayout = FindFirst<NAncientEventLayout>(uiRoom);
            if (ancientLayout != null)
            {
                var hitbox = ancientLayout.GetNodeOrNull<NClickableControl>("%DialogueHitbox");
                inDialogue = hitbox != null && hitbox.Visible && hitbox.IsEnabled;
            }
        }
        state["in_dialogue"] = inDialogue;

        // Event body text
        state["body"] = SafeGetText(() => eventModel.Description);

        // Options from UI
        var options = new List<Dictionary<string, object?>>();
        if (uiRoom != null)
        {
            var buttons = FindAll<NEventOptionButton>(uiRoom);
            var pageToken = EventPageToken(eventModel, buttons);
            int index = 0;
            foreach (var button in buttons)
            {
                var opt = button.Option;
                var optData = new Dictionary<string, object?>
                {
                    ["index"] = index,
                    // EventOption 没有独立的 OptionId；TextKey 是当前选项
                    // 可用于和 AncientPrediction 绑定的稳定身份。两者都暴露，
                    // 让上层在不同版本字段名下仍能安全匹配，绝不默认按顺序错绑。
                    ["text_key"] = SafeGetText(() => opt.TextKey),
                    ["option_id"] = SafeGetText(() => opt.TextKey),
                    ["title"] = SafeGetText(() => opt.Title),
                    ["description"] = SafeGetText(() => opt.Description),
                    ["is_locked"] = opt.IsLocked,
                    ["is_proceed"] = opt.IsProceed,
                    ["was_chosen"] = opt.WasChosen
                };
                if (opt.Relic != null)
                {
                    optData["relic_id"] = SafeGetText(() => opt.Relic.Id.Entry);
                    optData["relic_name"] = SafeGetText(() => opt.Relic.Title);
                    optData["relic_description"] = SafeGetText(() => opt.Relic.DynamicDescription);
                }
                optData["keywords"] = BuildHoverTips(opt.HoverTips);
                // RandomForeseer event option prediction (what choosing this option will yield)
                AddEventOptionPrediction(optData, eventModel, opt, pageToken);
                // Bind C3.2 map-oracle facts to this exact live option.  The
                // source prediction list is keyed by AncientId/TextKey, never
                // by display/index order.
                if (isAncient && state.TryGetValue("ancient_prediction", out var rawMapPredictions)
                    && rawMapPredictions is List<Dictionary<string, object?>> mapPredictions)
                {
                    var mapPrediction = mapPredictions.FirstOrDefault(prediction =>
                        string.Equals(prediction.GetValueOrDefault("SourceOptionTextKey")?.ToString(),
                            optData.GetValueOrDefault("text_key")?.ToString(), StringComparison.Ordinal));
                    if (mapPrediction?.GetValueOrDefault("ancient_map_facts") is Dictionary<string, object?> mapFacts)
                        optData["ancient_map_facts"] = mapFacts;
                }
                options.Add(optData);
                index++;
            }
            state["page_token"] = pageToken;
            state["page_token_type"] = "DERIVED_PAGE_TOKEN";
            if (isAncient && state.TryGetValue("ancient_prediction", out var rawAncientPrediction)
                && rawAncientPrediction is List<Dictionary<string, object?>> ancientPredictions)
            {
                // Bind predictions to the exact live page and TextKey.  The
                // predictor list is generated from a cloned Ancient model;
                // it is never paired by position.
                foreach (var prediction in ancientPredictions)
                {
                    prediction["AncientId"] = eventModel.Id.Entry;
                    prediction["PageToken"] = state["page_token"];
                    prediction["SourceOptionTextKey"] = prediction.TryGetValue("SourceOptionTextKey", out var key)
                        ? key : prediction.GetValueOrDefault("text_key");
                }
            }
            if (isAncient)
            {
                foreach (var optionData in options)
                {
                    if (optionData.TryGetValue("ancient_rng_facts", out var rawFacts)
                        && rawFacts is Dictionary<string, object?> facts)
                    {
                        facts["AncientId"] = eventModel.Id.Entry;
                        facts["PageToken"] = state["page_token"];
                        facts["SourceOptionTextKey"] = optionData.GetValueOrDefault("text_key");
                        facts["RelicId"] = optionData.GetValueOrDefault("relic_id");
                    }
                    if (optionData.TryGetValue("ancient_map_facts", out var rawMapFacts)
                        && rawMapFacts is Dictionary<string, object?> mapFacts)
                    {
                        mapFacts["AncientId"] = eventModel.Id.Entry;
                        mapFacts["PageToken"] = state["page_token"];
                        mapFacts["SourceOptionTextKey"] = optionData.GetValueOrDefault("text_key");
                        mapFacts["RelicId"] = optionData.GetValueOrDefault("relic_id");
                    }
                }
            }
        }
        state["options"] = options;

        return state;
    }

    private static Dictionary<string, object?> BuildFakeMerchantState(EventRoom eventRoom, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        // LocalMutableEvent 持有带库存的逐玩家可变副本，CanonicalEvent 是共享模板；
        // 房间切换窗口里 LocalMutableEvent 可能残留上一个事件，as 失败必须回退到 CanonicalEvent。
        var fakeMerchant = eventRoom.LocalMutableEvent as FakeMerchant
            ?? eventRoom.CanonicalEvent as FakeMerchant;
        if (fakeMerchant == null)
        {
            // 两个模型都不是 FakeMerchant：返回可解析的降级状态，避免 /state 在切换瞬间直接 500。
            state["event_id"] = "FAKE_MERCHANT";
            state["event_name"] = "";
            state["started_fight"] = false;
            state["shop"] = new Dictionary<string, object?>
            {
                ["items"] = new List<Dictionary<string, object?>>(),
                ["inventory_open"] = null,
                ["can_proceed"] = false,
                ["error"] = "Fake merchant event model is not ready yet; retry in a moment."
            };
            return state;
        }

        state["event_id"] = fakeMerchant.Id.Entry;
        state["event_name"] = SafeGetText(() => fakeMerchant.Title);
        state["started_fight"] = fakeMerchant.StartedFight;

        // Find the NFakeMerchant UI node
        var uiRoom = NEventRoom.Instance;
        NFakeMerchant? fakeMerchantNode = null;
        if (uiRoom != null)
            fakeMerchantNode = FindFirst<NFakeMerchant>(uiRoom);

        if (fakeMerchant.StartedFight)
        {
            // After the foul potion fight, merchant is gone - just show proceed
            state["shop"] = new Dictionary<string, object?>
            {
                ["items"] = new List<Dictionary<string, object?>>(),
                ["can_proceed"] = true
            };
            state["message"] = "The fake merchant has been defeated. Proceed to map.";
            return state;
        }

        // Build shop inventory from the FakeMerchant model
        var shopState = BuildFakeMerchantShopItems(fakeMerchant.Inventory);
        shopState["inventory_open"] = fakeMerchantNode?.Inventory?.IsOpen;
        shopState["merchant_potion_in_progress"] = _pollutedPotionTargeting;

        // Proceed button
        if (fakeMerchantNode != null)
        {
            var proceedButton = FindFirst<NProceedButton>(fakeMerchantNode);
            var fmInventory = FindFirst<NMerchantInventory>(fakeMerchantNode);
            shopState["can_proceed"] = (proceedButton?.IsEnabled ?? false) || fmInventory?.IsOpen == true;
        }
        else
        {
            shopState["can_proceed"] = false;
        }

        state["shop"] = shopState;
        return state;
    }

    private static Dictionary<string, object?> BuildFakeMerchantShopItems(MerchantInventory? inventory)
    {
        var state = new Dictionary<string, object?>();

        state["purchase_in_progress"] = inventory != null && (bool)(GetInstanceFieldValue(inventory, "_purchaseInFlight") ?? false);
        if (inventory == null)
        {
            state["items"] = new List<Dictionary<string, object?>>();
            state["error"] = "Fake merchant inventory is not ready yet; retry in a moment.";
            return state;
        }

        var items = new List<Dictionary<string, object?>>();
        int index = 0;

        // FakeMerchant only sells relics (no cards, potions, or card removal)
        foreach (var entry in inventory.RelicEntries)
        {
            var item = new Dictionary<string, object?>
            {
                ["index"] = index,
                ["category"] = "relic",
                ["price"] = entry.Cost,
                ["is_stocked"] = entry.IsStocked,
                ["can_afford"] = entry.EnoughGold
            };
            if (entry.Model is { } relic)
            {
                item["relic_id"] = relic.Id.Entry;
                item["relic_name"] = SafeGetText(() => relic.Title);
                item["relic_description"] = SafeGetText(() => relic.DynamicDescription);
                item["keywords"] = BuildHoverTips(relic.HoverTipsExcludingRelic);
            }
            items.Add(item);
            index++;
        }

        state["items"] = items;
        return state;
    }

    private static Dictionary<string, object?> BuildRestSiteState(RestSiteRoom restSiteRoom, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        var options = new List<Dictionary<string, object?>>();
        int index = 0;
        var restPlayer = LocalContext.GetMe(runState);
        foreach (var opt in restSiteRoom.Options)
        {
            var optionData = new Dictionary<string, object?>
            {
                ["index"] = index,
                ["id"] = opt.OptionId,
                ["name"] = SafeGetText(() => opt.Title),
                ["description"] = SafeGetText(() => opt.Description),
                ["is_enabled"] = opt.IsEnabled
            };
            // 铲子挖掘：RandomForeseer 能克隆 RNG 预测出具体遗物，供本地评分与人格决策使用。
            if (string.Equals(opt.OptionId, "DIG", StringComparison.OrdinalIgnoreCase))
            {
                var player = restPlayer ?? GetPredictionPlayer();
                var prediction = player == null ? null : PredictDigRelic(player);
                if (prediction != null)
                {
                    optionData["predicted_relic"] = prediction;
                    optionData["prediction_source"] = "RandomForeseer";
                }
                else
                {
                    optionData["prediction_source"] = "RandomForeseerUnavailable";
                }
            }
            options.Add(optionData);
            index++;
        }
        state["options"] = options;

        var proceedButton = NRestSiteRoom.Instance?.ProceedButton;
        state["can_proceed"] = proceedButton?.IsEnabled ?? false;

        return state;
    }

    /// <summary>
    /// 用 RandomForeseer 的克隆 RNG 预测铲子挖到的遗物。预测失败返回 null，绝不编造结果。
    /// PredictRelicRewards 在玩家 RNG 与 RelicGrabBag 的克隆上运行，不会推进真实 RNG。
    /// 这里走反射，避免 Workshop 版本差异导致整个状态导出失败。
    /// </summary>
    private static Dictionary<string, object?>? PredictDigRelic(Player player)
    {
        try
        {
            var type = Type.GetType("RandomForeseer.OutOfCombat.OutOfCombatPredictionUtils, RandomForeseer")
                ?? AppDomain.CurrentDomain.GetAssemblies()
                    .Select(a => a.GetType("RandomForeseer.OutOfCombat.OutOfCombatPredictionUtils", throwOnError: false))
                    .FirstOrDefault(t => t != null);
            var method = type?.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
                .FirstOrDefault(m => m.Name == "PredictRelicRewards"
                    && m.GetParameters().Length == 2
                    && typeof(Player).IsAssignableFrom(m.GetParameters()[0].ParameterType)
                    && m.GetParameters()[1].ParameterType == typeof(int));
            if (method == null) return null;
            if (method.Invoke(null, new object?[] { player, 1 }) is not System.Collections.IEnumerable rewards) return null;
            RelicModel? relic = null;
            foreach (var raw in rewards)
            {
                relic = raw as RelicModel;
                break;
            }
            if (relic == null) return null;
            var id = SafeGetText(() => relic.Id.Entry);
            if (string.IsNullOrWhiteSpace(id)) return null;
            return new Dictionary<string, object?>
            {
                ["id"] = id,
                ["name"] = SafeGetText(() => relic.Title),
                ["description"] = SafeGetText(() => relic.DynamicDescription),
                ["tier"] = SafeGetText(() => relic.Rarity.ToString()),
            };
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Dig prediction failed: {ex.Message}");
            return null;
        }
    }

    private static (List<string> texts, List<Dictionary<string, object?>> structured)? PredictBlitzShopEntry(BlitzMerchantEntry blitz)
    {
        try
        {
            var player = ((MerchantEntry)blitz).Player;
            if (player == null) return null;

            var assemblies = AppDomain.CurrentDomain.GetAssemblies();
            var predType = Type.GetType("RandomForeseer.OutOfCombat.BlitzMerchantPrediction, RandomForeseer")
                ?? assemblies.Select(a => a.GetType("RandomForeseer.OutOfCombat.BlitzMerchantPrediction", throwOnError: false)).FirstOrDefault(t => t != null);
            var ctxType = Type.GetType("RandomForeseer.Common.RunPredictionContext, RandomForeseer")
                ?? assemblies.Select(a => a.GetType("RandomForeseer.Common.RunPredictionContext", throwOnError: false)).FirstOrDefault(t => t != null);
            if (predType == null || ctxType == null) return null;

            var predictMethod = predType.GetMethod(
                "Predict",
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static,
                null,
                new[] { typeof(BlitzMerchantEntry), ctxType },
                null);
            if (predictMethod == null) return null;

            var context = Activator.CreateInstance(ctxType, player);
            if (context == null) return null;

            if (predictMethod.Invoke(null, new object?[] { blitz, context }) is not System.Collections.IEnumerable rewards)
                return null;

            var texts = new List<string>();
            var structured = new List<Dictionary<string, object?>>();
            var isRandomUpgrade = blitz is BlitzMerchantRandomCardUpgradesEntry;

            foreach (var reward in rewards)
            {
                if (reward == null) continue;
                var kindName = reward.GetType().Name;
                if (kindName == "Card")
                {
                    if (reward.GetType().GetProperty("Model")?.GetValue(reward) is not CardModel card) continue;
                    var info = BuildCardInfo(card);
                    var cardName = SafeGetText(() => card.Title);
                    var isCurse = card.Type == CardType.Curse;
                    var kind = isCurse ? "curse" : isRandomUpgrade ? "random_upgrade" : "card";
                    texts.Add(isCurse ? $"附带诅咒：{cardName}" : isRandomUpgrade ? $"随机升级：{cardName}" : $"获得卡牌：{cardName}");
                    structured.Add(new Dictionary<string, object?> { ["kind"] = kind, ["card"] = info });
                }
                else if (kindName == "CardReward" || kindName == "Transform")
                {
                    if (reward.GetType().GetProperty("Cards")?.GetValue(reward) is not IEnumerable<CardModel> cardsEnum) continue;
                    var cards = cardsEnum.Where(c => c != null).ToList();
                    if (cards.Count == 0) continue;
                    var infos = cards.Select(c => BuildCardInfo(c)).ToList();
                    var names = cards.Select(c =>
                    {
                        var title = SafeGetText(() => c.Title);
                        var enchant = c.Enchantment != null ? SafeGetText(() => c.Enchantment.Title) : "";
                        return string.IsNullOrWhiteSpace(enchant) ? title : $"{title}[{enchant}]";
                    }).ToList();
                    var isTransform = kindName == "Transform";
                    texts.Add(isTransform ? $"变牌结果：{string.Join("、", names)}" : $"卡牌奖励（三选一）：{string.Join("、", names)}");
                    structured.Add(new Dictionary<string, object?> { ["kind"] = isTransform ? "transform" : "card_reward", ["cards"] = infos });
                }
                else if (kindName == "Potion")
                {
                    if (reward.GetType().GetProperty("Model")?.GetValue(reward) is not PotionModel potion) continue;
                    var name = SafeGetText(() => potion.Title);
                    var desc = SafeGetText(() => potion.DynamicDescription);
                    texts.Add($"获得药水：{name}");
                    structured.Add(new Dictionary<string, object?>
                    {
                        ["kind"] = "potion",
                        ["id"] = SafeGetText(() => potion.Id.Entry),
                        ["name"] = name,
                        ["description"] = desc,
                    });
                }
                else if (kindName == "Relic")
                {
                    if (reward.GetType().GetProperty("Model")?.GetValue(reward) is not RelicModel relic) continue;
                    var name = SafeGetText(() => relic.Title);
                    var desc = SafeGetText(() => relic.DynamicDescription);
                    texts.Add(string.IsNullOrWhiteSpace(desc) ? $"获得遗物：{name}" : $"获得遗物：{name}（{desc}）");
                    structured.Add(new Dictionary<string, object?>
                    {
                        ["kind"] = "relic",
                        ["id"] = SafeGetText(() => relic.Id.Entry),
                        ["name"] = name,
                        ["description"] = desc,
                        ["tier"] = SafeGetText(() => relic.Rarity.ToString()),
                    });
                }
            }

            return texts.Count > 0 ? (texts, structured) : null;
        }
        catch (Exception ex)
        {
            GD.PrintErr($"[STS2 MCP] Blitz shop prediction failed: {ex.Message}");
            return null;
        }
    }

    private static Dictionary<string, object?> BuildShopState(MerchantRoom merchantRoom, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        state["inventory_open"] = NMerchantRoom.Instance?.Inventory?.IsOpen;
        state["merchant_potion_in_progress"] = _pollutedPotionTargeting;

        var inventory = RunManager.Instance.MerchantSynchronizer.GetLocalInventory();
        state["purchase_in_progress"] = inventory != null && (bool)(GetInstanceFieldValue(inventory, "_purchaseInFlight") ?? false);
        if (inventory == null)
        {
            state["items"] = new List<Dictionary<string, object?>>();
            state["can_proceed"] = NMerchantRoom.Instance?.ProceedButton?.IsEnabled ?? false;
            state["error"] =
                "Shop inventory is not ready yet (null). Often happens right after entering the merchant from the map; retry in a moment.";
            return state;
        }

        if (runState.GameMode == GameMode.Blitz)
        {
            bool anyPrediction = false;
            state["items"] = inventory.AllEntries.Select((entry, index) =>
            {
                var blitz = (BlitzMerchantEntry)entry;
                var item = new Dictionary<string, object?>
                {
                    ["index"] = index, ["category"] = "blitz", ["price"] = entry.Cost,
                    ["name"] = SafeGetText(() => blitz.Title.GetFormattedText()),
                    ["description"] = SafeGetText(() => blitz.Description.GetFormattedText()),
                    ["is_cursed"] = blitz.IsCursed,
                    ["is_stocked"] = entry.IsStocked, ["can_afford"] = entry.EnoughGold,
                    ["keywords"] = BuildHoverTips(blitz.HoverTips)
                };
                if (entry.IsStocked && inventory.BlitzChoicesRemaining > 0)
                {
                    var pred = PredictBlitzShopEntry(blitz);
                    if (pred != null)
                    {
                        anyPrediction = true;
                        item["predicted"] = pred.Value.texts;
                        item["predicted_structured"] = pred.Value.structured;
                        item["prediction_source"] = "RandomForeseer.BlitzMerchantPrediction";
                    }
                }
                return item;
            }).ToList();
            state["blitz_choices_remaining"] = inventory.BlitzChoicesRemaining;
            state["prediction_available"] = anyPrediction;
            state["can_proceed"] = (NMerchantRoom.Instance?.ProceedButton?.IsEnabled ?? false) || inventory.BlitzChoicesRemaining <= 0;
            return state;
        }

        var items = new List<Dictionary<string, object?>>();
        int index = 0;

        // Cards
        foreach (var entry in inventory.CardEntries)
        {
            var item = new Dictionary<string, object?>
            {
                ["index"] = index,
                ["category"] = "card",
                ["price"] = entry.Cost,
                ["is_stocked"] = entry.IsStocked,
                ["can_afford"] = entry.EnoughGold,
                ["on_sale"] = entry.IsOnSale
            };
            if (entry.CreationResult?.Card is { } card)
            {
                var cardInfo = BuildCardInfo(card);
                item["card_id"] = cardInfo["id"];
                item["card_name"] = cardInfo["name"];
                item["card_type"] = cardInfo["type"];
                item["card_cost"] = cardInfo["cost"];
                item["card_star_cost"] = cardInfo["star_cost"];
                item["card_rarity"] = cardInfo["rarity"];
                item["card_description"] = cardInfo["description"];
                item["card_pool"] = cardInfo["card_pool"];
                item["card_is_upgraded"] = cardInfo["is_upgraded"];
                item["card_upgrades"] = cardInfo["upgrades"];
                item["card_enchantments"] = cardInfo["enchantments"];
                item["keywords"] = cardInfo["keywords"];
            }
            items.Add(item);
            index++;
        }

        // Relics
        foreach (var entry in inventory.RelicEntries)
        {
            var item = new Dictionary<string, object?>
            {
                ["index"] = index,
                ["category"] = "relic",
                ["price"] = entry.Cost,
                ["is_stocked"] = entry.IsStocked,
                ["can_afford"] = entry.EnoughGold
            };
            if (entry.Model is { } relic)
            {
                item["relic_id"] = relic.Id.Entry;
                item["relic_name"] = SafeGetText(() => relic.Title);
                item["relic_description"] = SafeGetText(() => relic.DynamicDescription);
                item["keywords"] = BuildHoverTips(relic.HoverTipsExcludingRelic);
            }
            items.Add(item);
            index++;
        }

        // Potions
        foreach (var entry in inventory.PotionEntries)
        {
            var item = new Dictionary<string, object?>
            {
                ["index"] = index,
                ["category"] = "potion",
                ["price"] = entry.Cost,
                ["is_stocked"] = entry.IsStocked,
                ["can_afford"] = entry.EnoughGold
            };
            if (entry.Model is { } potion)
            {
                item["potion_id"] = potion.Id.Entry;
                item["potion_name"] = SafeGetText(() => potion.Title);
                item["potion_description"] = SafeGetText(() => potion.DynamicDescription);
                item["keywords"] = BuildHoverTips(potion.ExtraHoverTips);
            }
            items.Add(item);
            index++;
        }

        // Card removal
        if (inventory.CardRemovalEntry is { } removal)
        {
            items.Add(new Dictionary<string, object?>
            {
                ["index"] = index,
                ["category"] = "card_removal",
                ["price"] = removal.Cost,
                ["is_stocked"] = removal.IsStocked,
                ["can_afford"] = removal.EnoughGold
            });
        }

        state["items"] = items;

        try {
            var sequence = ReadMerchantSequence(inventory);
            if (sequence != null) state["sequence_prediction"] = sequence;
        } catch {
            // 可选预测程序集的API缺失也不能中断普通货架导出。
            state["sequence_prediction"] = new Dictionary<string, object?> {
                ["status"] = "unavailable", ["reason"] = "merchant_oracle_api_unavailable",
                ["source"] = "RandomForeseer.MerchantRestockPrediction" };
        }
        var proceedButton = NMerchantRoom.Instance?.ProceedButton;
        state["can_proceed"] = (proceedButton?.IsEnabled ?? false) || NMerchantRoom.Instance?.Inventory?.IsOpen == true;

        return state;
    }

    private static Dictionary<string, object?> BuildMapState(RunState runState)
    {
        var state = new Dictionary<string, object?>();

        var map = runState.Map;
        var visitedCoords = runState.VisitedMapCoords;

        // Current position
        if (visitedCoords.Count > 0)
        {
            var cur = visitedCoords[visitedCoords.Count - 1];
            state["current_position"] = new Dictionary<string, object?>
            {
                ["col"] = cur.col, ["row"] = cur.row,
                ["type"] = map.GetPoint(cur)?.PointType.ToString()
            };
        }

        // Visited path
        var visited = new List<Dictionary<string, object?>>();
        foreach (var coord in visitedCoords)
        {
            visited.Add(new Dictionary<string, object?>
            {
                ["col"] = coord.col, ["row"] = coord.row,
                ["type"] = map.GetPoint(coord)?.PointType.ToString()
            });
        }
        state["visited"] = visited;

        // Next options - read travelable state from UI nodes
        var nextOptions = new List<Dictionary<string, object?>>();
        var mapScreen = NMapScreen.Instance;
        if (mapScreen != null && (mapScreen.IsOpen || IsNodeVisible(mapScreen)))
        {
            var travelable = FindAll<NMapPoint>(mapScreen)
                .Where(mp => mp.State == MapPointState.Travelable && mp.Point != null)
                .OrderBy(mp => mp.Point!.coord.col)
                .ToList();

            int index = 0;
            foreach (var nmp in travelable)
            {
                var pt = nmp.Point;
                var option = new Dictionary<string, object?>
                {
                    ["index"] = index,
                    ["col"] = pt.coord.col,
                    ["row"] = pt.coord.row,
                    ["type"] = pt.PointType.ToString()
                };

                // 1-level lookahead
                var children = pt.Children
                    .OrderBy(c => c.coord.col)
                    .Select(c => new Dictionary<string, object?>
                    {
                        ["col"] = c.coord.col, ["row"] = c.coord.row,
                        ["type"] = c.PointType.ToString()
                    }).ToList();
                if (children.Count > 0)
                    option["leads_to"] = children;

                nextOptions.Add(option);
                index++;
            }
        }

        // 隐藏地图页仍须沿用游戏原生可达性，包含有限跨线能力。
        if (nextOptions.Count == 0 && visitedCoords.Count > 0)
        {
            var currentCoord = visitedCoords[visitedCoords.Count - 1];
            var currentPoint = map.GetPoint(currentCoord);
            var visitedSet = visitedCoords.ToHashSet();
            var index = 0;
            foreach (var child in (currentPoint == null ? Enumerable.Empty<MapPoint>() : GetNativeMapTargets(runState, currentPoint))
                .Where(c => !visitedSet.Contains(c.coord))
                .OrderBy(c => c.coord.col)
                .ThenBy(c => c.coord.row))
            {
                var option = new Dictionary<string, object?>
                {
                    ["index"] = index++,
                    ["col"] = child.coord.col,
                    ["row"] = child.coord.row,
                    ["type"] = child.PointType.ToString()
                };
                var leadsTo = child.Children
                    .OrderBy(c => c.coord.col)
                    .ThenBy(c => c.coord.row)
                    .Select(c => new Dictionary<string, object?>
                    {
                        ["col"] = c.coord.col,
                        ["row"] = c.coord.row,
                        ["type"] = c.PointType.ToString()
                    }).ToList();
                if (leadsTo.Count > 0)
                    option["leads_to"] = leadsTo;
                nextOptions.Add(option);
            }
        }
        state["next_options"] = nextOptions;

        // Full map - all nodes organized for planning
        var nodes = new List<Dictionary<string, object?>>();

        // Starting point
        var start = map.StartingMapPoint;
        nodes.Add(BuildMapNode(start, map));

        // Grid nodes
        foreach (var pt in map.GetAllMapPoints())
            nodes.Add(BuildMapNode(pt, map));

        // Boss identity comes from the live act's EncounterModel — BossEncounter
        // throws if the act hasn't finished setup yet, so guard the access.
        EncounterModel? bossEncounter = null;
        try { bossEncounter = runState.Act.BossEncounter; } catch { }
        var secondBossEncounter = runState.Act.SecondBossEncounter;

        var primaryBossId = bossEncounter?.Id?.Entry;
        var primaryBossName = SafeGetText(() => bossEncounter?.Title);
        var bossNode = BuildMapNode(map.BossMapPoint, map);
        AddBossIdentity(bossNode, primaryBossId, primaryBossName);
        nodes.Add(bossNode);

        Dictionary<string, object?>? secondBoss = null;
        if (map.SecondBossMapPoint != null)
        {
            var secondBossId = secondBossEncounter?.Id?.Entry;
            var secondBossName = SafeGetText(() => secondBossEncounter?.Title);
            var secondBossNode = BuildMapNode(map.SecondBossMapPoint, map);
            AddBossIdentity(secondBossNode, secondBossId, secondBossName);
            nodes.Add(secondBossNode);
            secondBoss = BuildBossInfo(map.SecondBossMapPoint, secondBossId, secondBossName);
        }

        state["nodes"] = nodes;
        if (ReadMapTraversal(runState) is { } traversal) state["traversal"] = traversal.Facts;
        var primaryBoss = BuildBossInfo(map.BossMapPoint, primaryBossId, primaryBossName);
        state["boss"] = primaryBoss;
        state["bosses"] = secondBoss != null
            ? new List<Dictionary<string, object?>> { primaryBoss, secondBoss }
            : new List<Dictionary<string, object?>> { primaryBoss };

        return state;
    }

    private static Dictionary<string, object?> BuildBossInfo(MapPoint pt, string? bossId, string? bossName)
    {
        var boss = new Dictionary<string, object?>
        {
            ["col"] = pt.coord.col,
            ["row"] = pt.coord.row
        };
        AddBossIdentity(boss, bossId, bossName);
        return boss;
    }

    private static void AddBossIdentity(Dictionary<string, object?> target, string? bossId, string? bossName)
    {
        if (string.IsNullOrWhiteSpace(bossId))
            return;

        target["id"] = bossId;
        if (!string.IsNullOrWhiteSpace(bossName))
            target["name"] = bossName;
    }

    private static Dictionary<string, object?> BuildMapNode(MapPoint pt, ActMap map)
    {
        return new Dictionary<string, object?>
        {
            ["col"] = pt.coord.col,
            ["row"] = pt.coord.row,
            ["type"] = pt.PointType.ToString(),
            ["children"] = GetOrdinaryMapTargets(map, pt)
                .OrderBy(c => c.coord.col)
                .Select(c => new List<int> { c.coord.col, c.coord.row })
                .ToList()
        };
    }

    private static Dictionary<string, object?> BuildRewardsState(NRewardsScreen rewardsScreen, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        // Reward items
        var rewardButtons = FindAll<NRewardButton>(rewardsScreen);
        var items = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var button in rewardButtons)
        {
            if (button.Reward == null || !button.IsEnabled) continue;
            var reward = button.Reward;

            var item = new Dictionary<string, object?>
            {
                ["reward_id"] = button.GetInstanceId().ToString(),
                ["index"] = index,
                ["type"] = GetRewardTypeName(reward),
                ["description"] = SafeGetText(() => reward.Description)
            };

            // Type-specific details
            if (reward is GoldReward goldReward)
                item["gold_amount"] = goldReward.Amount;
            else if (reward is PotionReward potionReward && potionReward.Potion != null)
            {
                item["potion_id"] = potionReward.Potion.Id.Entry;
                item["potion_name"] = SafeGetText(() => potionReward.Potion.Title);
                item["potion_description"] = SafeGetText(() => potionReward.Potion.DynamicDescription);
            }
            else if (reward is SpecialCardReward && GetInstanceFieldValue(reward, "_card") is CardModel specialCard)
            {
                item["card"] = BuildCardInfo(specialCard, PileType.None, runState);
            }

            items.Add(item);
            index++;
        }
        state["items"] = items;

        // Proceed button
        var proceedButton = FindFirst<NProceedButton>(rewardsScreen);
        state["can_proceed"] = proceedButton?.IsEnabled ?? false;

        return state;
    }

    private static Dictionary<string, object?> BuildCardRewardState(NCardRewardSelectionScreen cardScreen)
    {
        var state = new Dictionary<string, object?>();

        var cardHolders = FindAllSortedByPosition<NCardHolder>(cardScreen);
        var cards = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var holder in cardHolders)
        {
            var card = holder.CardModel;
            if (card == null) continue;

            var cardInfo = BuildCardInfo(card);
            cardInfo["index"] = index;
            cards.Add(cardInfo);
            index++;
        }
        state["cards"] = cards;

        var altButtons = FindAll<NCardRewardAlternativeButton>(cardScreen);
        state["can_skip"] = altButtons.Count > 0;
        state["relic_generated_actions"] = FindCardRewardRelicActions(cardScreen);
        state["selection_page_stamp"] = string.Join("|", cards.Select(c => $"{c["id"]}:{c["index"]}"));

        return state;
    }

    private static Dictionary<string, object?> BuildCardSelectState(NCardGridSelectionScreen screen, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        // Distinguish a newly opened selection screen from a repeated poll of
        // the same screen.  The Python sequence guard must not suppress a
        // later transform event merely because the deck page looks identical.
        state["selection_screen_identity"] =
            $"screen-{System.Runtime.CompilerServices.RuntimeHelpers.GetHashCode(screen):X8}";
        state["selection_revision_policy"] = "state";

        // Screen type
        state["screen_type"] = screen switch
        {
            NDeckTransformSelectScreen => "transform",
            NDeckUpgradeSelectScreen => "upgrade",
            NDeckEnchantSelectScreen => "enchant",
            NDeckCardSelectScreen => "select",
            NSimpleCardSelectScreen => "simple_select",
            _ => screen.GetType().Name
        };

        // Player summary
        // Prompt text from UI label
        var bottomLabel = screen.GetNodeOrNull("%BottomLabel");
        if (bottomLabel != null)
        {
            var textVariant = bottomLabel.Get("text");
            string? prompt = textVariant.VariantType != Godot.Variant.Type.Nil ? StripRichTextTags(textVariant.AsString()) : null;
            state["prompt"] = prompt;
        }

        var selectedModels = GetInstanceFieldValue(screen, "_selectedCards") is System.Collections.IEnumerable selectedCards
            ? selectedCards.Cast<object>().OfType<CardModel>().ToHashSet()
            : null;
        if (GetInstanceFieldValue(screen, "_prefs") is MegaCrit.Sts2.Core.CardSelection.CardSelectorPrefs selectionPrefs)
        {
            state["min_cards"] = selectionPrefs.MinSelect;
            state["max_cards"] = selectionPrefs.MaxSelect;
        }

        // 读取选牌网格的全部底层卡牌（NCardGrid 虚拟滚动仅实例化前 25 个可见 Holder）
        var gridCards = GetSelectionGridCards(screen);
        var cards = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var card in gridCards)
        {
            var cardInfo = BuildCardInfo(card, PileType.None, runState);
            AddMasterDeckIdentity(cardInfo, runState, card);
            cardInfo["index"] = index;
            if (selectedModels != null)
                cardInfo["is_selected"] = selectedModels.Contains(card);
            cards.Add(cardInfo);
            index++;
        }
        state["cards"] = cards;
        if (selectedModels != null)
            state["selected_cards"] = cards.Where(card => card.GetValueOrDefault("is_selected") is true).ToList();
        List<CardModel> transformSelectedModels = new();
        int transformMaxSelect = 1;
        if (screen is NDeckTransformSelectScreen selectedTransformScreen)
        {
            if (GetInstanceFieldValue(selectedTransformScreen, "_selectedCards") is System.Collections.IEnumerable selected)
                transformSelectedModels = selected.Cast<object>().OfType<CardModel>().ToList();
            var prefs = GetInstanceFieldValue(selectedTransformScreen, "_prefs");
            if (prefs != null)
            {
                try
                {
                    transformMaxSelect = Convert.ToInt32(prefs.GetType().GetProperty("MaxSelect")?.GetValue(prefs) ?? 1);
                }
                catch { transformMaxSelect = 1; }
            }
            state["transform_selection"] = new Dictionary<string, object?>
            {
                ["RequiredCount"] = transformMaxSelect,
                ["SelectedCount"] = transformSelectedModels.Count,
                ["SelectionOrderSource"] = "NDeckTransformSelectScreen._selectedCards",
                ["SelectedCards"] = transformSelectedModels.Select((card, index) =>
                {
                    var info = BuildCardInfo(card, PileType.None, runState);
                    info["SelectionOrder"] = index;
                    AddMasterDeckIdentity(info, runState, card);
                    return (object?)info;
                }).ToList(),
                ["ProcessMeaning"] = "先选择目标牌；达到数量后按该顺序逐张执行变牌"
            };
        }
        if (screen is NDeckEnchantSelectScreen selectedEnchantScreen)
        {
            // 附魔页同样是带预览的多选页（例如扭曲锤子最多可选 3 张），
            // 不能只导出“所有牌都合法”。把游戏内部的真实选择集合导出，
            // 让消费者区分“尚未选择”“已选但尚未预览”和“等待最终确认”。
            var enchantSelectedModels = new List<CardModel>();
            if (GetInstanceFieldValue(selectedEnchantScreen, "_selectedCards") is System.Collections.IEnumerable selected)
                enchantSelectedModels = selected.Cast<object>().OfType<CardModel>().ToList();
            var enchantPrefs = GetInstanceFieldValue(selectedEnchantScreen, "_prefs");
            int enchantMinSelect = 1;
            int enchantMaxSelect = 1;
            if (enchantPrefs != null)
            {
                try
                {
                    enchantMinSelect = Convert.ToInt32(enchantPrefs.GetType().GetProperty("MinSelect")?.GetValue(enchantPrefs) ?? 1);
                    enchantMaxSelect = Convert.ToInt32(enchantPrefs.GetType().GetProperty("MaxSelect")?.GetValue(enchantPrefs) ?? 1);
                }
                catch
                {
                    enchantMinSelect = 1;
                    enchantMaxSelect = 1;
                }
            }
            state["enchant_selection"] = new Dictionary<string, object?>
            {
                ["MinSelect"] = enchantMinSelect,
                ["MaxSelect"] = enchantMaxSelect,
                ["SelectedCount"] = enchantSelectedModels.Count,
                ["SelectedCards"] = enchantSelectedModels.Select((card, selectedIndex) =>
                {
                    var info = BuildCardInfo(card, PileType.None, runState);
                    info["SelectionOrder"] = selectedIndex;
                    AddMasterDeckIdentity(info, runState, card);
                    return (object?)info;
                }).ToList(),
                ["SelectionSource"] = "NDeckEnchantSelectScreen._selectedCards",
                ["ProcessMeaning"] = "先选择目标牌；打开附魔预览后再最终确认"
            };
        }
        var selectionActions = new List<Dictionary<string, object?>>();
        var actionType = SelectionActionType(screen);
        foreach (var card in cards)
        {
            selectionActions.Add(new Dictionary<string, object?>
            {
                ["ActionId"] = card.TryGetValue("card_instance_id", out var token)
                    ? $"{actionType}:{token}"
                    : null,
                ["ActionType"] = actionType,
                ["ParentScreen"] = "card_select",
                ["TargetType"] = "Card",
                ["TargetCardId"] = card["id"],
                ["TargetCardName"] = card["name"],
                ["TargetIndex"] = card["index"],
                ["CardInstanceId"] = card.GetValueOrDefault("card_instance_id"),
                ["RunSessionId"] = card.GetValueOrDefault("run_session_id"),
                ["StateRevision"] = card.GetValueOrDefault("state_revision"),
                ["IdentityStatus"] = card.GetValueOrDefault("identity_status"),
                ["Legal"] = true,
                ["PredictionResolved"] = false,
            });
        }
        if (screen is NDeckEnchantSelectScreen enchantScreen)
        {
            // Read-only inspection of the active selection screen.  The card
            // target is still carried by CardInstanceId, never a page index.
            var enchantment = GetInstanceFieldValue(enchantScreen, "_enchantment");
            var enchantmentId = enchantment?.GetType().GetProperty("Id")?.GetValue(enchantment);
            var enchantId = enchantmentId?.GetType().GetProperty("Entry")?.GetValue(enchantmentId)?.ToString()
                            ?? enchantmentId?.ToString();
            if (!string.IsNullOrWhiteSpace(enchantId))
            {
                state["enchant_id"] = enchantId;
                state["enchantment_state"] = new Dictionary<string, object?> { ["Id"] = enchantId };
                state["enchant_truth_source"] = "NDeckEnchantSelectScreen._enchantment";
                foreach (var action in selectionActions)
                {
                    action["EnchantId"] = enchantId;
                    action["EnchantTruthSource"] = "NDeckEnchantSelectScreen._enchantment";
                }
            }
            else
            {
                state["enchant_truth_source_incomplete"] = true;
            }
        }
        if (actionType == "TransformCard"
            && screen is NDeckTransformSelectScreen transformScreen
            && GetInstanceFieldValue(transformScreen, "_cardToTransformation") is Delegate transformDelegate
            && transformDelegate.Target is object predictorTarget)
        {
            // RandomForeseer exposes the same ordered preview that the game's
            // transform screen uses.  For a multi-target screen, the result is
            // tied to the current selection order, not to a flat card list.
            // Build a hypothetical path (already selected targets + candidate)
            // and keep every step visible to the consumer.
            // DeckTransformPreviewPredictor is internal to RandomForeseer.  A
            // direct C# type pattern compiles against the publicized reference
            // but fails at runtime with TypeAccessException across assemblies.
            // Resolve only its public methods through reflection instead; this
            // keeps the authoritative RandomForeseer prediction and avoids
            // coupling the MCP state bridge to an inaccessible implementation
            // type.
            var predictorType = predictorTarget.GetType();
            if (!TryCreateTransformOrderEvaluator(predictorTarget, out var evaluateOrder, out var resetAfter, out var sourceLabel))
            {
                state["transform_prediction_source"] = "RandomForeseerUnavailable";
            }
            else
            {
                foreach (var action in selectionActions)
                {
                    try
                    {
                        if (action["TargetIndex"] is not int targetIndex
                            || targetIndex < 0 || targetIndex >= gridCards.Count)
                            continue;
                        var model = gridCards[targetIndex];
                        if (model == null)
                            continue;
                        var path = transformSelectedModels.ToList();
                        if (!path.Contains(model)) path.Add(model);
                        var sequenceIndex = Math.Max(0, path.IndexOf(model));
                        var replacements = evaluateOrder(path.ToArray());
                        var replacement = sequenceIndex < replacements.Length
                            ? replacements[sequenceIndex]
                            : null;
                        if (replacement == null)
                            continue;
                        action["PredictedReplacementCardId"] = replacement.Id.Entry;
                        action["PredictedReplacementCardName"] = replacement.Title;
                        action["PredictionResolved"] = true;
                        action["PredictionSource"] = "RandomForeseer";
                        action["TransformSequenceIndex"] = sequenceIndex;
                        action["TransformSelectionOrder"] = path.Select((source, index) =>
                            new Dictionary<string, object?>
                            {
                                ["SequenceIndex"] = index,
                                ["SourceCardId"] = source.Id.Entry,
                                ["SourceCardName"] = SafeGetText(() => source.Title),
                                ["SourceCardInstanceId"] = FindCardInstanceId(runState, source),
                                ["IsCurrentCandidate"] = ReferenceEquals(source, model)
                            }).ToList();
                        action["PredictedReplacementSequence"] = replacements
                            .Select((result, index) => new Dictionary<string, object?>
                            {
                                ["SequenceIndex"] = index,
                                ["ResultCardId"] = result.Id.Entry,
                                ["ResultCardName"] = SafeGetText(() => result.Title),
                                ["ResultDescription"] = SafeGetCardDescription(result),
                                ["ResultCost"] = GetCostDisplay(result),
                                ["ResultType"] = result.Type.ToString(),
                                ["ResultIsUpgraded"] = result.IsUpgraded,
                                ["ResultUpgrades"] = result.CurrentUpgradeLevel,
                                ["SourceBindingStatus"] = index < path.Count ? "BoundToSelectedSource" : "AwaitingSourceSelection"
                            }).ToList();
                        action["ProcessMeaning"] = $"第{sequenceIndex + 1}步：先移除当前选中的{SafeGetText(() => model.Title)}，再加入{SafeGetText(() => replacement.Title)}";
                    }
                    catch
                    {
                        action["PredictionResolved"] = false;
                        action["PredictionSource"] = "Unknown";
                    }
                }
                if (predictorType.FullName == "RandomForeseer.OutOfCombat.DeckTransformPreviewPredictor")
                {
                    try
                    {
                        var targets = selectionActions.Where(action => action["TargetIndex"] is int)
                            .ToDictionary(action => (int)action["TargetIndex"]!,
                                action => gridCards[(int)action["TargetIndex"]!]);
                        var prefix = transformSelectedModels.Select(model => gridCards
                            .FindIndex(card => ReferenceEquals(card, model))).ToArray();
                        state["transform_sequence_prediction"] = BuildTransformSequencePrediction(
                            targets, prefix, transformMaxSelect, evaluateOrder, resetAfter, sourceLabel);
                    }
                    catch
                    {
                        state["transform_sequence_prediction"] = new Dictionary<string, object?>
                        { ["status"] = "unavailable", ["reason"] = "TRANSFORM_SEQUENCE_PREDICTION_FAILED" };
                    }
                }
                resetAfter();
            }
        }
        state["selection_actions"] = selectionActions;
        state["selection_page_stamp"] = string.Join("|", cards.Select(c => $"{c["id"]}:{c["index"]}"));

        // Preview container showing? (selection complete, awaiting confirm)
        // Upgrade and enchant screens use their own single/multi preview containers.
        var previewSingle = screen.GetNodeOrNull<Godot.Control>("%UpgradeSinglePreviewContainer");
        var previewMulti = screen.GetNodeOrNull<Godot.Control>("%UpgradeMultiPreviewContainer");
        var enchantPreviewSingle = screen.GetNodeOrNull<Godot.Control>("%EnchantSinglePreviewContainer");
        var enchantPreviewMulti = screen.GetNodeOrNull<Godot.Control>("%EnchantMultiPreviewContainer");
        var previewGeneric = screen.GetNodeOrNull<Godot.Control>("%PreviewContainer");
        var previewContainers = new[]
        {
            previewSingle, previewMulti, enchantPreviewSingle, enchantPreviewMulti, previewGeneric
        };
        bool previewShowing = (previewSingle?.Visible ?? false)
                            || (previewMulti?.Visible ?? false)
                            || (enchantPreviewSingle?.Visible ?? false)
                            || (enchantPreviewMulti?.Visible ?? false)
                            || (previewGeneric?.Visible ?? false);
        state["preview_showing"] = previewShowing;
        if (previewShowing)
        {
            var previewCards = new List<Dictionary<string, object?>>();
            AddPreviewCardsFromContainer(previewSingle, previewCards);
            AddPreviewCardsFromContainer(previewMulti, previewCards);
            AddPreviewCardsFromContainer(enchantPreviewSingle, previewCards);
            AddPreviewCardsFromContainer(enchantPreviewMulti, previewCards);
            AddPreviewCardsFromContainer(previewGeneric, previewCards);
            state["preview_cards"] = previewCards;
        }

        // Button states - when a preview is open, cancel goes through the
        // preview container's Cancel / PreviewCancel button (same path as
        // the action handler), not the top-level %Close button.
        bool canCancel = false;
        if (previewShowing)
        {
            foreach (var container in previewContainers)
            {
                if (container?.Visible == true)
                {
                    var cancelBtn = container.GetNodeOrNull<NBackButton>("Cancel")
                                    ?? container.GetNodeOrNull<NBackButton>("%PreviewCancel");
                    if (cancelBtn?.IsEnabled == true) { canCancel = true; break; }
                }
            }
        }
        if (!canCancel)
        {
            var closeButton = screen.GetNodeOrNull<NBackButton>("%Close");
            canCancel = closeButton?.IsEnabled ?? false;
        }
        state["can_cancel"] = canCancel;

        // Confirm button - search all preview containers and main screen
        bool canConfirm = false;
        foreach (var container in previewContainers)
        {
            if (container?.Visible == true)
            {
                var confirm = container.GetNodeOrNull<NConfirmButton>("Confirm")
                              ?? container.GetNodeOrNull<NConfirmButton>("%PreviewConfirm");
                if (confirm?.IsEnabled == true) { canConfirm = true; break; }
            }
        }
        if (!canConfirm)
        {
            var mainConfirm = screen.GetNodeOrNull<NConfirmButton>("Confirm")
                              ?? screen.GetNodeOrNull<NConfirmButton>("%Confirm");
            if (mainConfirm?.IsEnabled == true) canConfirm = true;
        }
        // Fallback: search entire screen tree for any enabled confirm button
        // (covers subclasses like NDeckEnchantSelectScreen)
        if (!canConfirm)
        {
            canConfirm = FindAll<NConfirmButton>(screen).Any(b => b.IsEnabled && b.IsVisibleInTree());
        }
        state["can_confirm"] = canConfirm;

        return state;
    }

    private static string? FindCardInstanceId(RunState? runState, CardModel card)
    {
        try
        {
            if (runState != null && TryGetMasterDeckCardInstanceId(runState, card, out var identity))
                return identity;
            return null;
        }
        catch { return null; }
    }

    private static Dictionary<string, object?> BuildChooseCardState(NChooseACardSelectionScreen screen, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        state["screen_type"] = "choose";

        state["prompt"] = "Choose a card.";

        var cardHolders = FindAllSortedByPosition<NGridCardHolder>(screen);
        var cards = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var holder in cardHolders)
        {
            var card = holder.CardModel;
            if (card == null) continue;

            var cardInfo = BuildCardInfo(card);
            cardInfo["index"] = index;
            cards.Add(cardInfo);
            index++;
        }
        state["cards"] = cards;

        var skipButton = screen.GetNodeOrNull<NClickableControl>("SkipButton");
        state["can_skip"] = skipButton?.IsEnabled == true && skipButton.Visible;
        state["preview_showing"] = false;
        state["can_confirm"] = false;
        state["can_cancel"] = state["can_skip"];

        return state;
    }

    private static Dictionary<string, object?> BuildBundleSelectState(NChooseABundleSelectionScreen screen, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        state["screen_type"] = "bundle";

        state["prompt"] = "Choose a bundle.";

        var bundles = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var bundle in FindAll<NCardBundle>(screen))
        {
            var cards = new List<Dictionary<string, object?>>();
            int cardIndex = 0;
            foreach (var card in bundle.Bundle)
            {
                var cardInfo = BuildCardInfo(card);
                cardInfo["index"] = cardIndex;
                cards.Add(cardInfo);
                cardIndex++;
            }

            bundles.Add(new Dictionary<string, object?>
            {
                ["index"] = index,
                ["card_count"] = cards.Count,
                ["cards"] = cards
            });
            index++;
        }
        state["bundles"] = bundles;

        var previewContainer = screen.GetNodeOrNull<Godot.Control>("%BundlePreviewContainer");
        bool previewShowing = previewContainer?.Visible == true;
        state["preview_showing"] = previewShowing;

        var previewCards = new List<Dictionary<string, object?>>();
        var previewCardsContainer = screen.GetNodeOrNull<Godot.Control>("%Cards");
        if (previewCardsContainer != null)
        {
            int previewIndex = 0;
            foreach (var holder in FindAll<NPreviewCardHolder>(previewCardsContainer))
            {
                var card = holder.CardModel;
                if (card == null) continue;

                var cardInfo = BuildCardInfo(card);
                cardInfo["index"] = previewIndex;
                previewCards.Add(cardInfo);
                previewIndex++;
            }
        }
        state["preview_cards"] = previewCards;

        var cancelButton = screen.GetNodeOrNull<NBackButton>("%Cancel");
        var confirmButton = screen.GetNodeOrNull<NConfirmButton>("%Confirm");
        state["can_cancel"] = cancelButton?.IsEnabled == true;
        state["can_confirm"] = confirmButton?.IsEnabled == true;

        return state;
    }

    private static Dictionary<string, object?> BuildHandSelectState(NPlayerHand hand, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        // Mode
        state["mode"] = hand.CurrentMode switch
        {
            NPlayerHand.Mode.SimpleSelect => "simple_select",
            NPlayerHand.Mode.UpgradeSelect => "upgrade_select",
            _ => hand.CurrentMode.ToString()
        };

        // Prompt text from %SelectionHeader
        var headerLabel = hand.GetNodeOrNull<Godot.Control>("%SelectionHeader");
        if (headerLabel != null)
        {
            var textVariant = headerLabel.Get("text");
            string? prompt = textVariant.VariantType != Godot.Variant.Type.Nil
                ? StripRichTextTags(textVariant.AsString())
                : null;
            state["prompt"] = prompt;
        }

        // Selectable cards (visible holders in the hand)
        var selectableCards = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var holder in hand.ActiveHolders)
        {
            var card = holder.CardModel;
            if (card == null) continue;

            var cardInfo = BuildCardInfo(card);
            cardInfo["index"] = index;
            cardInfo["description"] = SafeGetCardDescription(card); // hand cards use default pile
            selectableCards.Add(cardInfo);
            index++;
        }
        state["cards"] = selectableCards;

        // Already-selected cards (in the SelectedHandCardContainer)
        var selectedContainer = hand.GetNodeOrNull<Godot.Control>("%SelectedHandCardContainer");
        if (selectedContainer != null)
        {
            var selectedCards = new List<Dictionary<string, object?>>();
            var selectedHolders = FindAll<NSelectedHandCardHolder>(selectedContainer);
            int selIdx = 0;
            foreach (var holder in selectedHolders)
            {
                var card = holder.CardModel;
                if (card == null) continue;
                selectedCards.Add(new Dictionary<string, object?>
                {
                    ["index"] = selIdx,
                    ["name"] = SafeGetText(() => card.Title)
                });
                selIdx++;
            }
            if (selectedCards.Count > 0)
                state["selected_cards"] = selectedCards;
        }

        // Confirm button state
        var confirmBtn = hand.GetNodeOrNull<NConfirmButton>("%SelectModeConfirmButton");
        state["can_confirm"] = confirmBtn?.IsEnabled ?? false;

        return state;
    }

    private static Dictionary<string, object?> BuildRelicSelectState(NChooseARelicSelection screen, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        state["prompt"] = "Choose a relic.";

        var relicHolders = FindAll<NRelicBasicHolder>(screen);
        var relics = new List<Dictionary<string, object?>>();
        int index = 0;
        foreach (var holder in relicHolders)
        {
            var relic = holder.Relic?.Model;
            if (relic == null) continue;

            relics.Add(new Dictionary<string, object?>
            {
                ["index"] = index,
                ["id"] = relic.Id.Entry,
                ["name"] = SafeGetText(() => relic.Title),
                ["description"] = SafeGetText(() => relic.DynamicDescription),
                ["rarity"] = relic.Rarity.ToString(),
                ["keywords"] = BuildHoverTips(relic.HoverTipsExcludingRelic)
            });
            index++;
        }
        state["relics"] = relics;

        var skipButton = screen.GetNodeOrNull<NClickableControl>("SkipButton");
        state["can_skip"] = skipButton?.IsEnabled == true && skipButton.Visible;

        return state;
    }

    private static Dictionary<string, object?> BuildCrystalSphereState(NCrystalSphereScreen screen, RunState runState)
    {
        var state = new Dictionary<string, object?>();
        bool predictionAvailable = TryGetCrystalSpherePredictor(out var minigame, out var previewMethod);
        state["prediction_available"] = predictionAvailable;
        if (predictionAvailable && minigame != null)
        {
            var remainingDivinations = GetCrystalSphereProperty(minigame, "DivinationCount");
            if (remainingDivinations != null)
                state["divinations_left"] = Convert.ToInt32(remainingDivinations);
        }

        var instructionsTitle = screen.GetNodeOrNull<Godot.Control>("%InstructionsTitle");
        if (instructionsTitle != null)
        {
            var textVariant = instructionsTitle.Get("text");
            if (textVariant.VariantType != Godot.Variant.Type.Nil)
                state["instructions_title"] = StripRichTextTags(textVariant.AsString());
        }

        var instructionsDescription = screen.GetNodeOrNull<Godot.Control>("%InstructionsDescription");
        if (instructionsDescription != null)
        {
            var textVariant = instructionsDescription.Get("text");
            if (textVariant.VariantType != Godot.Variant.Type.Nil)
                state["instructions_description"] = StripRichTextTags(textVariant.AsString());
        }

        var cells = FindAll<NCrystalSphereCell>(screen);
        state["grid_width"] = cells.Count > 0 ? cells.Max(c => c.Entity.X) + 1 : 0;
        state["grid_height"] = cells.Count > 0 ? cells.Max(c => c.Entity.Y) + 1 : 0;

        var cellStates = new List<Dictionary<string, object?>>();
        var clickableCells = new List<Dictionary<string, object?>>();
        bool predictionFailed = false;
        foreach (var cell in cells.OrderBy(c => c.Entity.Y).ThenBy(c => c.Entity.X))
        {
            var cellState = new Dictionary<string, object?>
            {
                ["x"] = cell.Entity.X,
                ["y"] = cell.Entity.Y,
                ["is_hidden"] = cell.Entity.IsHidden,
                ["is_clickable"] = cell.Entity.IsHidden && cell.Visible,
                ["is_highlighted"] = cell.Entity.IsHighlighted,
                ["is_hovered"] = cell.Entity.IsHovered
            };

            if (!cell.Entity.IsHidden && cell.Entity.Item != null)
            {
                cellState["item_type"] = cell.Entity.Item.GetType().Name;
                cellState["is_good"] = cell.Entity.Item.IsGood;
            }

            cellStates.Add(cellState);
            if (cell.Entity.IsHidden && cell.Visible)
            {
                var clickableCell = new Dictionary<string, object?>
                {
                    ["x"] = cell.Entity.X,
                    ["y"] = cell.Entity.Y
                };
                if (predictionAvailable && !predictionFailed && minigame != null && previewMethod != null)
                {
                    try
                    {
                        var preview = previewMethod.Invoke(null, new object[] { minigame, cell.Entity.X, cell.Entity.Y });
                        if (preview != null)
                            clickableCell["click_preview"] = BuildCrystalSphereClickPreview(preview);
                    }
                    catch
                    {
                        predictionFailed = true;
                    }
                }
                clickableCells.Add(clickableCell);
            }
        }
        if (predictionFailed)
        {
            foreach (var clickableCell in clickableCells)
                clickableCell.Remove("click_preview");
            state["prediction_available"] = false;
        }
        state["cells"] = cellStates;
        state["clickable_cells"] = clickableCells;

        var revealedItems = new List<Dictionary<string, object?>>();
        foreach (var item in cells
                     .Where(c => !c.Entity.IsHidden && c.Entity.Item != null)
                     .Select(c => c.Entity.Item!)
                     .Distinct())
        {
            revealedItems.Add(new Dictionary<string, object?>
            {
                ["item_type"] = item.GetType().Name,
                ["x"] = item.Position.X,
                ["y"] = item.Position.Y,
                ["width"] = item.Size.X,
                ["height"] = item.Size.Y,
                ["is_good"] = item.IsGood
            });
        }
        state["revealed_items"] = revealedItems;

        var bigButton = screen.GetNodeOrNull<Godot.Control>("%BigDivinationButton");
        var smallButton = screen.GetNodeOrNull<Godot.Control>("%SmallDivinationButton");
        bool bigVisible = bigButton?.Visible == true;
        bool smallVisible = smallButton?.Visible == true;
        bool bigActive = bigButton?.GetNodeOrNull<Godot.Control>("%Outline")?.Visible == true;
        bool smallActive = smallButton?.GetNodeOrNull<Godot.Control>("%Outline")?.Visible == true;

        state["tool"] = bigActive ? "big" : smallActive ? "small" : "none";
        state["can_use_big_tool"] = bigVisible
            && bigButton?.GetType().GetProperty("IsEnabled")?.GetValue(bigButton) is true;
        state["can_use_small_tool"] = smallVisible
            && smallButton?.GetType().GetProperty("IsEnabled")?.GetValue(smallButton) is true;

        var divinationsLeft = screen.GetNodeOrNull<Godot.Control>("%DivinationsLeft");
        if (divinationsLeft != null)
        {
            var textVariant = divinationsLeft.Get("text");
            if (textVariant.VariantType != Godot.Variant.Type.Nil)
                state["divinations_left_text"] = StripRichTextTags(textVariant.AsString());
        }

        state["can_proceed"] = FindCrystalSphereProceedButton(screen) != null;

        if (predictionAvailable && !predictionFailed && minigame != null)
            state["sequence_prediction"] = ReadSphereSequence(minigame, runState,
                state["can_use_big_tool"] is true, state["can_use_small_tool"] is true, state["tool"]?.ToString() ?? "none");

        return state;
    }

    private static bool TryGetCrystalSpherePredictor(out object? minigame, out MethodInfo? previewMethod)
    {
        minigame = null;
        previewMethod = null;
        try
        {
            var assembly = AppDomain.CurrentDomain.GetAssemblies()
                .FirstOrDefault(candidate => candidate.GetName().Name == "OmniscientCrystalSphere");
            var patchType = assembly?.GetType("OmniscientCrystalSphere.CrystalSpherePredictorPatch");
            minigame = patchType?.GetProperty("CurrentMinigame", BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
            var predictorType = assembly?.GetType("OmniscientCrystalSphere.CrystalSpherePredictor");
            previewMethod = predictorType?.GetMethod("ComputeClickPreview", BindingFlags.Public | BindingFlags.Static);
            return minigame != null && previewMethod != null;
        }
        catch
        {
            minigame = null;
            previewMethod = null;
            return false;
        }
    }

    private static Dictionary<string, object?> BuildCrystalSphereClickPreview(object preview)
    {
        var result = new Dictionary<string, object?>();
        var items = new List<Dictionary<string, object?>>();
        if (GetCrystalSphereProperty(preview, "Items") is System.Collections.IEnumerable previewItems)
        {
            foreach (var previewItem in previewItems)
            {
                if (previewItem == null) continue;
                var item = GetCrystalSphereProperty(previewItem, "Item");
                if (item == null) continue;
                var itemState = new Dictionary<string, object?>
                {
                    ["item_type"] = item.GetType().Name,
                    ["kind"] = GetCrystalSphereProperty(previewItem, "Kind")?.ToString(),
                    ["type_label"] = GetCrystalSphereProperty(previewItem, "TypeLabel")?.ToString(),
                    ["content_label"] = GetCrystalSphereProperty(previewItem, "ContentLabel")?.ToString(),
                    ["is_good"] = GetCrystalSphereProperty(item, "IsGood") as bool? ?? false,
                };
                var cards = new List<Dictionary<string, object?>>();
                if (GetCrystalSphereProperty(previewItem, "CardThumbnails") is System.Collections.IEnumerable predictions)
                {
                    foreach (var prediction in predictions)
                    {
                        if (prediction == null || GetCrystalSphereProperty(prediction, "Model") is not CardModel card)
                            continue;
                        var cardState = new Dictionary<string, object?>
                        {
                            ["id"] = card.Id.Entry,
                            ["name"] = GetCrystalSphereProperty(prediction, "Name")?.ToString() ?? SafeGetText(() => card.Title),
                            ["type"] = card.Type.ToString(),
                            ["cost"] = GetCostDisplay(card),
                            ["description"] = SafeGetCardDescription(card),
                            ["rarity"] = card.Rarity.ToString(),
                        };
                        var upgraded = GetCrystalSphereProperty(prediction, "Upgraded") as bool? ?? false;
                        cardState["is_upgraded"] = upgraded;
                        cardState["upgrades"] = upgraded ? Math.Max(1, card.CurrentUpgradeLevel) : card.CurrentUpgradeLevel;
                        cards.Add(cardState);
                    }
                }
                if (cards.Count > 0) itemState["cards"] = cards;
                items.Add(itemState);
            }
        }
        result["items"] = items;
        result["potions_in_click"] = GetCrystalSphereProperty(preview, "PotionsInClick");
        result["has_existing_lock"] = GetCrystalSphereProperty(preview, "HasExistingLock");
        return result;
    }

    private static object? GetCrystalSphereProperty(object target, string name)
        => target.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);

    private static Dictionary<string, object?> BuildTreasureState(TreasureRoom treasureRoom, RunState runState)
    {
        var state = new Dictionary<string, object?>();

        var treasureUI = FindFirst<NTreasureRoom>(
            ((Godot.SceneTree)Godot.Engine.GetMainLoop()).Root);

        if (treasureUI == null)
        {
            state["message"] = "Treasure room loading...";
            return state;
        }

        // Auto-open chest if not yet opened
        var chestButton = treasureUI.GetNodeOrNull<NClickableControl>("Chest");
        if (chestButton is { IsEnabled: true })
        {
            chestButton.ForceClick();
            state["message"] = "Opening chest...";
            return state;
        }

        // Show relics available for picking
        var relicCollection = treasureUI.GetNodeOrNull<NTreasureRoomRelicCollection>("%RelicCollection");
        if (relicCollection?.Visible == true)
        {
            var holders = GetActiveTreasureRelicHolders(relicCollection);

            var relics = new List<Dictionary<string, object?>>();
            for (int i = 0; i < holders.Count; i++)
            {
                var holder = holders[i];
                var relic = holder.Relic?.Model;
                if (relic == null) continue;
                relics.Add(new Dictionary<string, object?>
                {
                    ["index"] = i,
                    ["id"] = relic.Id.Entry,
                    ["name"] = SafeGetText(() => relic.Title),
                    ["description"] = SafeGetText(() => relic.DynamicDescription),
                    ["rarity"] = relic.Rarity.ToString(),
                    ["keywords"] = BuildHoverTips(relic.HoverTipsExcludingRelic)
                });
            }
            state["relics"] = relics;
        }

        state["can_proceed"] = treasureUI.ProceedButton?.IsEnabled ?? false;

        return state;
    }

    private static string GetRewardTypeName(Reward reward) => reward switch
    {
        GoldReward => "gold",
        PotionReward => "potion",
        RelicReward => "relic",
        CardReward => "card",
        SpecialCardReward => "special_card",
        CardRemovalReward => "card_removal",
        _ => reward.GetType().Name.ToLower()
    };

    private static List<Dictionary<string, object?>> BuildPowersState(Creature creature)
    {
        var powers = new List<Dictionary<string, object?>>();
        foreach (var power in creature.Powers)
        {
            if (!power.IsVisible) continue;

            // Per-power try/catch: HoverTips getter calls into game engine code
            // (LocString resolution, DynamicVars, virtual ExtraHoverTips) that can
            // throw during state transitions. Skip the power rather than fail the
            // entire state query.
            try
            {
                var allTips = power.HoverTips.ToList();
                string? resolvedDesc = null;
                var extraTips = new List<IHoverTip>();
                foreach (var tip in allTips)
                {
                    if (tip.Id == power.Id.ToString())
                    {
                        if (tip is HoverTip ht && ht.Description != null)
                            resolvedDesc = StripRichTextTags(ht.Description);
                    }
                    else
                    {
                        extraTips.Add(tip);
                    }
                }
                resolvedDesc ??= SafeGetText(() => power.SmartDescription);

                powers.Add(new Dictionary<string, object?>
                {
                    ["id"] = power.Id.Entry,
                    ["name"] = SafeGetText(() => power.Title),
                    ["amount"] = power.DisplayAmount,
                    ["type"] = power.Type.ToString(),
                    ["description"] = resolvedDesc,
                    ["keywords"] = BuildHoverTips(extraTips)
                });
            }
            catch { /* skip this power - game engine state may be inconsistent */ }
        }
        return powers;
    }

    private static List<Dictionary<string, object?>> BuildPetsState(Player player)
    {
        var pets = new List<Dictionary<string, object?>>();
        var combatState = player.PlayerCombatState;
        if (combatState == null) return pets;

        // Check Osty specifically (Byrdpip/PaelsLegion are cosmetic with no real combat state)
        var osty = combatState.GetPet<Osty>();
        if (osty != null)
        {
            pets.Add(new Dictionary<string, object?>
            {
                ["id"] = osty.Monster?.Id.Entry ?? "OSTY",
                ["name"] = SafeGetText(() => osty.Monster?.Title) ?? "Otsy",
                ["alive"] = osty.IsAlive,
                ["hp"] = osty.CurrentHp,
                ["max_hp"] = osty.MaxHp,
                ["block"] = osty.Block,
                ["status"] = BuildPowersState(osty)
            });
        }

        return pets;
    }
}
