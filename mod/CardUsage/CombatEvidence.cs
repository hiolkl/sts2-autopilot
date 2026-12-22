using System;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace STS2_MCP.CardUsage;

// 独立于贡献汇总的原始证据；压缩正文仅用于本地同步，不用于提示词。
public sealed record CombatEvidence
{
    [JsonPropertyName("version")] public int Version { get; init; } = 1;
    [JsonPropertyName("source")] public string Source { get; init; } = "ritsumetrics";
    [JsonPropertyName("encoding")] public string Encoding { get; init; } = "gzip-base64";
    [JsonPropertyName("status")] public string Status { get; init; } = "unavailable";
    [JsonPropertyName("reason")] public string? Reason { get; init; }
    [JsonPropertyName("sha256")] public string? Sha256 { get; init; }
    [JsonPropertyName("rawBytes")] public int RawBytes { get; init; }
    [JsonPropertyName("payload")] public string? Payload { get; init; }

    internal static CombatEvidence Pack(object raw, bool incomplete)
    {
        var options=new JsonSerializerOptions {PropertyNamingPolicy=JsonNamingPolicy.CamelCase};
        options.Converters.Add(new JsonStringEnumConverter());
        var bytes=JsonSerializer.SerializeToUtf8Bytes(raw,options);
        if(bytes.Length>32*1024*1024)return new(){Reason="raw_size_limit"};
        using var stream=new MemoryStream();
        using(var gzip=new GZipStream(stream,CompressionLevel.Fastest,true))gzip.Write(bytes);
        if(stream.Length>1024*1024)return new(){Reason="compressed_size_limit"};
        return new(){Status=incomplete?"partial":"complete",Reason=incomplete?"source_dropped_details":null,
            RawBytes=bytes.Length,Sha256=Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant(),
            Payload=Convert.ToBase64String(stream.ToArray())};
    }
}
