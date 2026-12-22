using System;
using System.Threading.Tasks;

namespace STS2_MCP;

internal static class GameScreenshotSequence
{
    internal static async Task<T> Capture<T>(Func<string> identity, Func<bool> ready,
        Func<Task> nextFrame, Func<T> drawAndCapture, Func<bool> expired)
    {
        var expected = identity();
        int stableFrames = 0;
        while (stableFrames < 2)
        {
            if (expired()) throw new TimeoutException("Game screenshot expired");
            await nextFrame();
            if (expired()) throw new TimeoutException("Game screenshot expired");
            if (identity() != expected) throw new InvalidOperationException("Screenshot page changed");
            stableFrames = ready() ? stableFrames + 1 : 0;
        }
        return drawAndCapture();
    }
}
