import type {NeighborExecutionAnswer,NeighborExecutionRequest} from '../compat/neighbor-execution.ts';
import type {Sts2LlmConfig} from './config.ts';
import {STS2_DEFAULTS} from './config.ts';
import {Agent} from 'undici';

export class Sts2ModelRequestError extends Error {
  readonly stage='model';
  constructor(readonly code:string, readonly detail:string, readonly status?:number, cause?:unknown) {
    super(`STS2 model request failed: ${code}`,{cause});
  }
}

/** 使用完整资料请求执行专用推理，凭证仅发送到操作者配置的模型端点。 */
export async function executeSts2Model(request:NeighborExecutionRequest,config:Sts2LlmConfig,
  fetchImpl:typeof fetch,signal:AbortSignal,
  options?:{defaultReasoningEffort?:'low'|'medium'|'high'}):Promise<NeighborExecutionAnswer>{
  if(request.scope.operation!=='/sts2/choose' || request.scope.character_id!==2 || request.options.external_action)
    throw new Error('Invalid STS2 inference scope');
  const baseURL=config.baseURL?.trim();
  if(!baseURL)throw new Error('STS2 model endpoint unavailable');
  const endpoint=new URL(baseURL.replace(/\/+$/u,'')+'/chat/completions');
  if(!['http:','https:'].includes(endpoint.protocol))throw new Error('Invalid STS2 model endpoint');
  const apiKey=config.apiKey?.trim() || process.env.STS2_LLM_API_KEY?.trim() || '';
  const payload:Record<string,unknown>={model:config.model?.trim() || process.env.STS2_LLM_MODEL?.trim() || 'gpt-4o',
    messages:request.messages,temperature:config.temperature ?? request.options.temperature ?? 0.2,
    max_tokens:config.maxTokens ? config.maxTokens : request.options.max_tokens ?? 8192};
  const thinking=config.thinkingMode==='disabled' ? {type:'disabled'}
    : config.thinkingMode==='enabled' ? {...request.options.thinking,type:'enabled'} : request.options.thinking;
  if(thinking!==undefined)payload.thinking=thinking;
  // 若上游已显式指定 thinking.effort 或 reasoning_effort，优先透传；否则按调用方分级或回退 medium
  const explicitEffort=(thinking && typeof thinking==='object' && 'effort' in thinking && typeof thinking.effort==='string' && thinking.effort.trim())
    ? thinking.effort.trim()
    : ('reasoning_effort' in request.options && typeof request.options.reasoning_effort==='string' && request.options.reasoning_effort.trim()
      ? request.options.reasoning_effort.trim() : '');
  if(thinking?.type==='enabled')payload.reasoning_effort=explicitEffort || options?.defaultReasoningEffort || 'medium';
  if(request.options.response_format)payload.response_format=request.options.response_format;
  const startedAt=Date.now();
  const deadline=AbortSignal.timeout(config.requestTimeoutMs ?? STS2_DEFAULTS.llm!.requestTimeoutMs!);
  const requestSignal=AbortSignal.any([signal,deadline]);
  const dispatcher=new Agent({connect:{timeout:config.connectTimeoutMs ?? STS2_DEFAULTS.llm!.connectTimeoutMs!}});
  const redact=(value:string)=>{
    let text=value;
    if(apiKey)text=text.replaceAll(apiKey,'[redacted]');
    return text.replace(/https?:\/\/[^\s"'<>]+/giu,'[url]')
      .replace(/(?:Bearer\s+)[^\s,"}]+/giu,'Bearer [redacted]')
      .replace(/((?:api[_-]?key|authorization|token|secret)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/giu,'$1[redacted]')
      .replace(/[\r\n\t]+/gu,' ').slice(0,1800);
  };
  let response:Response|undefined;
  /**
   * 归因用：`local_timeout` 是本端 requestTimeoutMs 到期，`caller_abort` 是页面改变等外部取消。
   * 两者都没有而响应是 499 时，499 来自上游或反向代理，不是本端取消。
   */
  const abortReason=():string=>{
    const parts:string[]=[];
    if(deadline.aborted)parts.push('local_timeout');
    if(signal.aborted){
      const reason=signal.reason as {name?:unknown;message?:unknown}|undefined;
      parts.push(`caller_abort:${String(reason?.name ?? reason ?? 'unknown')}`);
    }
    return parts.join(',');
  };
  const failure=(code:string,cause?:unknown,extra='')=>{
    const chain:unknown[]=[];let current=cause;
    for(let i=0;current && i<4;i++){
      const err=current as {name?:unknown;code?:unknown;message?:unknown;cause?:unknown};
      chain.push({name:err.name,code:err.code,message:err.message});current=err.cause;
    }
    const requestId=response?.headers.get('x-request-id');
    const aborted=abortReason();
    return new Sts2ModelRequestError(code,redact(`request_id=${request.id} elapsed_ms=${Date.now()-startedAt}`
      + (response?` status=${response.status}`:'')+(requestId?` upstream_request_id=${requestId}`:'')
      + (aborted?` abort_reason=${aborted}`:' abort_reason=none')
      +(chain.length?` causes=${JSON.stringify(chain)}`:'')+(extra?` ${extra}`:'')),response?.status,cause);
  };
  try {
    try { response=await fetchImpl(endpoint.href,{method:'POST',headers:{'content-type':'application/json',
      ...(apiKey ? {authorization:`Bearer ${apiKey}`} : {})},body:JSON.stringify(payload),signal:requestSignal,dispatcher} as RequestInit); }
    catch(error) {
      if(signal.aborted && signal.reason?.name!=='TimeoutError')signal.throwIfAborted();
      if(deadline.aborted || signal.aborted)throw failure('model_request_timeout',error);
      const cause=(error as {cause?:{code?:string}})?.cause;
      throw failure(cause?.code==='UND_ERR_CONNECT_TIMEOUT'?'model_connect_timeout':'model_network_unavailable',error);
    }
    let text:string;
    try {text=await response.text();}
    catch(error){
      if(signal.aborted && signal.reason?.name!=='TimeoutError')signal.throwIfAborted();
      throw failure(deadline.aborted || signal.aborted?'model_request_timeout':'model_response_interrupted',error);
    }
    if(!response.ok)throw failure('model_http_error',undefined,`response=${text.slice(0,800)}`);
    if(!text.trim())throw failure('model_empty_response');
    let body:{model?:string;usage?:Record<string,unknown>;choices?:Array<{
    message?:{content?:unknown};finish_reason?:string|null}>};
    try {body=JSON.parse(text);}
    catch(error){throw failure('model_invalid_json',error,`response=${text.slice(0,800)}`);}
    const choice=body?.choices?.[0];
    if(typeof choice?.message?.content!=='string' || !choice.message.content.trim())
      throw failure('model_empty_text',undefined,`finish_reason=${choice?.finish_reason ?? 'missing'} response=${text.slice(0,800)}`);
    return {text:choice.message.content,model:typeof body.model==='string' ? body.model : String(payload.model),
      usage:body.usage ?? null,finish_reason:choice.finish_reason ?? null};
  } finally {await dispatcher.destroy();}
}
