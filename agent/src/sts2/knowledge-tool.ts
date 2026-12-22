import type { ToolDef } from '../compat/types.ts';
import type { Sts2LocalKnowledge, Sts2KnowledgeQueryArgs } from './local-knowledge.ts';
import type { Sts2SourceCodeActionArgs } from './local-source-code.ts';

export function buildKnowledgeEvidenceReceipt(
  rawQuery: unknown,
  result: { query?: unknown; status?: unknown; results?: unknown; text?: unknown } | null | undefined,
): { text: string; failed?: true } {
  if (!result || result.query !== String(rawQuery).trim()
    || !['matched', 'candidate', 'not_found'].includes(String(result.status))
    || !Array.isArray(result.results) || typeof result.text !== 'string' || !result.text.trim()
    || (result.status === 'not_found') !== (result.results.length === 0)) {
    return { text: '源码查询回执与当前请求或协议不符，尚未取得可核实证据。', failed: true };
  }
  return {
    text: JSON.stringify({
      ...result,
      ...(result.status === 'not_found'
        ? { hint: '未命中该词条或类名，请改用 sts2_source_code 的 grep 搜代码关键词核实；若仍无源码证据则如实说明未查到。' }
        : {}),
      evidence_scope: {
        query: result.query,
        entry_ids: (result.results as Array<{ id?: unknown }>).map(row => row?.id).filter(Boolean),
        boundary: '证据只覆盖列出的对象及正文明确支持的属性。matched 仅表示命中对象，不表示所问的地点、数值或关系已得到回答；检查正文与coverage中的缺口。同版本且当前上下文仍保留的证据可复用，重复读取没有新增信息不能提高结论确定性。不能凭相似名称或旧印象转用另一对象的效果。',
      },
    }),
  };
}

export const STS2_KNOWLEDGE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'sts2_knowledge', tags: ['read'],
  description: '查询杀戮尖塔2游戏事实、源码机制、mod FAQ或构筑资料，无需启动游戏。被问到具体事件选项、卡牌/遗物数值或触发机制时，先查本工具（机制细节传 depth="implementation"）核实后再回复，勿凭记忆猜测。带截图问 mod 排障时传 has_image。讨论或评价第三方 mod 卡牌/遗物时，先查原版同类卡牌或遗物的数值与机制做具体对比（费用、数值、触发条件、配合构筑），避免泛泛而谈。命中不等于所问属性已核实，候选和未命中不能证明不存在。',
  parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
    query: { type: 'string', minLength: 1, maxLength: 2000, description: '名称、机制词、类名.方法名或内部ID。' },
    provider: { type: 'string', enum: ['sts2', 'faq', 'build'], description: 'sts2(默认)源码机制；faq mod帮助；build 构筑先验。' },
    kind: { type: 'string', enum: ['cards', 'relics', 'enchantments', 'potions', 'powers', 'events', 'monsters', 'characters',
      'orbs', 'afflictions', 'interactions', 'badges', 'achievements', 'card_keywords', 'static_hover_tips', 'acts'],
      description: '仅明确类别时限定；进阶/修饰符/商店价格/营地规则归于 static_hover_tips，不确定时请省略。' },
    depth: { type: 'string', enum: ['summary', 'implementation', 'flow'], description: 'summary基础事实，implementation实现，flow调用链。' },
    limit: { type: 'integer', minimum: 1, maximum: 5 },
    has_image: { type: 'boolean', description: '群友发来截图时传 true。' },
  } },
};

export function createSts2KnowledgeTool(options: {
  runtimeUrl?: string;
  characterId?: number;
  localKnowledge?: Sts2LocalKnowledge;
}): ToolDef {
  return { ...STS2_KNOWLEDGE_DECL, handler: async (args, context) => {
    if ((!options.localKnowledge && !options.runtimeUrl) || !Number.isSafeInteger(options.characterId) || (options.characterId ?? 0) <= 0
      || context.scope && context.scope.characterId !== String(options.characterId)) {
      return { text: '本次没有可用的角色源码查询连接。', failed: true };
    }
    // has_image 是本端参数；旧运行时接口只接受白名单字段，转发前剔除。
    const { has_image, ...rest } = args;
    if (options.localKnowledge) {
      try {
        const result = options.localKnowledge.queryKnowledge(
          { ...rest, ...(has_image === true ? { hasImage: true } : {}) } as unknown as Sts2KnowledgeQueryArgs,
          { conversationId: context.scope?.conversationId },
        );
        return buildKnowledgeEvidenceReceipt(args.query, result);
      } catch (error) {
        context.signal?.throwIfAborted();
        return { text: `本地源码知识查询失败，尚未取得可核实证据：${error instanceof Error ? error.message : String(error)}`, failed: true };
      }
    }
    const endpoint = new URL(options.runtimeUrl!);
    endpoint.pathname = endpoint.pathname.replace(/\/turn\/?$/u, '/sts2/knowledge');
    endpoint.search = ''; endpoint.hash = '';
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...rest, character_id: options.characterId, conversation_id: context.scope?.conversationId || 'sts2:solo' }),
        signal: context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
      const text = await response.text();
      if (!response.ok) return { text: `源码查询失败（HTTP ${response.status}）：${text}`, failed: true };
      let result: { query?: unknown; status?: unknown; results?: unknown; text?: unknown };
      try { result = JSON.parse(text); }
      catch { return { text: '源码查询返回了无效回执，尚未取得可核实证据。', failed: true }; }
      return buildKnowledgeEvidenceReceipt(args.query, result);
    } catch (error) {
      context.signal?.throwIfAborted();
      return { text: `源码查询连接失败，尚未取得证据：${error instanceof Error ? error.message : String(error)}`, failed: true };
    }
  } };
}

