import fs from 'node:fs/promises';
import path from 'node:path';

// Agnes AI 接入的静态事实。
//
// 上游提供 GET /v1/models（OpenAI 兼容），动态拉取当前可用模型。
// 这里的静态清单降级为元数据补充：API 只返回 id / supported_endpoint_types，
// 不提供 caps/note/context 等富信息字段；静态清单为已知模型补充这些信息。
// 约定：context 为 null 表示官方未公开数值，界面显示「—」，绝不编造。
//
// 免费政策（2026-12-29 调研，详见 docs/Agnes接入调研.md）：
// 官方宣布无限期免费开放核心全模态模型 API；免费用户每分钟最大 20 次请求（RPM 限流）。
// 两个站点账号共用：国内站 api.agnes-ai.cn（默认），国际站 apihub.agnes-ai.com（改接口地址切换）。
export const API_BASE = 'https://api.agnes-ai.cn/v1';
export const DEFAULT_PROBE_MODEL = 'agnes-3.0-flash';
export const KEYS_URL = 'https://platform.agnes-ai.cn/';
export const DOCS_URL = 'https://agnes-ai.com/doc/overview';
// 外链白名单：页面里「打开管理页 / 官方文档」只允许这些域名，由主进程开系统浏览器。
export const EXTERNAL_HOSTS = ['platform.agnes-ai.cn', 'agnes-ai.com', 'www.agnes-ai.com'];
export const CONTEXT_UNKNOWN = '官方未公开该模型的上下文窗口数值';

const CAP = {
  multimodal: '多模态', agent: '智能体', vision: '视觉',
  reasoning: '推理', imageGen: '图像生成', videoGen: '视频生成', text: '对话',
} as const;

export interface AgnesModel {
  /** 客户端可见 id（写入 WorkBuddy / DSH 时展示的名字）。 */
  id: string;
  /** 真正发给上游的 model 名。 */
  upstream: string;
  name: string;
  /** chat=对话（参与文本探测）；image/video/systemone 各有独立端点，不参与文本探测。 */
  kind: 'chat' | 'image' | 'video' | 'systemone';
  /** 计费口径：free = 官方免费开放的 Flash 系；paid = Pro 系等按量计费（需账户余额）。
   *  2026-12-30 实证：agnes-2.5-pro 免费账号余额 ￥0.0959 时触发 403 insufficient_user_quota。 */
  billing: 'free' | 'paid';
  context: number | null;
  images: boolean;
  caps: string[];
  note: string;
  /** 只有 chat 模型走 /chat/completions 参与文本可用性检测。 */
  chatProbe: boolean;
}

