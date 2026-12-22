using System;
using System.Collections.Generic;
using System.Net;
using System.Reflection;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;
using HarmonyLib;
using MegaCrit.Sts2.Core.Nodes.Screens.Map;
using MegaCrit.Sts2.Core.Nodes;
using MegaCrit.Sts2.Core.Nodes.Events;
using MegaCrit.Sts2.Core.Nodes.Rooms;
using MegaCrit.Sts2.Core.Nodes.Screens.Capstones;
using MegaCrit.Sts2.Core.Nodes.Screens.Overlays;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.Platform;

namespace STS2_MCP;

public static partial class McpMod
{
    private static bool _mapShareCapturePatched;
    private static NMapShareButton? _officialMapShareButton;
    private static byte[]? _officialMapSharePng;
    private static Exception? _officialMapShareError;

    private static void InitializeMapShareCapture()
    {
        // 在官方分享方法首次 JIT 前安装，避免 Steam 包装方法已内联后漏捕图像。
        try { EnsureMapShareCapturePatch(); }
        catch (Exception ex) { GD.PrintErr($"[STS2 MCP] Map share capture unavailable: {ex.Message}"); }
    }

    private static void EnsureMapShareCapturePatch()
    {
        if (_mapShareCapturePatched) return;
        var writerType = Type.GetType("Steamworks.SteamScreenshots, Steamworks.NET")
            ?? throw new TypeLoadException("Steam screenshot writer unavailable");
        var write = AccessTools.Method(writerType, "WriteScreenshot",
            new[] { typeof(byte[]), typeof(uint), typeof(int), typeof(int) })
            ?? throw new MissingMethodException("Steam map screenshot writer unavailable");
        new Harmony("com.sts2mcp.map-share-capture").Patch(write,
            prefix: new HarmonyMethod(typeof(McpMod), nameof(CaptureSharedMapPixels)));
        _mapShareCapturePatched = true;
    }

    private static void HandleMapShareScreenshot(HttpListenerRequest request, HttpListenerResponse response)
    {
        if (request.HttpMethod != "POST")
        {
            SendError(response, 405, "Method not allowed");
            return;
        }
        try
        {
            var route = ReadMapRouteDrawing(request);
            // 超时的排队请求不能在恢复渲染后补做一次分享。
            var deadline = DateTime.UtcNow.AddSeconds(8);
            var png = RunOnMainThread(() =>
            {
                if (DateTime.UtcNow >= deadline)
                    throw new TimeoutException("Map share request expired before rendering resumed");
                if (route != null) ApplyMapRouteDrawing(route);
                return CaptureOfficialMapShare();
            }).Unwrap().WaitAsync(TimeSpan.FromSeconds(8)).GetAwaiter().GetResult();
            response.ContentType = "image/png";
            response.Headers.Add("X-Sts2-Capture-Source", "official_map_share");
            if (route != null) response.Headers.Add("X-Sts2-Run-Session", route.RunSessionId);
            response.Headers.Add("Cache-Control", "no-store");
            response.ContentLength64 = png.Length;
            response.OutputStream.Write(png, 0, png.Length);
            response.Close();
        }
        catch (Exception ex)
        {
            SendError(response, 503, $"Official map share unavailable: {ex.Message}");
        }
    }

