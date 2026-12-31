import { chatModels, DEFAULT_PROBE_MODEL, normalizeBase, allModels as staticModels, type AgnesModel } from '../config/agnes.ts';
import { runWithConcurrency } from './pool.ts';

// Agnes AI 的可用性判定：发一个极小的真实请求，量它本身的往返耗时。
// 上游原生 OpenAI 兼容，客户端拿到的就是直连上游的地址（与日日新同构）。
// 免费用户 RPM=20：探测并发由调用方 probeConcurrency() 控制，超时/限流分类见 classify。
const PROBE_TIMEOUT = 20000;

// ── 动态模型清单 ──────────────────────────────────────────────────────────
// Agnes 提供 GET /v1/models（OpenAI 兼容），返回当前可用的模型列表。
// API 只返回 id / supported_endpoint_types，不给 context / modalities；
// 静态清单作元数据补充（kind / caps / note），新模型按 id 前缀推断 kind。

export interface ApiModelInfo {
  id: string;
  supported_endpoint_types?: string[];
}

/** 调 GET /v1/models 拉取当前可用模型。失败返回 null（调用方降级到静态清单）。 */
export async function fetchModels(
  key: string,
  { baseUrl, timeoutMs = 15000, signal = null, fetchImpl = globalThis.fetch }: { baseUrl?: string, timeoutMs?: number, signal?: AbortSignal | null, fetchImpl?: typeof fetch } = {},
): Promise<ApiModelInfo[] | null> {
  const base = normalizeBase(baseUrl ?? '');
  try {
    const res = await fetchImpl(`${base}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json() as { data?: ApiModelInfo[] };
    if (!Array.isArray(body.data)) return null;
    return body.data.filter(m => typeof m.id === 'string' && m.id);
  } catch {
    return null;
  }
}

/** 按 id 前缀 / supported_endpoint_types 推断模型类别（仅用于静态清单之外的新模型）。 */
function inferKind(api: ApiModelInfo): AgnesModel['kind'] {
  if (api.supported_endpoint_types?.includes('systemone')) return 'systemone';
  if (api.id.startsWith('agnes-image-')) return 'image';
  if (api.id.startsWith('agnes-video-')) return 'video';
  if (api.id.startsWith('agnes-sys1-')) return 'systemone';
  return 'chat';
}

// 各协议端点（2026-12-30 本机实测）：
//   image     POST /images/generations  {model,prompt,size} → 200 返回 data[0].url（免费）
//   video     POST /videos              {model,prompt,mode:"text",seconds,size,aspect_ratio}
//             → 参数正确，但当前账号返回 403 Model is blocked（账号权限，非协议问题）
//   systemone POST /systemone           {model,questions,state} → 需 questions 的对象形状，待官方文档确认
const KIND_ENDPOINT: Record<AgnesModel['kind'], string> = {
  chat: '/chat/completions',
  image: '/images/generations',
  video: '/videos',
  systemone: '/systemone',
};
const KIND_NOTE: Record<Exclude<AgnesModel['kind'], 'chat'>, string> = {
  image: '图像生成走 /images/generations（与文本协议不同，需客户端支持该端点）',
  video: '视频生成走 /videos，mode="text"；当前账号若报 Model is blocked 属上游权限',
  systemone: 'System One 走 /systemone（questions 为对象、需 state），参数格式待官方文档确认',
};

/** 把 API 返回的模型信息合并到静态元数据上。
 *  - API 返回的模型：用静态清单的富信息（kind/caps/note），没有则按 id 前缀推断。
 *  - 静态清单有但 API 没返回的模型：过滤掉（上游已下线）。
 *  - 静态清单没有的 API 模型：按推断给出基础信息，仍纳入清单。 */
export function mergeModels(apiModels: ApiModelInfo[]): AgnesModel[] {
  const staticById = new Map(staticModels().map(m => [m.upstream, m]));
  const result: AgnesModel[] = [];
  for (const api of apiModels) {
    const static_ = staticById.get(api.id);
    if (static_) {
      result.push({ ...static_, chatProbe: static_.kind === 'chat' });
      continue;
    }
    const kind = inferKind(api);
    // 未知新模型不能默认标免费——Pro 系按量预扣，误标会导致用户余额不足 403。
    // 保守按收费标记，等人工补静态清单元数据后再调整。
    result.push({
      id: `AG · ${api.id}`,
      upstream: api.id,
      name: api.id,
      kind,
      billing: 'paid',
      context: null,
      images: kind === 'image',
      caps: kind === 'image' ? ['图像生成'] : kind === 'video' ? ['视频生成'] : ['对话'],
      note: kind === 'chat' ? '上游新增模型，计费口径未确认，保守按收费处理' : KIND_NOTE[kind as Exclude<AgnesModel['kind'], 'chat'>] ?? '',
      chatProbe: kind === 'chat',
    });
  }
  return result;
}

export interface AgnesProbeResult {
  model: string;
  ok: boolean;
  latencyMs: number | null;
  status: number | null;
  error: string | null;
  code: string | null;
  chatOnly: boolean;
  time: string;
}

function classify(status: number, text: string): { code: string, error: string } {
  const brief = text.replace(/\s+/g, ' ').slice(0, 240);
  if (status === 401 || status === 403) return { code: 'auth', error: `鉴权失败（HTTP ${status}）：Key 无效或已失效${brief ? ' · ' + brief : ''}` };
  if (status === 429) return { code: 'rate_limited', error: `额度或频率超限（HTTP 429，免费用户每分钟 20 次请求）${brief ? ' · ' + brief : ''}` };
  if (status === 404) return { code: 'model_missing', error: `模型不存在或未开通（HTTP 404）${brief ? ' · ' + brief : ''}` };
  if (status === 400) return { code: 'bad_request', error: `请求被拒绝（HTTP 400）${brief ? ' · ' + brief : ''}` };
  if (status >= 500) return { code: 'upstream_error', error: `上游故障（HTTP ${status}）${brief ? ' · ' + brief : ''}` };
  return { code: 'http_error', error: `HTTP ${status}${brief ? '：' + brief : ''}` };
}

export async function probeModel(
  key: string,
  upstream: string,
  { baseUrl = undefined as string | undefined, timeoutMs = PROBE_TIMEOUT, signal = null as AbortSignal | null, fetchImpl = globalThis.fetch } = {},
): Promise<AgnesProbeResult> {
  const base = normalizeBase(baseUrl ?? '');
  const started = performance.now();
  const fail = (code: string, error: string, status: number | null = null): AgnesProbeResult => ({
    model: upstream, ok: false, latencyMs: Math.round(performance.now() - started),
    status, error, code, chatOnly: false, time: new Date().toISOString(),
  });
  try {
    const response = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      // 只问一个字：这是可用性判定，不是能力评测，越省额度越好。
      body: JSON.stringify({ model: upstream, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const { code, error } = classify(response.status, text);
      return fail(code, error, response.status);
    }
    let payload: { choices?: unknown[] };
    try { payload = JSON.parse(text) as { choices?: unknown[] }; }
    catch { return fail('bad_response', '上游返回的不是 JSON（可能被中间层改写）', response.status); }
    if (!Array.isArray(payload.choices) || !payload.choices.length)
      return fail('empty_choices', '上游返回了空结果（模型未产出任何候选）', response.status);
    return {
      model: upstream, ok: true, latencyMs: Math.round(performance.now() - started),
      status: response.status, error: null, code: null, chatOnly: false, time: new Date().toISOString(),
    };
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === 'TimeoutError') return fail('timeout', `超过 ${Math.round(timeoutMs / 1000)} 秒没有响应`);
    if (name === 'AbortError') return fail('stopped', '检测被手动停止');
    const message = (error as Error & { cause?: { code?: string } })?.cause?.code || (error as Error)?.message || '请求失败';
    return fail('network', `网络不可达：${message}`);
  }
}

// 鉴权是账号级的一次性判断：先用偏好的探活模型，失败就退到清单里其它对话模型。
export async function validateKey(
  key: string,
  { baseUrl, preferred = DEFAULT_PROBE_MODEL, timeoutMs, signal = null }: { baseUrl?: string, preferred?: string, timeoutMs?: number, signal?: AbortSignal | null } = {},
) {
  const order = [preferred, ...chatModels().map(model => model.upstream)].filter((id, index, all) => id && all.indexOf(id) === index);
  const attempts: AgnesProbeResult[] = [];
  for (const upstream of order) {
    const result = await probeModel(key, upstream, { baseUrl, timeoutMs, signal });
    attempts.push(result);
    if (result.ok) return { ok: true, model: upstream, latencyMs: result.latencyMs, fallback: upstream !== preferred, preferred, attempts };
    if (result.code === 'auth') return { ok: false, model: upstream, error: result.error, code: result.code, attempts };
    if (result.code === 'stopped') return { ok: false, model: upstream, error: result.error, code: result.code, attempts };
  }
  return { ok: false, model: order[0] ?? null, error: attempts.at(-1)?.error || '所有探活模型均失败', code: attempts.at(-1)?.code || 'unknown', attempts };
}

/** 按模型类别走各自真实端点发极小请求，量它本身在本账号下是否可用。
 *  - chat:      POST /chat/completions      {model,messages,max_tokens:1}
 *  - image:     POST /images/generations    {model,prompt,size:1024x1024}
 *  - video:     POST /videos                {model,prompt,mode:text,seconds:4,size:720P}
 *  - systemone: POST /systemone             {model,questions:{q1:{question:"1+1=?"}},state:{}}
 *  非文本模型即使 200 也不能写进 chat-only 客户端——探测只回答「这个模型本身能不能用」。 */
export async function probeByKind(
  key: string,
  model: AgnesModel,
  { baseUrl = undefined as string | undefined, timeoutMs = PROBE_TIMEOUT, signal = null as AbortSignal | null, fetchImpl = globalThis.fetch } = {},
): Promise<AgnesProbeResult> {
  if (model.kind === 'chat') return probeModel(key, model.upstream, { baseUrl, timeoutMs, signal, fetchImpl });
  const base = normalizeBase(baseUrl ?? '');
  const started = performance.now();
  const fail = (code: string, error: string, status: number | null = null): AgnesProbeResult => ({
    model: model.upstream, ok: false, latencyMs: Math.round(performance.now() - started),
    status, error, code, chatOnly: false, time: new Date().toISOString(),
  });
  const body = model.kind === 'image'
    ? { model: model.upstream, prompt: 'a red dot', size: '1024x1024' }
    : model.kind === 'video'
      ? { model: model.upstream, prompt: 'a red dot', mode: 'text', seconds: '4', size: '720P', aspect_ratio: '16:9' }
      : { model: model.upstream, questions: { q1: { question: '1+1=?' } }, state: {} };
  try {
    const response = await fetchImpl(`${base}${KIND_ENDPOINT[model.kind]}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const { code, error } = classify(response.status, text);
      return fail(code, error, response.status);
    }
    let payload: any;
    try { payload = JSON.parse(text); }
    catch { return fail('bad_response', '上游返回的不是 JSON（可能被中间层改写）', response.status); }
    const ok = model.kind === 'image'
      ? Array.isArray(payload?.data) && payload.data.length > 0 && !!(payload.data[0]?.url || payload.data[0]?.b64_json)
      : model.kind === 'video'
        ? !!(payload?.task_id || payload?.video_id || payload?.data?.task_id)
        : payload?.state !== undefined || payload?.answers !== undefined || payload?.result !== undefined;
    return {
      model: model.upstream, ok, latencyMs: Math.round(performance.now() - started),
      status: response.status, error: ok ? null : '上游未返回有效结果（协议可能已变更）',
      code: ok ? null : 'bad_response', chatOnly: false, time: new Date().toISOString(),
    };
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === 'TimeoutError') return fail('timeout', `超过 ${Math.round(timeoutMs / 1000)} 秒没有响应`);
    if (name === 'AbortError') return fail('stopped', '检测被手动停止');
    const message = (error as Error & { cause?: { code?: string } })?.cause?.code || (error as Error)?.message || '请求失败';
    return fail('network', `网络不可达：${message}`);
  }
}

// 逐模型探测：全部模型按各自协议真实发极小请求，不再一刀切标「不适用」。
export async function probeAll(
  key: string,
  models: AgnesModel[],
  { baseUrl, only = null as string[] | null, timeoutMs, concurrency = 6, shouldStop = null as (() => boolean) | null, signal = null as AbortSignal | null, onProgress = null as ((done: number, total: number) => void) | null, fetchImpl = globalThis.fetch } : { baseUrl?: string, only?: string[] | null, timeoutMs?: number, concurrency?: number, shouldStop?: (() => boolean) | null, signal?: AbortSignal | null, onProgress?: ((done: number, total: number) => void) | null, fetchImpl?: typeof fetch } = {},
) {
  const wanted = only && only.length ? new Set(only) : null;
  const results: Record<string, AgnesProbeResult> = {};
  const targets = models.filter(model => !wanted || wanted.has(model.upstream));
  let done = 0;
  await runWithConcurrency(targets, concurrency, async model => {
    if (shouldStop?.()) return;
    const result = await probeByKind(key, model, { baseUrl, timeoutMs, signal, fetchImpl });
    if (result.code !== 'stopped') results[model.upstream] = result;
    done += 1;
    onProgress?.(done, targets.length);
  });
  return results;
}
