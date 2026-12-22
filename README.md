# STS2 Autopilot

面向《杀戮尖塔 2》（Slay the Spire 2）的**解耦式 LLM 局外决策 Agent 框架**：由轻量游戏端 REST Mod（C#）与独立无头决策引擎（TypeScript / Node.js）组成。

已实测支持单机模式从头至尾自主游玩通关（包含地图路线规划、商店序列、事件/变牌/删牌序列、营地决策与跨局 SQLite 决策账本）。

## 架构概览

```mermaid
flowchart LR
    Game["Slay the Spire 2<br/>(Godot / C#)"] --> Mod["mod/ (STS2_MCP.dll)<br/>REST API :15526"]
    Mod <-->|"GET state / POST action"| Client["agent/src/sts2/client.ts"]
    Client <--> Loop["Sts2AgentLoop<br/>(确定性执行与状态校验)"]
    Loop <--> Decision["local-decision.ts<br/>(分层 Prompt + 同幕 Session Cache)"]
    Decision <--> LLM["任意 OpenAI 兼容 LLM"]
    Decision --> Knowledge["local-knowledge.ts<br/>(机制/附魔/Boss 简报)"]
    Loop --> Store["local-store.ts<br/>(SQLite 账本 + Chronicle)"]
```

## 核心特性

- **Mod 与决策完全解耦**：修改 Prompt、切换模型、跑离线评测或实验，无需重编 DLL 或重启游戏。
- **确定性序列规划**：商店购买、事件删牌、变牌与整幕路线采用预测驱动 + 执行期逐步校验，状态偏离立即中止并重算。
- **分层 Prompt 与同幕会话缓存**：静态系统前缀 + 18 个场景专属判据 + 确定性微型战术提醒 + 可配置 `sessionCache`（命中上游 Prompt Cache）。
- **轻量外部依赖**：`mod/` 已移除无用的 `FullMapPreview` 与 `intentgraph2core`，编译期仅依赖 `RandomForeseer`（运行期清单保留 `RandomForeseer` 与 `OmniscientCrystalSphere`）。
- **可观测与可复盘**：内置 `brainLogger` 终端实时日志、`sts2_chronicle.jsonl` 回放流与独立 SQLite 决策账本。

## 目录结构

```text
sts2-autopilot-oss/
├── mod/                    # 游戏端 C# Mod（基于 MIT 上游 Gennadiyev/STS2MCP 二开）
├── agent/                  # 独立 TypeScript 自主决策引擎
│   ├── src/
│   │   ├── compat/         # 轻量类型与工具兼容层
│   │   ├── sts2/           # 主循环、局外决策、规划器、知识检索与 SQLite 存储
│   │   └── cli.ts          # 无头启动入口（--status / --play / --takeover）
│   ├── package.json
│   └── tsconfig.json
├── scripts/                # 离线数据同步与提示词评测脚本
└── docs/
    └── MIGRATION_AUDIT.md  # 剥离清单、脱敏记录与后续重构建议
```

## 前置依赖

- **Node.js ≥ 22.6**（使用原生 `node:sqlite` 与 `--experimental-transform-types`）
- **.NET SDK 9.0**（仅自行编译 `mod/` 时需要）
- **游戏端外部 Mod**：
  - **`RandomForeseer`**（编译期 + 运行期必需；编译时需指向 `lib/<version>/` 下的真实程序集，不能用根目录 Loader 壳）
  - **`OmniscientCrystalSphere`**（`mod_manifest.json` 运行期依赖）
  - **`CombatSolver`**（战斗内自动出牌：**本 Agent 专注局外决策**，默认 `combatMode='native'` 不直接出战斗牌，请在游戏中提前开启 `CombatSolver` 的 Full Auto 模式）

## 快速开始

### 1. 编译并安装游戏端 Mod

```powershell
dotnet build mod/STS2_MCP.csproj -c Release `
  -p:STS2GameDir="<path-to-Slay-the-Spire-2>" `
  -p:RandomForeseerDir="<path-to-RandomForeseer>/lib/<version>"
```

将编译输出的 `STS2_MCP.dll` 与 `mod/mod_manifest.json` 放入 `<SlayTheSpire2>/mods/STS2_MCP/`，启动游戏并启用 Mod，默认监听 `http://127.0.0.1:15526`（仅绑定本机回环地址，**无鉴权**，请勿暴露到公网）。

### 2. 配置并运行 Agent

```powershell
cd agent
npm install
copy ..\.env.example ..\.env
```

编辑根目录 `.env`，填写 3 个必填项：
- `STS2_LLM_BASE_URL`：OpenAI 兼容接口地址（如 `https://api.deepseek.com/v1`）
- `STS2_LLM_API_KEY`：API 密钥
- `STS2_LLM_MODEL`：模型名称

可选调优项见 `.env.example`（已默认开启同幕多轮会话缓存 `STS2_SESSION_CACHE_ENABLED=true`、`STS2_SESSION_CACHE_MAX_TURNS=4`）。

```powershell
npm run typecheck
npm run start -- --status              # 探测 Mod 连接与生效配置
npm run start -- --play                # 启动无头自主游玩主循环
npm run start -- --play --takeover     # 立即接管当前进行中的单机对局
```

常用参数：`--poll-ms <ms>`、`--action-delay-ms <ms>`。

## 许可证与致谢

- 本仓库整体采用 [MIT License](LICENSE)。
- `mod/` 基于 [Gennadiyev/STS2MCP](https://github.com/Gennadiyev/STS2MCP)（MIT，`Copyright 2026 Yikun Ji (Kunologist)`）二次开发，已保留原版权声明。
- 本仓库不包含《杀戮尖塔 2》游戏本地化原文、反编译源码或第三方网站抓取快照；如需本地词表请使用 `scripts/` 下的脚本自行生成。
