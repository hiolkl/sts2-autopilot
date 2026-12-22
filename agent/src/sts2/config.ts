/**
 * STS2 World 配置定义与控制台 Schema。
 */
import type { ConfigGroup } from '../compat/types.ts';
import type { WorldSection } from '../compat/world.ts';

export interface Sts2SimulationConfig {
  enabled: boolean;
  apiBase: string;
  timeoutMs: number;
  seeds: number;
  launcher?: Sts2SimLauncherConfig;
}

export interface Sts2SimLauncherConfig {
  enabled: boolean;
  executableFile: string;
  gameDataDir: string;
  startupTimeoutMs: number;
}

export interface Sts2SeedAssistanceConfig {
  enabled: boolean;
  apiBase: string;
  timeoutMs: number;
}

export const STS2_SIM_LAUNCHER_DEFAULTS: Sts2SimLauncherConfig = {
  enabled: false, executableFile: '', gameDataDir: '', startupTimeoutMs: 10000,
};

// 曾用 `STS2_SESSION_ID = 'sts2-local-decision'` 给专用端点请求头挂固定会话标识，
// 指望网关把同一局的决策钉在同一上游账号上、复用上游按账号隔离的隐式前缀缓存。
// 实测该假设不成立：网关每次请求都是 `temporaryChat: true` 的全新会话，上游没有可复用的
// 会话上下文；而网关自己的前缀续接要求历史里有 assistant 消息，这类 system+user 两段式
// 一次性决策结构上永远命中不了。静态标识唯一的效果是把这条流量钉死在一个账号上、
// 占掉它的并发槽位，故已移除，让请求按轮询分摊到各账号。

export interface Sts2LlmSessionCacheConfig {
  /** 是否启用同幕有界多轮会话以触发兼容反代的前缀续接缓存；默认 false。 */
  enabled?: boolean;
  /** 单条会话累计的最大轮数，达到上限后自动清空重开；默认 12。 */
  maxTurns?: number;
}

