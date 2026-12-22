# 开源剥离审计清单

本文件记录 `D:\sts2-autopilot-oss` 相对于原本地仓库的抽取范围、脱敏修改与后续待办。

## 1. 已迁入内容

- `mod/`：从 `D:\战斗求解器\STS2MCP-main` 净复制（已排除 `bin/`、`obj/`、`out/`、`.backup-20261015-impact/`、`*.log`、`.pytest_cache/`、`.claude/settings.local.json`）。
  - 已修复 `McpMod.Actions.cs` 中 3 处硬编码 Steam 截图目录，改为 `GetScreenshotDir()`（优先读环境变量 `STS2_MCP_SCREENSHOT_DIR`，默认系统临时目录）。
  - 保留原 MIT 版权声明（`Copyright 2026 Yikun Ji (Kunologist)`）。
- `agent/src/sts2/`：从 `D:\Cortico-official\src\worlds\sts2\` 抽取的 65 个纯 STS2 核心 TS 模块 + `data/potion-knowledge.json`。
  - 已将 `../../core/util.ts`、`../../core/types.ts`、`../../world.ts`、`../shared/neighbor-execution.ts` 重写为 `../compat/*`。
  - 已清理 `config.ts` 中默认角色名 `['illya', '伊莉雅']`，并将默认 `dataBackend` / `decisionBackend` 改为 `'local'`。
- `agent/src/compat/`：轻量宿主兼容层（替代 `Cortico` 原生类型与工具函数）。
- `agent/src/cli.ts`：独立无头 CLI 骨架。
- `scripts/`：7 个 STS2 离线数据同步与评测脚本；已移除 `match-sts2-relics.py` 中硬编码的本机 venv 路径。

## 2. 已排除内容（未带入本仓库）

### 平台/宿主/个人桥接文件
- `neighbor-usage-bridge.ts`
- `local-chat-bridge.ts`
- `world-communication.ts`
- `stream-vote.ts`
- `vote-window.ts`
- `deck-share.ts`
- `definition.ts`
- `world.ts`（后续需用独立无头 Runner 替代）
- `brain-watch.py`（含个人路径、3099 端口与角色硬编码）
- `webui/client.ts`、`webui/README.md`

### 仅保留空类型/空实现的占位文件
- `chat-text.ts`（仅保留 `localizeSts2Node` 纯映射）
- `chat-control.ts`（仅保留 `Sts2ChatDecisionImage` 类型）
- `history-share.ts`（仅保留 `Sts2HistoryEntry` 类型）
- `neighbor-decision-bridge.ts`（仅保留 `Sts2DecisionMemoryRecord` 类型）
- `neighbor-fact-bridge.ts`（仅保留 `Sts2RuntimeFact` 类型）
- `neighbor-report-bridge.ts`（仅保留 `Sts2RunReview` 类型）
- `audience-correction.ts`（空实现 `selectAudienceCandidateDecisions`）

### 版权/提取数据文件（已加入 `.gitignore`，请通过脚本本地生成）
- `data/card-names-zh.json`
- `data/sts2_hook_lifecycle.json`
- `data/advisor-data.json`

## 3. 正式公开发布前待办

1. **自主游玩 Runner（已完成）**：`agent/src/cli.ts` 已接入 `Sts2AgentLoop` + `Sts2LocalStore` + `Sts2LocalKnowledge` + `chooseSts2OptionLocally` + `createSts2PromptCompleter`，支持 `--status`、`--play`、`--takeover`、`--poll-ms`、`--action-delay-ms`。
2. **彻底清除残留 `qq` / `neighbor` 字面量**：
   - `local-decision.ts`、`local-store.ts`、`cognitive-choice.ts`、`local-schema.ts`、`config.ts` 中仍有少量 `qq` 枚举/正则、`neighbor_persona` 字段和历史注释，建议在 MVP 跑通后逐个抽象为通用的 `sessionId` / `source` 字段。
3. **拆分超大文件**：`local-store.ts`（6.3k 行）、`local-decision.ts`（6.0k 行）、`agent-loop.ts`（3.9k 行）、`local-knowledge.ts`（3.4k 行）。
4. **安全扫描**：运行 `git init` 后，在首次 push 前用 `gitleaks` 或同类工具做一次全量敏感信息扫描。
5. **Mod 编译与外部依赖**：已移除无用的 `FullMapPreview` 与 `intentgraph2core`（含 `McpMod.IntentGraph.cs`、`McpMod.MapPrediction.cs`、`mod_manifest.json` 依赖与 `.csproj` 引用）。`mod/STS2_MCP.csproj` 目前仅保留 `RandomForeseer` 作为外部编译依赖；编译时通过 `-p:RandomForeseerDir=...` 指定 `lib/<version>/` 下的真实程序集目录即可（当前已实测通过 Release 编译，0 错误）。
6. **实机验证**：`agent/` 已通过 `npm install` + `npm run typecheck`（0 错误）与 `npm run start -- --status`；`mod/` 已通过 `dotnet build -c Release`（0 错误）。
