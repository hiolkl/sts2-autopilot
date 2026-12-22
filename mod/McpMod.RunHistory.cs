using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using MegaCrit.Sts2.Core.Combat;
using MegaCrit.Sts2.Core.Entities.Players;
using MegaCrit.Sts2.Core.Models;
using MegaCrit.Sts2.Core.Runs;
using MegaCrit.Sts2.Core.Saves;

namespace STS2_MCP;

public static partial class McpMod
{
    private static string HistoryFile(string id)
    {
        if (!Regex.IsMatch(id, @"^[0-9]{1,20}$")) throw new InvalidOperationException("Invalid history identity");
        return id + ".run";
    }

    private static RunHistory ReadNativeHistory(string id, int profile)
    {
        if (SaveManager.Instance.CurrentProfileId != profile) throw new InvalidOperationException("Profile changed");
        var loaded = SaveManager.Instance.LoadRunHistory(HistoryFile(id));
        if (!loaded.Success) throw new InvalidOperationException("History unavailable or unsupported");
        return loaded.SaveData ?? throw new InvalidOperationException("Empty history");
    }

    private static void HandleRunHistory(HttpListenerRequest request, HttpListenerResponse response)
    {
        if (request.HttpMethod != "GET") { SendError(response, 405, "Method not allowed"); return; }
        try
        {
            int offset = int.TryParse(request.QueryString["offset"], out var parsed) ? parsed : 0;
            if (offset < 0 || offset > 10000) throw new InvalidOperationException("Invalid history offset");
            var result = RunOnMainThread(() =>
            {
                var manager = SaveManager.Instance;
                int profile = manager.CurrentProfileId;
                var names = manager.GetAllRunHistoryNames().Select(Path.GetFileNameWithoutExtension)
                    .Where(id => id != null && Regex.IsMatch(id, @"^[0-9]{1,20}$"))
                    .OrderByDescending(id => id!.Length).ThenByDescending(id => id, StringComparer.Ordinal).ToArray();
                var entries = names.Skip(offset).Take(20).Select(id =>
                {
                    try
                    {
                        var history = ReadNativeHistory(id!, profile);
                        return (object)new { history_id = id, seed = history.Seed, ascension = history.Ascension,
                            win = history.Win, start_time = history.StartTime, completed_at = (double)history.StartTime + history.RunTime,
                            players = history.Players.Select(player => new { character = player.Character.Entry,
                                name = SaveUtil.CharacterOrDeprecated(player.Character).Title.GetFormattedText(), deck_count = player.Deck.Count() }).ToArray() };
                    }
                    catch { return new { history_id = id, unavailable = true }; }
                }).ToArray();
                return new { profile_id = profile, entries, next_offset = offset + 20 < names.Length ? (int?)(offset + 20) : null };
            }).WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            SendJson(response, result);
        }
        catch (Exception ex) { SendError(response, 503, $"Run history unavailable: {ex.Message}"); }
    }

    private static void HandleHistoryDeckScreenshot(HttpListenerRequest request, HttpListenerResponse response)
    {
        if (request.HttpMethod != "POST") { SendError(response, 405, "Method not allowed"); return; }
        try
        {
            if (request.ContentLength64 < 0 || request.ContentLength64 > 4096) throw new InvalidOperationException("Invalid history request");
            using var document = JsonDocument.Parse(new StreamReader(request.InputStream).ReadToEnd());
            string id = document.RootElement.GetProperty("history_id").GetString() ?? "";
            int profile = document.RootElement.GetProperty("profile_id").GetInt32();
            HistoryFile(id);
            var deadline = DateTime.UtcNow.AddSeconds(8);
            var png = RunOnMainThread(async () =>
            {
                void Check()
                {
                    if (DateTime.UtcNow >= deadline) throw new TimeoutException("History capture expired");
                    if (SaveManager.Instance.CurrentProfileId != profile) throw new InvalidOperationException("Profile changed");
                    if (CombatManager.Instance.IsInProgress) throw new InvalidOperationException("History capture unavailable during combat");
                }
                Check();
                var history = ReadNativeHistory(id, profile);
                if (history.Players.Count != 1) throw new InvalidOperationException("Select a singleplayer history");
                var saved = history.Players[0];
                var player = Player.CreateForNewRun(SaveUtil.CharacterOrDeprecated(saved.Character),
                    SaveManager.Instance.GenerateUnlockStateFromProgress(), saved.Id);
                var cards = saved.Deck.Select(serialized =>
                {
                    var card = CardModel.FromSerializable(serialized);
                    card.Owner = player;
                    return card;
                }).ToArray();
                return await RenderDeckImage(cards, $"历史卡组 · {player.Character.Title.GetFormattedText()} · {(history.Win ? "胜利" : "失败")} · 卡组 {cards.Length} 张 · 种子 {history.Seed}", Check);
            }).Unwrap().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();
            response.ContentType = "image/png";
            response.Headers.Add("X-Sts2-Capture-Source", "native_history_deck_cards");
            response.Headers.Add("X-Sts2-History-Id", id);
            response.Headers.Add("X-Sts2-Profile-Id", profile.ToString());
            response.Headers.Add("Cache-Control", "no-store");
            response.ContentLength64 = png.Length;
            response.OutputStream.Write(png, 0, png.Length);
            response.Close();
        }
        catch (Exception ex) { SendError(response, 503, $"History deck capture unavailable: {ex.Message}"); }
    }
}