export interface Sts2LlmConfig {
  /** OpenAI 兼容接口；Cortico 执行推理，Neighbor 提供原有资料、计划与解析。 */
  baseURL?: string;
  /** 专用决策大模型 API Key */
  apiKey?: string;
  /** 专用端点的模型名称。 */
  model?: string;
  /** 思考模式：enabled/disabled 发送顶层 thinking 字段；reasoning_effort_only/off 只发标准 reasoning_effort。 */
  thinkingMode?: 'enabled' | 'disabled' | 'reasoning_effort_only' | 'off';
  /** 温度 */
  temperature?: number;
  /** 输出上限；0 或省略时沿用原决策协议的本轮预算。 */
  maxTokens?: number;
  /** 是否启用 SSE 流式请求；默认 false，可通过 STS2_LLM_STREAM=true 切回。 */
  stream?: boolean;
  /** 是否发送 response_format: { type: "json_object" }；默认 true，设 false 可兼容禁止该字段的反代缓存。 */
  responseFormatJson?: boolean;
  /** 同幕有界多轮会话配置（按对局 + 幕数 + 系统前缀切分）。 */
  sessionCache?: Sts2LlmSessionCacheConfig;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface Sts2ConfigSection extends WorldSection {
  enabled: boolean;
  apiBase: string;
  autoPlay: boolean;
  strategyMode: 'auto' | 'hybrid' | 'manual';
  pollIntervalMs: number;
  actionDelayMs: number;
  /** 直播消息最小发送间隔（毫秒）。0 表示不节流。 */
  streamNoticeMinIntervalMs: number;
  /** 自主直播按幕合并转发为 QQ 聊天记录卡片；关闭后回退普通图文消息。 */
  useForwardMsg: boolean;
  combatMode: 'native' | 'heuristic';
  notifyEvents: boolean;
  enableMemoryBridge: boolean;
  routePreference: 'safe' | 'balanced' | 'aggressive';
  decisionWaitSeconds: number;
  allowedCharacterNames: string[];
  /** 操作员/主人聊天账号 ID 列表（如 QQ 号）；其建议可直接进入活手册。 */
  ownerParticipantIds?: string[];
  /** 资料与对局账本后端：neighbor 走原 HTTP 桥接，local 使用 Cortico 本地存储与索引。 */
  dataBackend: 'neighbor' | 'local';
  /** 局内决策推理后端：neighbor 走原 /sts2/choose，local 使用 Cortico 本地决策引擎。 */
  decisionBackend: 'neighbor' | 'local';
  /** 关闭决策期流派注入（active_builds 与 build_synergy），仅用于消融实验；牌风 character_playstyle 由 playstyleInjectionMode 独立控制。 */
  disableBuildInjection?: boolean;
  /**
   * 牌风 character_playstyle 注入模式：conditional 按牌组/候选与当前 Boss 双触发；full 全量注入；
   * off 关闭牌风注入。环境变量 STS2_PLAYSTYLE_INJECTION_MODE 优先于此处配置。
   */
  playstyleInjectionMode?: 'conditional' | 'full' | 'off';
  /** 本地 STS2 百科/源码/构筑索引目录；为空时使用 dataDir/knowledge。 */
  knowledgeDir: string;
  /** 本地反编译 C# 源码目录；为空时回退环境变量 STS2_SOURCE_ROOT 或索引内 source_dir。 */
  sourceCodeDir: string;
  simulation: Sts2SimulationConfig;
  seedAssistance?: Sts2SeedAssistanceConfig;
  llm?: Sts2LlmConfig;
}

export const STS2_DEFAULTS: Sts2ConfigSection = {
  enabled: false,
  apiBase: 'http://127.0.0.1:15526/api/v1/singleplayer',
  autoPlay: false,
  strategyMode: 'auto',
  pollIntervalMs: 500,
  actionDelayMs: 600,
  streamNoticeMinIntervalMs: 3500,
  useForwardMsg: true,
  combatMode: 'native',
  notifyEvents: true,
  enableMemoryBridge: true,
  routePreference: 'aggressive',
  decisionWaitSeconds: 90,
  allowedCharacterNames: [],
  ownerParticipantIds: [],
  dataBackend: 'local',
  decisionBackend: 'local',
  disableBuildInjection: false,
  playstyleInjectionMode: 'conditional',
  knowledgeDir: '',
  sourceCodeDir: '',
  seedAssistance: { enabled: false, apiBase: 'http://127.0.0.1:15527', timeoutMs: 30000 },
  simulation: {
    enabled: false,
    apiBase: 'http://127.0.0.1:52324',
    timeoutMs: 15000,
    seeds: 50,
    launcher: { ...STS2_SIM_LAUNCHER_DEFAULTS },
  },
  llm: {
    baseURL: '',
    apiKey: '',
    model: '',
    thinkingMode: 'enabled',
    temperature: 0.2,
    maxTokens: 0,
    responseFormatJson: true,
    sessionCache: { enabled: false, maxTurns: 12 },
    connectTimeoutMs: 10000,
    requestTimeoutMs: 180000,
  },
};
export const STS2_CONFIG_GROUP: ConfigGroup = {
  id: 'worlds-sts2',
  owner: 'world:sts2',
  schema: {
    type: 'object',
    title: '杀戮尖塔2 (Slay the Spire 2)',
    description: '通过 STS2 MCP 自主游玩杀戮尖塔2、战报生成、战况查询与跨会话记忆桥接。',
    properties: {
      'worlds.sts2.seedAssistance.enabled': { type: 'boolean', title: '指定种子败局后的预测辅助',
        description: '仅对明确指定种子且已有同职业、同进阶败局的对局，允许模型按需查询 RT2 预测。' },
      'worlds.sts2.seedAssistance.apiBase': { type: 'string', title: 'RT2 桥接地址' },
      'worlds.sts2.seedAssistance.timeoutMs': { type: 'integer', title: '预测请求超时（毫秒）', minimum: 1000, maximum: 60000 },
      'worlds.sts2.simulation.enabled': { type: 'boolean', title: '启用卡牌奖励推演' },
      'worlds.sts2.simulation.apiBase': { type: 'string', title: '模拟服务地址' },
      'worlds.sts2.simulation.timeoutMs': { type: 'integer', title: '推演请求超时（毫秒）', minimum: 1 },
      'worlds.sts2.simulation.seeds': { type: 'integer', title: '推演洗牌种子数', minimum: 50, maximum: 100 },
      'worlds.sts2.simulation.launcher.enabled': { type: 'boolean', title: '开局时启动本机模拟器' },
      'worlds.sts2.simulation.launcher.executableFile': { type: 'string', title: '模拟器可执行文件' },
      'worlds.sts2.simulation.launcher.gameDataDir': { type: 'string', title: '游戏 DLL 目录' },
      'worlds.sts2.simulation.launcher.startupTimeoutMs': { type: 'integer', title: '模拟器启动超时（毫秒）', minimum: 1 },
      'worlds.sts2.apiBase': {
        type: 'string',
        title: 'MCP 接口地址',
        description: 'Slay the Spire 2 MCP HTTP 服务地址。',
      },
      'worlds.sts2.autoPlay': {
        type: 'boolean',
        title: '自主游玩开关',
        description: '是否在后台开启自主打牌与爬塔循环。',
      },
      'worlds.sts2.strategyMode': {
        type: 'string',
        title: '策略模式',
        enum: ['auto', 'hybrid', 'manual'],
        description: 'auto: 全自动快速爬塔; hybrid: 遇关键抉择求助; manual: 完全手动。',
      },
      'worlds.sts2.streamNoticeMinIntervalMs': {
        type: 'integer',
        title: '直播消息最小发送间隔',
        description: '自主直播与投票直播相邻两条消息之间的最短间隔。间隔内堆积的旧播报会被新播报取代并跳过，避免连发触发 QQ 风控；0 表示不限制。',
        minimum: 0,
        maximum: 60000,
        multipleOf: 500,
        'x-scale': 1000,
        'x-suffix': '秒',
        'x-hot': true,
      },
      'worlds.sts2.useForwardMsg': {
        type: 'boolean',
        title: '自主直播按幕合并转发',
        description: '开启后自主直播的播报按「幕」聚合为 QQ 合并转发卡片（每幕一张，一次决策一个节点），避免逐条刷屏；关闭则回退普通图文消息。投票直播不受影响。',
        'x-hot': true,
      },
      'worlds.sts2.combatMode': {
        type: 'string',
        title: '战斗模式',
        enum: ['native', 'heuristic'],
        description: 'native: 调用游戏 mod 实体求解按钮; heuristic: 备用启发式规则。',
      },
      'worlds.sts2.allowedCharacterNames': {
        type: 'array',
        title: '允许游玩角色的名称',
        description: '限制只有名单中的角色可以操作或触发尖塔自主游玩（留空表示不限制）。',
      },
      'worlds.sts2.ownerParticipantIds': {
        type: 'array',
        title: '操作员/主人账号 ID 列表',
        description: '配置主人 QQ 等账号 ID；其在群聊或私聊中给出的尖塔策略/机制建议可直接写入活手册，无需再走待审核队列。',
      },
      'worlds.sts2.decisionWaitSeconds': {
        type: 'integer',
        title: '直播投票最长时间',
        description: '投票窗口的最长时长（秒），默认90。普通选择30秒、重要选择60秒，可提前归票或延长；思考仍保留120秒上限。',
        minimum: 0,
        maximum: 90,
      },
      'worlds.sts2.routePreference': {
        type: 'string',
        title: '路线偏好',
        enum: ['safe', 'balanced', 'aggressive'],
        description: 'safe: 保守避战; balanced: 平衡; aggressive: 贪精英。',
      },
      'worlds.sts2.llm.connectTimeoutMs': { type: 'integer', title: '专用模型连接超时（毫秒）', minimum: 1, maximum: 60000 },
      'worlds.sts2.llm.requestTimeoutMs': { type: 'integer', title: '专用模型完整请求超时（毫秒）', minimum: 1, maximum: 300000 },
      'worlds.sts2.llm.baseURL': {
        type: 'string',
        title: 'STS2 专用决策模型 API Base URL',
        description: 'Cortico 使用此接口执行游戏推理，不进入 QQ 聊天模型队列。邻舍运行时仍提供完整资料、当局计划和结果校验，须同时运行兼容版本。',
      },
      'worlds.sts2.llm.apiKey': {
        type: 'string',
        title: 'STS2 专用决策模型 API Key',
        description: '专用决策模型的访问密钥。',
      },
      'worlds.sts2.llm.model': {
        type: 'string',
        title: 'STS2 专用决策模型名称',
        description: '专用接口提供的模型名称。',
      },
      'worlds.sts2.llm.thinkingMode': {
        type: 'string', title: 'STS2 决策思考模式', enum: ['enabled', 'disabled', 'reasoning_effort_only', 'off'],
      },
      'worlds.sts2.llm.temperature': {
        type: 'number', title: 'STS2 决策温度', minimum: 0, maximum: 2,
      },
      'worlds.sts2.llm.maxTokens': {
        type: 'integer', title: 'STS2 决策输出上限', minimum: 0,
        description: '0 表示沿用原决策协议的本轮预算；正数覆盖该预算。',
      },
      'worlds.sts2.llm.responseFormatJson': {
        type: 'boolean',
        title: '发送 response_format JSON 约束',
        description: '默认开启。接入禁止 response_format 前缀缓存的反代时可关闭，由提示词与解析自修兜底。',
      },
      'worlds.sts2.llm.sessionCache.enabled': {
        type: 'boolean',
        title: '启用同幕有界多轮会话缓存',
        description: '默认关闭。开启后按对局、幕数与系统前缀续接最近决策对话，供支持续聊缓存的反代复用前缀。',
      },
      'worlds.sts2.llm.sessionCache.maxTurns': {
        type: 'integer',
        title: '同幕会话最大续接轮数',
        minimum: 1,
        maximum: 64,
        description: '达到上限后自动清空重开新会话，避免上下文膨胀与早期误判长期污染（默认 12）。',
      },
      'worlds.sts2.dataBackend': {
        type: 'string',
        title: 'STS2 资料与账本后端',
        enum: ['neighbor', 'local'],
        'x-hot': false,
        description: 'neighbor 走原邻舍 HTTP 接口；local 使用 Cortico 本地知识索引与 SQLite 账本。修改后重启生效。',
      },
      'worlds.sts2.decisionBackend': {
        type: 'string',
        title: 'STS2 局内决策后端',
        enum: ['neighbor', 'local'],
        'x-hot': false,
        description: 'neighbor 走原邻舍 /sts2/choose；local 使用 Cortico 本地决策引擎与按需工具查证。修改后重启生效。',
      },
      'worlds.sts2.knowledgeDir': {
        type: 'string',
        title: '本地 STS2 知识索引目录',
        'x-hot': false,
        description: '存放 sts2_knowledge_index.json、sts2_source_index.json 与 sts2_build_index.json 的目录；为空时读取部署 dataDir/knowledge。重启生效。',
      },
      'worlds.sts2.playstyleInjectionMode': {
        type: 'string',
        title: '牌风注入模式',
        enum: ['conditional', 'full', 'off'],
        'x-hot': true,
        description: 'character_playstyle 进局内决策的模式：conditional 仅当牌组或候选命中过往套路时注入（默认）；full 全量注入；off 关闭牌风注入（环境变量 STS2_PLAYSTYLE_INJECTION_MODE 优先）。',
      },
      'worlds.sts2.sourceCodeDir': {
        type: 'string',
        title: '本地 STS2 反编译源码目录',
        'x-hot': false,
        description: '存放反编译 .cs 文件的根目录；为空时回退环境变量 STS2_SOURCE_ROOT 或索引内 source_dir。重启生效。',
      },
    },
  },
};