// 数据来源：GET /v1/models 动态拉取 + 采集方逐模型实测（2026-12-29，7 个对话模型全部可用）。
// images 取保守值：对话模型的多模态能力未实测，一律 false，避免客户端拼图文数组后命中 400。
// billing 来源：官方 2026-06 起无限期免费开放核心 Flash 系，Pro 系（2.5 Pro / 3.0 Pro）收费。
// 此清单作为元数据补充：API 动态拉取为主，静态清单补充 caps/note/kind/billing 等富信息。
const MODELS: Array<Omit<AgnesModel, 'chatProbe'>> = [
  { id: 'AG · agnes-3.0-flash', upstream: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', kind: 'chat', billing: 'free', context: null, images: false, caps: [CAP.text, CAP.agent],
    note: '官方主推免费文本模型，写代码 / 整理资料 / 分析文件等复杂任务可用。' },
  { id: 'AG · agnes-3.0-pro', upstream: 'agnes-3.0-pro', name: 'Agnes 3.0 Pro', kind: 'chat', billing: 'paid', context: null, images: false, caps: [CAP.text, CAP.reasoning],
    note: '3.0 Pro（收费，按量预扣），返回 reasoning_content（带推理过程）。' },
  { id: 'AG · agnes-2.5-flash', upstream: 'agnes-2.5-flash', name: 'Agnes 2.5 Flash', kind: 'chat', billing: 'free', context: null, images: false, caps: [CAP.text],
    note: '2.5 Flash 轻量对话，官方免费开放。' },
  { id: 'AG · agnes-2.5-pro', upstream: 'agnes-2.5-pro', name: 'Agnes 2.5 Pro', kind: 'chat', billing: 'paid', context: null, images: false, caps: [CAP.text, CAP.reasoning],
    note: '2.5 Pro（收费，按量预扣），返回推理过程。' },
  { id: 'AG · agnes-2.5-pro-alpha', upstream: 'agnes-2.5-pro-alpha', name: 'Agnes 2.5 Pro Alpha', kind: 'chat', billing: 'paid', context: null, images: false, caps: [CAP.text, CAP.reasoning],
    note: '2.5 Pro Alpha（收费，按量预扣），返回推理过程。' },
  { id: 'AG · agnes-2.5-pro-beta', upstream: 'agnes-2.5-pro-beta', name: 'Agnes 2.5 Pro Beta', kind: 'chat', billing: 'paid', context: null, images: false, caps: [CAP.text, CAP.reasoning],
    note: '2.5 Pro Beta（收费，按量预扣），返回推理过程。' },
  { id: 'AG · agnes-2.5-pro-theta', upstream: 'agnes-2.5-pro-theta', name: 'Agnes 2.5 Pro Theta', kind: 'chat', billing: 'paid', context: null, images: false, caps: [CAP.text, CAP.reasoning],
    note: '2.5 Pro Theta（收费，按量预扣），返回推理过程。' },
  { id: 'AG · agnes-image-2.5-flash', upstream: 'agnes-image-2.5-flash', name: 'Agnes Image 2.5 Flash', kind: 'image', billing: 'free', context: null, images: true, caps: [CAP.imageGen],
    note: '官方主推免费图像模型，支持 4K；走 /images/generations，不参与文本可用性检测。' },
  { id: 'AG · agnes-image-2.1-flash', upstream: 'agnes-image-2.1-flash', name: 'Agnes Image 2.1 Flash', kind: 'image', billing: 'free', context: null, images: true, caps: [CAP.imageGen],
    note: '免费图像生成；走 /images/generations，不参与文本可用性检测。' },
  { id: 'AG · agnes-video-2.5', upstream: 'agnes-video-2.5', name: 'Agnes Video 2.5', kind: 'video', billing: 'free', context: null, images: false, caps: [CAP.videoGen],
    note: '视频生成（720P/1080P）；走 /videos（mode="text"），当前账号可能返回 403 Model is blocked（上游权限）。' },
  { id: 'AG · agnes-video-2.5-flash', upstream: 'agnes-video-2.5-flash', name: 'Agnes Video 2.5 Flash', kind: 'video', billing: 'free', context: null, images: false, caps: [CAP.videoGen],
    note: '视频生成加速版；走 /videos（mode="text"），当前账号可能返回 403 Model is blocked（上游权限）。' },
  { id: 'AG · agnes-video-3.0-preview', upstream: 'agnes-video-3.0-preview', name: 'Agnes Video 3.0 Preview', kind: 'video', billing: 'free', context: null, images: false, caps: [CAP.videoGen],
    note: '视频生成预览版；走 /videos（mode="text"），当前账号可能返回 403 Model is blocked（上游权限）。' },
  { id: 'AG · agnes-sys1-1.0', upstream: 'agnes-sys1-1.0', name: 'Agnes System One 1.0', kind: 'systemone', billing: 'free', context: null, images: false, caps: [CAP.text],
    note: 'System One 独立端点 /systemone（questions 需为对象 + state），参数格式待官方文档确认。' },
];

export function allModels(): AgnesModel[] {
  // 返回副本：调用方改动不该影响这份静态清单。
  return MODELS.map(model => ({ ...model, chatProbe: model.kind === 'chat', caps: [...model.caps] }));
}
export function chatModels(): AgnesModel[] {
  return allModels().filter(model => model.chatProbe !== false);
}
export function modelByUpstream(upstream: string) {
  return MODELS.find(model => model.upstream === upstream) ?? null;
}

