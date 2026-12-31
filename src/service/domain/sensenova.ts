import { chatModels, DEFAULT_PROBE_MODEL, normalizeBase, allModels as staticModels, type SensenovaModel } from '../config/sensenova.ts';
import { runWithConcurrency } from './pool.ts';

// 日日新的可用性判定：发一个极小的真实请求，量它本身的往返耗时。
// 这里不做工具调用、不做信封——上游原生 OpenAI 兼容，客户端拿到的就是直连上游的地址。
const PROBE_TIMEOUT = 20000;

// ── 动态模型清单 ──────────────────────────────────────────────────────────
// 商汤 SenseNova 提供 GET /v1/models（OpenAI 兼容），返回当前账号可用的模型列表。
// 不再硬编码——官方调整模型时墨桥自动同步，不用每次手改代码。
// 硬编码清单降级为元数据补充：API 不提供 caps/note 等富信息字段。

export interface ApiModelInfo {
  id: string;
  input_modalities?: string[];
  output_modalities?: string[];
  context_length?: number;
  businesses?: string[];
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

/** 把 API 返回的模型信息合并到静态元数据上。
 *  - API 返回的模型：用静态清单的富信息（caps/note/kind），没有则按 API 字段推断。
 *  - 静态清单有但 API 没返回的模型：过滤掉（上游已下线）。
 *  - 静态清单没有的 API 模型：按 API 字段推断基础信息，仍纳入清单。 */
export function mergeModels(apiModels: ApiModelInfo[]): SensenovaModel[] {
  const staticById = new Map(staticModels().map(m => [m.upstream, m]));
  const result: SensenovaModel[] = [];
  for (const api of apiModels) {
    const static_ = staticById.get(api.id);
    if (static_) {
      // 已有元数据：直接用（upstream/name/context/caps/note 都齐了）
      result.push({ ...static_, chatProbe: static_.kind === 'chat' });
      continue;
    }
    // API 有但静态清单没有：按 API 字段推断
    const outputIsImage = api.output_modalities?.includes('image') ?? false;
    const inputHasImage = api.input_modalities?.includes('image') ?? false;
    const kind = outputIsImage ? 'image' as const : 'chat' as const;
    result.push({
      id: `SN · ${api.id}`,
      upstream: api.id,
      name: api.id,
      kind,
      context: api.context_length ?? null,
      images: inputHasImage || outputIsImage,
      caps: outputIsImage ? ['图像生成'] : inputHasImage ? ['多模态'] : ['对话'],
      note: api.businesses?.length ? `${api.businesses.join(' / ')}` : '',
      chatProbe: kind === 'chat',
    });
  }
  return result;
}

export interface SensenovaProbeResult {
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
  if (status === 429) return { code: 'rate_limited', error: `额度或频率超限（HTTP 429）${brief ? ' · ' + brief : ''}` };
  if (status === 404) return { code: 'model_missing', error: `模型不存在或未开通（HTTP 404）${brief ? ' · ' + brief : ''}` };
  if (status === 400) return { code: 'bad_request', error: `请求被拒绝（HTTP 400）${brief ? ' · ' + brief : ''}` };
  if (status >= 500) return { code: 'upstream_error', error: `上游故障（HTTP ${status}）${brief ? ' · ' + brief : ''}` };
  return { code: 'http_error', error: `HTTP ${status}${brief ? '：' + brief : ''}` };
}

export async function probeModel(
  key: string,
  upstream: string,
  { baseUrl = undefined as string | undefined, timeoutMs = PROBE_TIMEOUT, signal = null as AbortSignal | null, fetchImpl = globalThis.fetch } = {},
): Promise<SensenovaProbeResult> {
  const base = normalizeBase(baseUrl ?? '');
  const started = performance.now();
  const fail = (code: string, error: string, status: number | null = null): SensenovaProbeResult => ({
    model: upstream, ok: false, latencyMs: Math.round(performance.now() - started),
    status, error, code, chatOnly: false, time: new Date().toISOString(),
  });
  try {
    const response = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      // 只问一个字：这是可用性判定，不是能力评测，越省额度越好。
      body: JSON.stringify({ model: upstream, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
      // 外部 signal（「停止检测」）与单请求超时组合：任一触发都掐断请求。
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
    // 手动停止掐断的请求不算结论（保留该模型上一次的判定），调用方按 code 过滤。
    if (name === 'AbortError') return fail('stopped', '检测被手动停止');
    const message = (error as Error & { cause?: { code?: string } })?.cause?.code || (error as Error)?.message || '请求失败';
    return fail('network', `网络不可达：${message}`);
  }
}

// 鉴权是账号级的一次性判断：先用偏好的探活模型，失败就退到清单里其它对话模型。
// 单个模型挂掉不该让整页显示「Key 无效」。
export async function validateKey(
  key: string,
  { baseUrl, preferred = DEFAULT_PROBE_MODEL, timeoutMs, signal = null }: { baseUrl?: string, preferred?: string, timeoutMs?: number, signal?: AbortSignal | null } = {},
) {
  const order = [preferred, ...chatModels().map(model => model.upstream)].filter((id, index, all) => id && all.indexOf(id) === index);
  const attempts: SensenovaProbeResult[] = [];
  for (const upstream of order) {
    const result = await probeModel(key, upstream, { baseUrl, timeoutMs, signal });
    attempts.push(result);
    if (result.ok) return { ok: true, model: upstream, latencyMs: result.latencyMs, fallback: upstream !== preferred, preferred, attempts };
    // 鉴权类失败换模型也没意义，立刻停：省时间也让错误原因更准。
    if (result.code === 'auth') return { ok: false, model: upstream, error: result.error, code: result.code, attempts };
    if (result.code === 'stopped') return { ok: false, model: upstream, error: result.error, code: result.code, attempts };
  }
  return { ok: false, model: order[0] ?? null, error: attempts.at(-1)?.error || '所有探活模型均失败', code: attempts.at(-1)?.code || 'unknown', attempts };
}

// 逐模型探测：图像生成模型明确标成「不适用」，而不是「不可用」。
export async function probeAll(
  key: string,
  models: SensenovaModel[],
  { baseUrl, only = null as string[] | null, timeoutMs, concurrency = 6, shouldStop = null as (() => boolean) | null, signal = null as AbortSignal | null, onProgress = null as ((done: number, total: number) => void) | null } : { baseUrl?: string, only?: string[] | null, timeoutMs?: number, concurrency?: number, shouldStop?: (() => boolean) | null, signal?: AbortSignal | null, onProgress?: ((done: number, total: number) => void) | null } = {},
) {
  const wanted = only && only.length ? new Set(only) : null;
  const results: Record<string, SensenovaProbeResult> = {};
  // 图像生成模型不走文本端点，直接给「不适用」结论，不占网络并发位。
  const chatTargets: SensenovaModel[] = [];
  for (const model of models) {
    if (wanted && !wanted.has(model.upstream)) continue;
    if (model.chatProbe === false) {
      results[model.upstream] = {
        model: model.upstream, ok: false, latencyMs: null, status: null, code: 'not_applicable', chatOnly: false,
        error: '图像生成模型走 /images/generations，不走 /chat/completions，未纳入文本可用性检测',
        time: new Date().toISOString(),
      };
      continue;
    }
    chatTargets.push(model);
  }
  // 之前是 for-await 串行：9 个模型逐个等超时，一轮要拖上几分钟。
  // 现在与 OpenCode 探测同一套并发池口径（默认 6，调用方可调）。
  // 「停止检测」双通道：shouldStop 跳过未开始的；signal 直接掐断在跑的请求——
  // 被掐断的模型不写结论（保留上一次判定），而不是记成「网络不可达」。
  let done = 0;
  await runWithConcurrency(chatTargets, concurrency, async model => {
    if (shouldStop?.()) return;
    const result = await probeModel(key, model.upstream, { baseUrl, timeoutMs, signal });
    if (result.code !== 'stopped') results[model.upstream] = result;
    done += 1;
    onProgress?.(done, chatTargets.length);
  });
  return results;
}