    private static async Task<byte[]> CaptureOfficialMapShare()
    {
        if (PlatformUtil.PrimaryPlatform != PlatformType.Steam)
            throw new InvalidOperationException("Official map capture currently requires the Steam share path");
        if (Engine.GetMainLoop() is not SceneTree tree
            || FindOfficialMapShareButton(tree.Root) is not NMapShareButton button || !button.IsVisibleInTree())
            throw new InvalidOperationException("Map share button is not visible");
        if (_officialMapShareButton != null || button.IsTakingScreenshot())
            throw new InvalidOperationException("Map share is already in progress");

        var copy = typeof(NMapShareButton).GetMethod("CopyMapScreenshot", BindingFlags.Instance | BindingFlags.NonPublic)
            ?? throw new MissingMethodException("Official CopyMapScreenshot method unavailable");
        EnsureMapShareCapturePatch();
        _officialMapShareButton = button;
        _officialMapSharePng = null;
        _officialMapShareError = null;
        try
        {
            // 与点击官方分享按钮使用相同方法；等待其 finally 归还地图和顶栏。
            var sharing = copy.Invoke(button, null) as Task
                ?? throw new InvalidOperationException("Official map share did not return a task");
            // 官方先创建 Once 视口，下一处理帧才摆正地图；首次绘制可能已消耗。
            // 仅让本次临时视口持续绘制，直到官方取图并在 finally 释放。
            var viewport = typeof(NMapShareButton).GetField("_subViewport", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(button) as SubViewport;
            if (viewport != null) viewport.RenderTargetUpdateMode = SubViewport.UpdateMode.Always;
            await sharing;
            if (_officialMapShareError != null) throw _officialMapShareError;
            return _officialMapSharePng ?? throw new InvalidOperationException("Official share produced no map image");
        }
        finally
        {
            _officialMapShareButton = null;
            _officialMapSharePng = null;
            _officialMapShareError = null;
        }
    }

    // 旁路复制本次官方分享的 RGB 数据；保留官方 Steam 保存和提示。
    private static void CaptureSharedMapPixels(byte[] __0, uint __1, int __2, int __3)
    {
        var button = _officialMapShareButton;
        if (button == null || !GodotObject.IsInstanceValid(button) || !button.IsTakingScreenshot()) return;
        try
        {
            var viewport = typeof(NMapShareButton).GetField("_subViewport", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(button) as SubViewport;
            if (viewport == null || viewport.Size.X != __2 || viewport.Size.Y != __3) return;
            if (__2 <= 0 || __3 <= 0 || __1 != __0.Length || (long)__2 * __3 * 3 != __0.Length)
                throw new InvalidOperationException("Invalid official map RGB image");
            using var image = Image.CreateFromData(__2, __3, false, Image.Format.Rgb8, __0);
            _officialMapSharePng = image.SavePngToBuffer();
        }
        catch (Exception ex) { _officialMapShareError = ex; }
    }

    private static NMapShareButton? FindOfficialMapShareButton(Node node)
    {
        if (node is NMapShareButton button && button.IsVisibleInTree()) return button;
        foreach (var child in node.GetChildren())
        {
            var found = FindOfficialMapShareButton(child);
            if (found != null) return found;
        }
        return null;
    }

    // 截取游戏自身渲染纹理，不读取桌面或操作 Steam 截图快捷键。
    private static void HandleGameScreenshot(HttpListenerRequest request, HttpListenerResponse response)
    {
        if (request.HttpMethod != "GET")
        {
            SendError(response, 405, "Method not allowed");
            return;
        }
        try
        {
            var deadline = DateTime.UtcNow.AddSeconds(8);
            string? capturedState = null;
            string? capturedRun = null;
            var png = RunOnMainThread(async () =>
            {
                if (DateTime.UtcNow >= deadline) throw new TimeoutException("Game screenshot expired before rendering resumed");
                if (Engine.GetMainLoop() is not SceneTree tree)
                    throw new InvalidOperationException("Game scene tree unavailable");
                var state = BuildGameState();
                capturedState = state.GetValueOrDefault("state_type")?.ToString();
                capturedRun = state.GetValueOrDefault("run_session_id")?.ToString();
                if (request.QueryString["expected_state"] is string expectedState && expectedState != capturedState
                    || request.QueryString["expected_run_session"] is string expectedRun && expectedRun != capturedRun)
                    throw new InvalidOperationException("Screenshot page does not match request");
                var run = RunManager.Instance.DebugOnlyGetState();
                var page = ScreenshotPageIdentity(state);
                string Identity()
                {
                    if (!ReferenceEquals(run, RunManager.Instance.DebugOnlyGetState())) return "run_changed";
                    var overlay = NOverlayStack.Instance?.Peek() as Node;
                    var capstone = NCapstoneContainer.Instance?.CurrentCapstoneScreen as Node;
                    return $"{overlay?.GetInstanceId()}:{capstone?.GetInstanceId()}:{IsMapScreenOpenOrVisible()}:{run?.CurrentRoom?.GetHashCode()}";
                }
                return await GameScreenshotSequence.Capture(Identity,
                    () => IsScreenshotVisualReady(tree),
                    async () => { await tree.ToSignal(tree, SceneTree.SignalName.ProcessFrame); },
                    () =>
                    {
                        if (DateTime.UtcNow >= deadline) throw new TimeoutException("Game screenshot expired");
                        if (ScreenshotPageIdentity(BuildGameState()) != page)
                            throw new InvalidOperationException("Screenshot target changed before rendering");
                        // 读取纹理前主动绘制本帧，不能把后台窗口残留的上一帧当成当前页面。
                        RenderingServer.ForceDraw();
                        using var image = tree.Root.GetTexture().GetImage();
                        if (image == null || image.IsEmpty()) throw new InvalidOperationException("Game viewport image unavailable");
                        return image.SavePngToBuffer();
                    }, () => DateTime.UtcNow >= deadline);
            }).Unwrap().WaitAsync(TimeSpan.FromSeconds(9)).GetAwaiter().GetResult();
            response.ContentType = "image/png";
            response.Headers.Add("X-Sts2-Capture-Source", "game_viewport");
            response.Headers.Add("X-Sts2-Capture-Render", "fresh_frame");
            response.Headers.Add("X-Sts2-Capture-State", capturedState ?? "unknown");
            if (capturedRun != null) response.Headers.Add("X-Sts2-Run-Session", capturedRun);
            response.Headers.Add("Cache-Control", "no-store");
            response.ContentLength64 = png.Length;
            response.OutputStream.Write(png, 0, png.Length);
            response.Close();
        }
        catch (Exception ex)
        {
            SendError(response, 503, $"Game screenshot unavailable: {ex.Message}");
        }
    }

    private static bool IsScreenshotVisualReady(SceneTree tree)
    {
        if (_officialMapShareButton != null || FindAll<NTransition>(tree.Root).Any(transition => transition.InTransition)) return false;
        var layout = NEventRoom.Instance?.Layout;
        if (layout == null || !layout.IsVisibleInTree() || IsMapScreenOpenOrVisible()
            || NOverlayStack.Instance?.Peek() != null || NCapstoneContainer.Instance?.CurrentCapstoneScreen != null) return true;
        var tween = typeof(NEventLayout).GetField("_descriptionTween", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(layout) as Tween;
        if (tween != null && GodotObject.IsInstanceValid(tween) && tween.IsRunning()) return false;
        var description = typeof(NEventLayout).GetField("_description", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(layout) as RichTextLabel;
        if (description != null && description.IsVisibleInTree() && string.IsNullOrWhiteSpace(description.Text)) return false;
        return FindAll<RichTextLabel>(layout).Where(label => label.IsVisibleInTree() && !string.IsNullOrWhiteSpace(label.Text))
            .All(label => label.VisibleRatio >= 0.999 && label.Modulate.A >= 0.99f)
            && FindAll<NEventOptionButton>(layout).Where(button => button.IsVisibleInTree()).All(button => button.Modulate.A >= 0.99f);
    }

    private static string ScreenshotPageIdentity(Dictionary<string, object?> state)
    {
        var selection = state.GetValueOrDefault("card_select") as Dictionary<string, object?>;
        var eventState = state.GetValueOrDefault("event") as Dictionary<string, object?>;
        var overlayState = state.GetValueOrDefault("overlay") as Dictionary<string, object?>;
        return JsonSerializer.Serialize(new object?[] { state.GetValueOrDefault("state_type"), state.GetValueOrDefault("run_session_id"),
            state.GetValueOrDefault("run"), overlayState?.GetValueOrDefault("screen_type"), selection?.GetValueOrDefault("screen_type"), selection?.GetValueOrDefault("preview_showing"),
            selection?.GetValueOrDefault("selected_cards"), selection?.GetValueOrDefault("preview_cards"),
            eventState?.GetValueOrDefault("event_id"), eventState?.GetValueOrDefault("description"), eventState?.GetValueOrDefault("options") });
    }
}
