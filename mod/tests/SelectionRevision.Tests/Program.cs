using STS2_MCP;
using System.Text.Json;

var tests = new Dictionary<string, Action>
{
    ["polls preserve a selection request"] = () =>
    {
        var version = new SelectionRevision(); var screen = new object();
        var requested = version.Observe(screen, "unchanged");
        for (var i = 0; i < 1000; i++) Equal(requested, version.Observe(screen, "unchanged"));
    },
    ["changes before submission reject the old request without a poll"] = () =>
    {
        foreach (var field in new[] { "selected", "deck", "gold", "hp", "upgrade", "enchantment", "preview", "limits", "legality", "confirm" })
        {
            var version = new SelectionRevision(); var screen = new object();
            var state = new Dictionary<string, string> { [field] = "before" };
            var requested = version.Observe(screen, JsonSerializer.Serialize(state));
            state[field] = "after";
            var current = version.Observe(screen, JsonSerializer.Serialize(state));
            Equal(true, current > requested);
            Equal(current, version.Observe(screen, JsonSerializer.Serialize(state)));
        }
    },
    ["identical new pages invalidate old targets"] = () =>
    {
        var version = new SelectionRevision();
        var requested = version.Observe(new object(), "same deck");
        Equal(true, version.Observe(new object(), "same deck") > requested);
    },
    ["leaving and reopening a page invalidates its request"] = () =>
    {
        var version = new SelectionRevision(); var screen = new object();
        var requested = version.Observe(screen, "same deck");
        version.Observe(null, null);
        Equal(true, version.Observe(screen, "same deck") > requested);
    },
    ["successful dispatch fences duplicate requests before UI transition"] = () =>
    {
        var version = new SelectionRevision(); var screen = new object();
        var requested = version.Observe(screen, "before");
        version.Invalidate();
        Equal(true, version.Value > requested);
        var refreshed = version.Observe(screen, "before");
        Equal(true, refreshed > requested);
        Equal(refreshed, version.Observe(screen, "before"));
    },
    ["returning to an earlier selection does not revive its request"] = () =>
    {
        var version = new SelectionRevision(); var screen = new object();
        var requested = version.Observe(screen, "none selected");
        version.Observe(screen, "one selected");
        Equal(true, version.Observe(screen, "none selected") > requested);
    }
};
foreach (var (name, test) in tests) { test(); Console.WriteLine($"PASS {name}"); }
Console.WriteLine($"{tests.Count}/{tests.Count} passed");
static void Equal<T>(T expected, T actual)
{
    if (!EqualityComparer<T>.Default.Equals(expected, actual)) throw new Exception($"Expected {expected}, got {actual}");
}
