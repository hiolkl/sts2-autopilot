namespace STS2_MCP;

// Repeated reads of the same selection leave its revision unchanged.
internal sealed class SelectionRevision
{
    private object? _screen;
    private string? _state;
    public long Value { get; private set; }

    public long Observe(object? screen, string? state)
    {
        if (screen == null || !ReferenceEquals(screen, _screen) || state != _state)
            Value++;
        _screen = screen;
        _state = state;
        return Value;
    }

    // Fence duplicate submissions before the UI completes its transition.
    public void Invalidate()
    {
        Value++;
        _screen = null;
        _state = null;
    }
}
