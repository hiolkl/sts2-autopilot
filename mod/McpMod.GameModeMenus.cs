using System;
using System.Collections.Generic;
using System.Linq;
using Godot;
using MegaCrit.Sts2.Core.Nodes.Screens.Blitz;
using MegaCrit.Sts2.Core.Nodes.Screens.Dread;
using MegaCrit.Sts2.Core.Nodes.Screens.CharacterSelect;

namespace STS2_MCP;

public static partial class McpMod
{
    private static void AddGameModeMenuState(Dictionary<string, object?> result, Control screen, string mode)
    {
        result["state_type"] = "menu";
        result["menu_screen"] = mode;
        var options = FindAll<NCharacterSelectButton>(screen)
            .Where(button => button.Character != null && IsNodeVisible(button))
            .Select(button => new Dictionary<string, object?> {
                ["name"] = button.Character!.Id.Entry, ["enabled"] = !button.IsLocked
            }).ToList();
        AddMenuOptionIfVisible(options, screen, "_backButton", "back");
        AddMenuOptionIfVisible(options, screen, "_embarkButton", "confirm");
        result["options"] = options;
    }

    private static Dictionary<string, object?> ExecuteGameModeMenuOption(Control screen, string option, string? seed)
    {
        if (option == "back") return ClickMenuButtonField(screen, "_backButton", "Going back", "Back is unavailable");
        if (option == "confirm" || option == "embark")
        {
            if (!string.IsNullOrWhiteSpace(seed)) return Error("Seeded starts must use the custom run screen");
            return ClickMenuButtonField(screen, "_embarkButton", "Embarking on run", "Embark is unavailable");
        }
        var button = FindAll<NCharacterSelectButton>(screen).FirstOrDefault(button =>
            button.Character != null && IsNodeVisible(button) &&
            (string.Equals(button.Character.Id.Entry, option, StringComparison.OrdinalIgnoreCase) ||
             string.Equals(SafeGetText(() => button.Character.Title), option, StringComparison.OrdinalIgnoreCase)));
        if (button == null || button.IsLocked) return Error($"Character '{option}' is unavailable or locked");
        button.Select();
        return new Dictionary<string, object?> { ["status"] = "ok", ["message"] = "Character selected" };
    }
}