/** 纯函数：只放行白名单域名的 https 链接。 */
export function allowedExternal(raw: unknown): string | null {
  let url: URL;
  try { url = new URL(String(raw ?? '')); } catch { return null; }
  if (url.protocol !== 'https:' || !EXTERNAL_HOSTS.includes(url.hostname)) return null;
  return url.toString();
}

// ── 密钥存储 ────────────────────────────────────────────────────────────
// 只存在墨桥自己的数据目录里，0600；永不下发渲染层，页面只拿到掩码。
export function keyFile(dataDir: string) {
  return path.join(dataDir, 'agnes.key');
}
export function settingsFile(dataDir: string) {
  return path.join(dataDir, 'agnes.json');
}
export async function readKey(dataDir: string): Promise<string | null> {
  const value = await fs.readFile(keyFile(dataDir), 'utf8').catch(() => null);
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
export async function saveKey(dataDir: string, value: unknown): Promise<string | null> {
  const key = String(value ?? '').trim();
  if (!key) throw new Error('API Key 不能为空');
  // 明显不像 key 的输入当场拒绝，比等一次 401 再猜要清楚得多。
  if (key.length < 16 || /\s/.test(key)) throw new Error('API Key 格式不对：不应包含空白，且长度至少 16 位');
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(keyFile(dataDir), key + '\n', { mode: 0o600 });
  return maskKey(key);
}
export async function clearKey(dataDir: string) {
  const existed = await fs.stat(keyFile(dataDir)).then(() => true, () => false);
  await fs.unlink(keyFile(dataDir)).catch(() => {});
  return existed;
}
export function maskKey(key: string | null): string | null {
  if (!key) return null;
  if (key.length <= 10) return key.slice(0, 2) + '***';
  return key.slice(0, 6) + '***' + key.slice(-4);
}

/** 接口地址：默认国内站，允许改成国际站或自己的反向代理 / 兼容端点。 */
export async function readApiBase(dataDir: string): Promise<{ apiBase: string, custom: boolean }> {
  const text = await fs.readFile(settingsFile(dataDir), 'utf8').catch(() => null);
  if (!text) return { apiBase: API_BASE, custom: false };
  try {
    const saved = JSON.parse(text) as { apiBase?: string };
    if (typeof saved.apiBase === 'string' && saved.apiBase.trim())
      return { apiBase: normalizeBase(saved.apiBase), custom: true };
  } catch { /* 坏文件按默认处理，不让它挡住整页 */ }
  return { apiBase: API_BASE, custom: false };
}
export async function saveApiBase(dataDir: string, value: unknown) {
  const raw = String(value ?? '').trim();
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (!raw) {
    await fs.unlink(settingsFile(dataDir)).catch(() => {});
    return { apiBase: API_BASE, custom: false };
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('接口地址不是合法 URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('接口地址必须是 http(s)');
  const apiBase = normalizeBase(raw);
  await fs.writeFile(settingsFile(dataDir), JSON.stringify({ apiBase }) + '\n', { mode: 0o600 });
  return { apiBase, custom: true };
}
export function normalizeBase(value: string) {
  const trimmed = String(value || API_BASE).trim().replace(/\/+$/, '');
  return trimmed.replace(/\/chat\/completions$/i, '');
}

/** 勾选记录：只存 upstream id。
 *  存取只校验类型、不按静态清单过滤——动态清单可能包含静态清单之外的新模型，
 *  在这里过滤会把新模型的勾选丢掉；有效性由服务层按当前（动态）清单过滤。 */
export function selectionFile(dataDir: string) {
  return path.join(dataDir, 'agnes-selection.json');
}
export async function readSelection(dataDir: string): Promise<string[] | null> {
  const text = await fs.readFile(selectionFile(dataDir), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch { return null; }
}
export async function saveSelection(dataDir: string, ids: unknown) {
  const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(selectionFile(dataDir), JSON.stringify(list) + '\n', { mode: 0o600 });
  return list;
}
