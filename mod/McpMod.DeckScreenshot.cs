using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;
using MegaCrit.Sts2.Core.Context;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Entities.Cards;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Nodes.Cards;
using MegaCrit.Sts2.Core.Runs;

namespace STS2_MCP;

public static partial class McpMod
{
    private static bool _capturingDeck;

    private static void HandleDeckScreenshot(HttpListenerRequest request, HttpListenerResponse response)
    {
        if (request.HttpMethod != "POST") { SendError(response, 405, "Method not allowed"); return; }
        try
        {
            if (request.ContentLength64 < 0 || request.ContentLength64 > 4096) throw new InvalidOperationException("Invalid deck capture request");
            using var document = JsonDocument.Parse(new StreamReader(request.InputStream).ReadToEnd());
            var runId = document.RootElement.GetProperty("run_session_id").GetString();
            var seed = document.RootElement.GetProperty("seed").GetString();
            if (string.IsNullOrWhiteSpace(runId) || string.IsNullOrWhiteSpace(seed)) throw new InvalidOperationException("Missing run identity");
            var deadline = DateTime.UtcNow.AddSeconds(8);
            var png = RunOnMainThread(() => CaptureDeckImage(runId, seed, deadline)).Unwrap()
                .WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            response.ContentType = "image/png";
            response.Headers.Add("X-Sts2-Capture-Source", "native_deck_cards");
            response.Headers.Add("X-Sts2-Run-Session", runId);
            response.Headers.Add("Cache-Control", "no-store");
            response.ContentLength64 = png.Length;
            response.OutputStream.Write(png, 0, png.Length);
            response.Close();
        }
        catch (Exception ex) { SendError(response, 503, $"Deck capture unavailable: {ex.Message}"); }
    }

    private static async Task<byte[]> CaptureDeckImage(string runId, string seed, DateTime deadline)
    {
        var run = RunManager.Instance.DebugOnlyGetState();
        void Check()
        {
            if (DateTime.UtcNow >= deadline) throw new TimeoutException("Deck capture expired");
            if (run == null || !ReferenceEquals(run, RunManager.Instance.DebugOnlyGetState())
                || GetRunIdentityScope(run).RunSessionId != runId || run.Rng.StringSeed != seed)
                throw new InvalidOperationException("Run changed");
            if (CombatManager.Instance.IsInProgress) throw new InvalidOperationException("Deck capture is unavailable during combat");
        }
        Check();
        if (_capturingDeck) throw new InvalidOperationException("Deck capture already in progress");
        var player = LocalContext.GetMe(run!) ?? throw new InvalidOperationException("Player unavailable");
        var cards = player.Deck.Cards.ToArray();
        void Unchanged()
        {
            Check();
            if (!cards.SequenceEqual(player.Deck.Cards)) throw new InvalidOperationException("Deck changed during capture");
        }
        return await RenderDeckImage(cards, $"{player.Character.Title.GetFormattedText()} · 卡组 {cards.Length} 张 · 种子 {seed}", Unchanged);
    }

    private static async Task<byte[]> RenderDeckImage(CardModel[] cards, string caption, Action check)
    {
        check();
        if (_capturingDeck) throw new InvalidOperationException("Deck capture already in progress");
        if (cards.Length == 0) throw new InvalidOperationException("Deck is empty");
        const int padding = 40, cellWidth = 340, cellHeight = 470, header = 110;
        var columns = cards.Length > 16 ? 5 : 4;
        var logicalWidth = padding * 2 + Math.Min(columns, cards.Length) * cellWidth;
        var logicalHeight = header + padding + (int)Math.Ceiling(cards.Length / (double)columns) * cellHeight;
        // 采用 1.5x/1.25x 超采样光栅化卡面字体与边框细节，大卡组使用 5 列减少极端高宽比。
        var renderScale = cards.Length <= 25 ? 1.5f : 1.25f;
        var width = Mathf.RoundToInt(logicalWidth * renderScale);
        var height = Mathf.RoundToInt(logicalHeight * renderScale);
        if (width > 12000 || height > 12000) throw new InvalidOperationException("Deck image exceeds rendering limit");
        if (Engine.GetMainLoop() is not SceneTree tree) throw new InvalidOperationException("Scene tree unavailable");
        // 隔离 World3D，避免受主场景 NGame.WorldEnvironment（如营地休息压暗去饱和特效）影响
        var viewport = new SubViewport
        {
            Size = new Vector2I(width, height),
            Size2DOverride = new Vector2I(logicalWidth, logicalHeight),
            Size2DOverrideStretch = true,
            TransparentBg = false,
            OwnWorld3D = true,
            World2D = new World2D(),
            CanvasItemDefaultTextureFilter = Viewport.DefaultCanvasItemTextureFilter.Linear,
            RenderTargetUpdateMode = SubViewport.UpdateMode.Always,
            Disable3D = true
        };
        _capturingDeck = true;
        try
        {
            tree.Root.AddChild(viewport);
            viewport.AddChild(new ColorRect { Color = new Color(0.06f, 0.07f, 0.1f), Size = new Vector2(logicalWidth, logicalHeight), MouseFilter = Control.MouseFilterEnum.Ignore });
            var title = new Label { Text = caption,
                Position = new Vector2(padding, 25), Size = new Vector2(logicalWidth - padding * 2, 60) };
            title.AddThemeFontSizeOverride("font_size", 30);
            viewport.AddChild(title);
            for (var i = 0; i < cards.Length; i++)
            {
                // Rendering changes DynamicVar previews; use detached clones only.
                var copy = (CardModel)cards[i].MutableClone();
                var node = NCard.Create(copy) ?? throw new InvalidOperationException("Card renderer unavailable");
                viewport.AddChild(node);
                node.Scale = Vector2.One;
                node.Position = new Vector2(padding + cellWidth * (i % columns) + 150, header + cellHeight * (i / columns) + 211);
                node.UpdateVisuals(PileType.Deck, CardPreviewMode.Normal);
            }
            for (var i = 0; i < 3; i++)
            {
                await tree.ToSignal(RenderingServer.Singleton, RenderingServer.SignalName.FramePostDraw);
                check();
            }
            using var image = viewport.GetTexture().GetImage();
            if (image.IsEmpty()) throw new InvalidOperationException("Deck rendering unavailable");
            return image.SavePngToBuffer();
        }
        finally { viewport.QueueFree(); _capturingDeck = false; }
    }
}
