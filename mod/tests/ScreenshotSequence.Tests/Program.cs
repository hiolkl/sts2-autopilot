using STS2_MCP;

int checks = 0;
foreach (int loadingFrames in new[] { 0, 2, 8 })
{
    int frames = 0, captures = 0;
    string image = await GameScreenshotSequence.Capture(() => "event-page", () => frames > loadingFrames,
        () => { frames++; return Task.CompletedTask; },
        () => { captures++; return "complete-text-image"; }, () => false);
    if (frames != loadingFrames + 2 || captures != 1 || image != "complete-text-image")
        throw new Exception("Screenshot did not wait for completed visuals and stable frames");
    checks++;
}
foreach (int changedFrame in new[] { 1, 2 })
{
    int frames = 0, captures = 0;
    try
    {
        await GameScreenshotSequence.Capture(() => frames >= changedFrame ? "next-room" : "selected-card", () => true,
            () => { frames++; return Task.CompletedTask; }, () => ++captures, () => false);
        throw new Exception("Changed page was captured");
    }
    catch (InvalidOperationException)
    {
        if (captures != 0) throw new Exception("Capture happened after page change");
        checks++;
    }
}
foreach (bool expireBeforeFirstFrame in new[] { true, false })
{
    int frames = 0, captures = 0;
    try
    {
        await GameScreenshotSequence.Capture(() => "event", () => false,
            () => { frames++; return Task.CompletedTask; }, () => ++captures,
            () => expireBeforeFirstFrame || frames >= 3);
        throw new Exception("Expired request was captured");
    }
    catch (TimeoutException)
    {
        if (captures != 0 || frames != (expireBeforeFirstFrame ? 0 : 3)) throw new Exception("Expired capture had side effects");
        checks++;
    }
}
Console.WriteLine($"截图时机回归通过：{checks}项");