export const STS2_SOURCE_CODE_DECL: Omit<ToolDef, 'handler'> = {
  name: 'sts2_source_code', tags: ['read'],
  description: '只读检索杀戮尖塔2本地反编译 C# 源码（查单卡/遗物基础数值仍优先 sts2_knowledge）。遇中文概念先用 locate 映射文件；查类结构先用 outline 再 read_method，禁对未知大文件从第1行盲读 read；比较两个钩子先后顺序时，禁止只按 grep 行号大小判断，必须用 read_method 读取外层调度方法核对实际调用顺序；严禁混入 STS1 记忆。常用命名空间：Core.Runs / Entities.Merchant / Rooms / Factories / Rewards / Entities.Rngs / Odds / Hooks / Models.*。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['locate', 'list', 'grep', 'outline', 'read_method', 'read'], description: 'locate直达文件行号，list列目录，grep搜关键字，outline提类结构，read_method读方法体，read读头部或续读。' },
      query: { type: 'string', minLength: 1, maxLength: 200, description: '中英文查询词（locate 必填）。' },
      dir: { type: 'string', description: '相对子目录（仅 list/grep）。' },
      name_filter: { type: 'string', description: '按名称过滤（仅 list）。' },
      pattern: { type: 'string', minLength: 2, maxLength: 200, description: '代码关键词或正则（grep 必填）。' },
      is_regex: { type: 'boolean', description: '是否为正则（grep 可选）。' },
      case_sensitive: { type: 'boolean', description: '区分大小写（grep 可选）。' },
      max_results: { type: 'integer', minimum: 1, maximum: 40, description: '最多返回条数（grep 默认25）。' },
      path: { type: 'string', description: '.cs 文件路径（outline/read_method/read 必填）。' },
      method_name: { type: 'string', minLength: 1, maxLength: 120, description: '方法或构造函数名（read_method 必填）。' },
      occurrence: { type: 'integer', minimum: 1, description: '重载序号，默认1。' },
      start_line: { type: 'integer', minimum: 1, description: '起始行号（read 可选）。' },
      end_line: { type: 'integer', minimum: 1, description: '结束行号（read 可选，最多120行）。' },
    },
  },
};

export function createSts2SourceCodeTool(options: {
  runtimeUrl?: string;
  characterId?: number;
  localKnowledge?: Sts2LocalKnowledge;
}): ToolDef {
  return { ...STS2_SOURCE_CODE_DECL, handler: async (args, context) => {
    if ((!options.localKnowledge && !options.runtimeUrl) || !Number.isSafeInteger(options.characterId) || (options.characterId ?? 0) <= 0
      || context.scope && context.scope.characterId !== String(options.characterId)) {
      return { text: '本次没有可用的角色源码直查连接。', failed: true };
    }
    if (options.localKnowledge) {
      try {
        const result = await options.localKnowledge.querySourceCode(
          args as unknown as Sts2SourceCodeActionArgs,
          { conversationId: context.scope?.conversationId },
        );
        return { text: result.text };
      } catch (error) {
        context.signal?.throwIfAborted();
        return { text: `本地源码直查失败：${error instanceof Error ? error.message : String(error)}`, failed: true };
      }
    }
    const endpoint = new URL(options.runtimeUrl!);
    endpoint.pathname = endpoint.pathname.replace(/\/turn\/?$/u, '/sts2/source-code');
    endpoint.search = ''; endpoint.hash = '';
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...args, character_id: options.characterId, conversation_id: context.scope?.conversationId || 'sts2:solo' }),
        signal: context.signal ? AbortSignal.any([context.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      if (!response.ok) return { text: `源码直查失败（HTTP ${response.status}）：${text}`, failed: true };
      let result: { status?: unknown; text?: unknown; error?: unknown };
      try { result = JSON.parse(text); }
      catch { return { text: '源码直查返回了无效回执，尚未取得可核实代码证据。', failed: true }; }
      if (typeof result?.text === 'string' && result.text.trim()) {
        return { text: result.text };
      }
      return { text };
    } catch (error) {
      context.signal?.throwIfAborted();
      return { text: `源码直查连接失败，尚未取得代码证据：${error instanceof Error ? error.message : String(error)}`, failed: true };
    }
  } };
}
