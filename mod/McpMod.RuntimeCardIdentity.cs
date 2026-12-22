using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Text.Json;
using Godot;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Nodes.Cards.Holders;
using MegaCrit.Sts2.Core.Nodes.Screens.CardSelection;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Nodes.CommonUi;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    // Runtime-scoped only: a token belongs to one live RunState object and one
    // live CardModel object.  ConditionalWeakTable ties lifetime to the actual
    // game object and cannot accidentally rebind a removed card to a new card.
    private sealed class RunIdentityScope
    {
        public readonly string RunSessionId = $"run-{Interlocked.Increment(ref _nextRunSession):X16}";
        public readonly SelectionRevision Revision = new();
        public long StateRevision => Revision.Value;
        public readonly ConditionalWeakTable<CardModel, CardIdentity> Cards = new();
    }

    private sealed class CardIdentity
    {
        public readonly string CardInstanceId;
        public CardIdentity(string runSessionId) => CardInstanceId = $"{runSessionId}:card-{Interlocked.Increment(ref _nextCardToken):X16}";
    }

    private static readonly ConditionalWeakTable<RunState, RunIdentityScope> _runIdentityScopes = new();
    private static long _nextRunSession;
    private static long _nextCardToken;

    private static RunIdentityScope GetRunIdentityScope(RunState runState) =>
        _runIdentityScopes.GetValue(runState, _ => new RunIdentityScope());

    private static RunIdentityScope BeginIdentitySnapshot(RunState runState)
    {
        var scope = GetRunIdentityScope(runState);
        var screen = NOverlayStack.Instance?.Peek() as NCardGridSelectionScreen;
        scope.Revision.Observe(screen, screen == null ? null : SelectionFingerprint(screen, runState));
        return scope;
    }

    /// <summary>获取选牌网格中的全部卡牌模型；优先使用底层 SortedCards，避免 NCardGrid 虚拟滚动只暴露前 25 张。</summary>
    private static List<CardModel> GetSelectionGridCards(NCardGridSelectionScreen screen)
    {
        var grid = FindFirst<MegaCrit.Sts2.Core.Nodes.Cards.NCardGrid>(screen);
        if (grid?.SortedCards is { Count: > 0 } sortedCards)
            return sortedCards.Where(c => c != null).ToList();
        return FindAllSortedByPosition<NGridCardHolder>(screen)
            .Select(h => h.CardModel)
            .Where(c => c != null)
            .Cast<CardModel>()
            .ToList();
    }

    private static string SelectionFingerprint(NCardGridSelectionScreen screen, RunState runState)
    {
        var player = LocalContext.GetMe(runState);
        var playerState = player == null ? null : BuildPlayerState(player);
        // Snapshot counters are transport metadata, not a change to the deck.
        if (playerState?.GetValueOrDefault("deck") is List<Dictionary<string, object?>> deck)
            foreach (var card in deck) card.Remove("state_revision");
        var gridCards = GetSelectionGridCards(screen);
        MegaCrit.Sts2.Core.CardSelection.CardSelectorPrefs? prefs =
            GetInstanceFieldValue(screen, "_prefs") is MegaCrit.Sts2.Core.CardSelection.CardSelectorPrefs value ? value : null;
        var selected = GetInstanceFieldValue(screen, "_selectedCards") as System.Collections.IEnumerable;
        var enchantment = GetInstanceFieldValue(screen, "_enchantment") as EnchantmentModel;
        return JsonSerializer.Serialize(new
        {
            player = playerState,
            prompt = screen.GetNodeOrNull("%BottomLabel")?.Get("text").ToString(),
            min = prefs?.MinSelect, max = prefs?.MaxSelect,
            manualConfirmation = prefs?.RequireManualConfirmation, cancelable = prefs?.Cancelable,
            enchantment = enchantment == null ? null : new { id = enchantment.Id.Entry, enchantment.Amount },
            cards = gridCards.Select(card => new
            {
                instance = GetCardIdentity(runState, card).CardInstanceId,
                card = BuildCardInfo(card)
            }).ToArray(),
            selected = selected?.Cast<object>().OfType<CardModel>()
                .Select(card => GetCardIdentity(runState, card).CardInstanceId).ToArray(),
            previews = new[] { "%UpgradeSinglePreviewContainer", "%UpgradeMultiPreviewContainer", "%EnchantSinglePreviewContainer", "%EnchantMultiPreviewContainer", "%PreviewContainer" }
                .Select(path => screen.GetNodeOrNull<Control>(path)?.Visible == true).ToArray(),
            confirms = FindAll<NConfirmButton>(screen).Select(button => new { button.IsEnabled, visible = button.IsVisibleInTree() }).ToArray()
        });
    }

    private static string SelectionActionType(NCardGridSelectionScreen screen) => screen switch
    {
        NDeckTransformSelectScreen => "TransformCard",
        NDeckUpgradeSelectScreen => "UpgradeCard",
        NDeckEnchantSelectScreen => "EnchantCard",
        NDeckCardSelectScreen => "ChooseCard",
        _ => "ChooseCard"
    };

    private static CardIdentity GetCardIdentity(RunState runState, CardModel card) =>
        GetRunIdentityScope(runState).Cards.GetValue(card, _ => new CardIdentity(GetRunIdentityScope(runState).RunSessionId));

    private static void AddMasterDeckIdentity(Dictionary<string, object?> payload, RunState runState, CardModel card)
    {
        // Reference equality is the authority boundary.  Card ID, name, deck
        // order and display position are deliberately not consulted here.
        var player = LocalContext.GetMe(runState);
        bool isMasterDeckObject = player != null && player.Deck.Cards.Any(deckCard => ReferenceEquals(deckCard, card));
        var scope = GetRunIdentityScope(runState);
        payload["run_session_id"] = scope.RunSessionId;
        payload["state_revision"] = scope.StateRevision;
        if (!isMasterDeckObject)
        {
            payload["identity_status"] = "Unresolved";
            payload["identity_reason"] = "CardModel is not an authoritative MasterDeck object";
            return;
        }
        payload["card_instance_id"] = GetCardIdentity(runState, card).CardInstanceId;
        payload["identity_status"] = "Resolved";
    }

    private static bool IsExactTargetScreen(NCardGridSelectionScreen screen) =>
        screen is NDeckTransformSelectScreen or NDeckUpgradeSelectScreen or NDeckEnchantSelectScreen or NDeckCardSelectScreen;

    private static Dictionary<string, object?> RejectExactTarget(string reason) => new()
    {
        ["status"] = "error", ["error"] = reason, ["ActionRejected"] = true, ["RejectReason"] = reason
    };

    private static bool TryGetRequiredString(Dictionary<string, JsonElement> data, string name, out string value)
    {
        value = "";
        return data.TryGetValue(name, out var element) && element.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value = element.GetString() ?? "");
    }

    private static bool TryGetRequiredRevision(Dictionary<string, JsonElement> data, out long revision)
    {
        revision = 0;
        return data.TryGetValue("expected_state_revision", out var element) && element.TryGetInt64(out revision);
    }

    private static Dictionary<string, object?>? ResolveExactCardSelection(
        NCardGridSelectionScreen screen, RunState runState, Dictionary<string, JsonElement> data,
        IReadOnlyList<CardModel> gridCards, out int resolvedIndex)
    {
        resolvedIndex = -1;
        bool exactScreen = IsExactTargetScreen(screen);
        bool hasAnyIdentity = data.ContainsKey("card_instance_id") || data.ContainsKey("run_session_id")
                              || data.ContainsKey("expected_state_revision") || data.ContainsKey("action_id");
        if (!exactScreen && !hasAnyIdentity)
            return null; // legacy non-exact choose-card flow remains unchanged.
        if (!TryGetRequiredString(data, "card_instance_id", out var requestedId)
            || !TryGetRequiredString(data, "run_session_id", out var requestedRun)
            || !TryGetRequiredString(data, "action_id", out var actionId)
            || !TryGetRequiredRevision(data, out var expectedRevision))
            return RejectExactTarget("IllegalTarget");
        var scope = GetRunIdentityScope(runState);
        if (!string.Equals(requestedRun, scope.RunSessionId, StringComparison.Ordinal))
            return RejectExactTarget("MissingInstance");
        scope.Revision.Observe(screen, SelectionFingerprint(screen, runState));
        if (expectedRevision != scope.StateRevision)
            return RejectExactTarget("StaleRevision");
        if (!IsExactTargetScreen(screen) || actionId != $"{SelectionActionType(screen)}:{requestedId}")
            return RejectExactTarget("IllegalTarget");
        var matches = gridCards.Select((card, index) => new { card, index })
            .Where(item => TryGetMasterDeckCardInstanceId(runState, item.card, out var identity)
                           && string.Equals(identity, requestedId, StringComparison.Ordinal))
            .ToList();
        if (matches.Count == 0) return RejectExactTarget("MissingInstance");
        if (matches.Count != 1) return RejectExactTarget("AmbiguousIdentity");
        resolvedIndex = matches[0].index;
        return new Dictionary<string, object?>();
    }

    private static bool TryGetMasterDeckCardInstanceId(RunState runState, CardModel card, out string cardInstanceId)
    {
        cardInstanceId = "";
        var player = LocalContext.GetMe(runState);
        if (player == null || !player.Deck.Cards.Any(deckCard => ReferenceEquals(deckCard, card)))
            return false;
        cardInstanceId = GetCardIdentity(runState, card).CardInstanceId;
        return true;
    }
}
