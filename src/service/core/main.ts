import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { OWNER as KERNEL_OWNER, newToken } from '@mofamily/kernel';
import { startFamilyRegistry, ensureFamilyToken } from './family.ts';
import { probeRound } from './probe-round.ts';
import { resolveModelsFile, validateModelsFile } from '../config/workbuddy-config.ts';
import { searchConfig, windowsSearchRoots } from '../config/config-finder.ts';
import { dataDirectory } from './platform.ts';
import { findRuntime, startBackend } from './runtime.ts';
import { createServer } from './server.ts';
import { createLedgerHook } from './ledger-hook.ts';
import { listenService } from './service-instance.ts';
import { systemProxyEnvironment } from '../config/system-proxy.ts';
import { prepare, BridgeError } from '../domain/protocol.ts';
import { probeBody, probeModel, probeFailure, formatUnsupported } from '../domain/probe.ts';
import { modelResult, withRequestMeta, usableModelIds } from '../domain/model-status.ts';
import { atomicWrite, syncModels, isOwnedEntry } from '../sync/sync.ts';
import { syncDshProvider, listDshProfiles, locateDshHome, ownedProviderIds } from '../config/dsh-config.ts';
import { syncMofangProvider, describeMofang, resolveMofangConfig } from '../config/mofang-config.ts';
import { syncQoderProviders, describeQoder, resolveQoderConfig, providerKeyOf } from '../config/qoder-config.ts';
import { syncTraeModels, describeTrae, resolveTraeState } from '../config/trae-config.ts';
import {
  pickPathPatch, validateTargetPath, locateWorkbuddyFile, PATH_TARGET, TARGET_LABEL,
  type TargetKey, type PathKey,
} from '../config/target-paths.ts';
import { SOURCE_OWNERS } from '../sync/sync.ts';
import {
  allModels as snModels, chatModels as snChatModels, readKey as snReadKey, saveKey as snSaveKey, clearKey as snClearKey,
  maskKey as snMaskKey, readApiBase as snReadApiBase, saveApiBase as snSaveApiBase,
  readSelection as snReadSelection, saveSelection as snSaveSelection,
  API_BASE as SN_API_BASE, DEFAULT_PROBE_MODEL as SN_PROBE_MODEL,
  KEYS_URL as SN_KEYS_URL, DOCS_URL as SN_DOCS_URL, CONTEXT_UNKNOWN as SN_CONTEXT_UNKNOWN,
  type SensenovaModel,
} from '../config/sensenova.ts';
import { validateKey as snValidate, probeAll as snProbeAll, fetchModels as snFetchModelsApi, mergeModels as snMergeModels } from '../domain/sensenova.ts';
import {
  allModels as agModels, chatModels as agChatModels, readKey as agReadKey, saveKey as agSaveKey, clearKey as agClearKey,
  maskKey as agMaskKey, readApiBase as agReadApiBase, saveApiBase as agSaveApiBase,
  readSelection as agReadSelection, saveSelection as agSaveSelection,
  API_BASE as AG_API_BASE, DEFAULT_PROBE_MODEL as AG_PROBE_MODEL,
  KEYS_URL as AG_KEYS_URL, DOCS_URL as AG_DOCS_URL, CONTEXT_UNKNOWN as AG_CONTEXT_UNKNOWN,
  type AgnesModel,
} from '../config/agnes.ts';
import { validateKey as agValidate, probeAll as agProbeAll, fetchModels as agFetchModelsApi, mergeModels as agMergeModels } from '../domain/agnes.ts';
import { createProbeCache } from '../domain/probe-cache.ts';
import { normalizeSettings, pickKnownKeys } from '../domain/settings.ts';
import { runWithConcurrency } from '../domain/pool.ts';
import {
  detectAtomcode, runInstall, runLogin, openLoginTerminal, readAuth, accountInfo,
  readGateway, saveGateway, installCommands, atomcodeHome,
  readSelection as acReadSelection, saveSelection as acSaveSelection,
  DEFAULT_PLAN_API as AC_PLAN_API, OFFICIAL_DOC as AC_DOC, OFFICIAL_SITE as AC_SITE,
} from '../config/atomcode.ts';
import { loadCatalog as acLoadCatalog, readOfflineModels as acReadOffline, clearCatalogCache as acClearCache, probePlanModels, wrappedUpstreamError, checkAuth as acCheckAuth } from '../domain/atomcode.ts';
import { startAtomcodeBridge } from './atomcode-bridge.ts';
import { startAtomcodeDaemon, daemonModels, daemonChat, buildDaemonCompletionMessage, parseDaemonReply, type DaemonRuntime } from './atomcode-daemon.ts';
import { validateAction } from '../domain/handoff.ts';

// 服务端进程：Electron 以 fork 方式拉起它，也可以直接 `npm start` 独立运行。
// 它只监听 127.0.0.1，口令是一次一发的本地密钥，所有状态都写在数据目录里。
const dataDir = process.env.MOBRIDGE_DATA_DIR || dataDirectory();
await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
// 设置必须在监听之前读：端口本身就是一个用户可改的项（见 domain/settings.ts）。
// 优先级：环境变量（主进程按设置算好后传下来）> settings.json > 默认值。
const settingsFile = path.join(dataDir, 'settings.json');
let settings: any = {};
try { settings = JSON.parse(await fs.readFile(settingsFile, 'utf8')); } catch {}
// 可配置项：从 settings.json 里读出来单独归一化一份。settings 留着当"整份配置"，
// 它是磁盘上真实的内容（还带着 target / excludedModels 这些）；serviceSettings 只装
// 用户能在设置面板里改的那几个旋钮，读写都走 normalizer，不会被脏数据带偏。
let serviceSettings: any = normalizeSettings(settings);
// 墨镜账本上报器（T1.4）：isEnabled 走活回调——面板改 ledgerEnabled 即时生效，不用重启。
const ledgerHook = createLedgerHook({ isEnabled: () => serviceSettings.ledgerEnabled !== false });
const port = Number(process.env.MOBRIDGE_PORT || serviceSettings.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`Invalid MOBRIDGE_PORT: ${port}`);
// AtomCode 转发口：两条链路协议不同，必须各占一个端口。
const atomcodePort = Number(process.env.MOBRIDGE_ATOMCODE_PORT || serviceSettings.atomcodePort);
const lockFile = path.join(dataDir, 'service.pid');
let server = await listenService(port);
await fs.writeFile(lockFile, String(process.pid), { mode: 0o600 });
const tokenFile = path.join(dataDir, 'api-key');
let key;
try { key = (await fs.readFile(tokenFile, 'utf8')).trim(); }
catch (e: any) { if (e.code !== 'ENOENT') throw e; key = newToken(); await fs.writeFile(tokenFile, key, { flag: 'wx', mode: 0o600 }); }
// familyCall 统一从 <manifest.dataDir>/token 读 Bearer；保留 api-key 兼容既有客户端。
await ensureFamilyToken(dataDir, key);
let familyRegistry: Awaited<ReturnType<typeof startFamilyRegistry>> | undefined;
const endpoint = `http://127.0.0.1:${port}/v1`;
let models = [], runtime, binary, stopping = false, refreshing;
// 启动期解析的系统代理环境：OpenCode 运行时的按需下载（ensureRuntime）要复用，
// 不能只在 boot 局部——否则运行时缺失时第一次下载拿不到代理配置。
let startupProxyEnv: Record<string, string> | undefined;
let previous: any = {};
try { previous = JSON.parse(await fs.readFile(path.join(dataDir, 'status.json'), 'utf8')); } catch {}
// 写入目标：WorkBuddy 的 models.json、DSH 各 profile 的 cordis.patch.yml，
// 或墨坊 config.json 里的一条 provider。同一时间只认一个目标，
// 切换时把旧目标里自己的条目摘干净。
// 路径覆写从同一份 settings.json 读，三个目标各自传给自己的解析函数。
// 用函数而不是常量：设置面板改完路径后 settings 会被整体替换，这里要跟着变。
const mofangOptions = () => ({ savedFile: settings.mofangConfigFile as string | undefined });
const dshOptions = () => ({ saved: settings.dshHome as string | undefined });
let dshHome = locateDshHome(dshOptions());
let dshProfiles = await listDshProfiles(dshHome);
const dshAttachment = () => ({ home: dshHome, profiles: dshProfiles.map(profile => profile.name) });
// 墨坊：真正存在的配置文件可能在新目录，也可能在兼容保留的旧目录，
// 所以每次写入前都重新定位一次，而不是把路径钉死在启动那一刻。
let mofangInfo = await describeMofang(mofangOptions());
const mofangAttachment = () => ({
  home: mofangInfo.home, file: mofangInfo.file, configFile: mofangInfo.configFile,
  providers: mofangInfo.providers, active: mofangInfo.active, exists: mofangInfo.exists,
});
// Qoder（BYOK 自定义模型在 settings.json 的 providers 键下，Key 是明文）：
// 每次写入前重新定位一次，设置面板改过路径后立刻生效。
const qoderOptions = () => ({ savedFile: settings.qoderConfigFile as string | undefined });
let qoderInfo = await describeQoder(qoderOptions());
const qoderAttachment = () => ({
  home: qoderInfo.home, file: qoderInfo.file, exists: qoderInfo.exists,
  providers: qoderInfo.providers, userProviders: qoderInfo.userProviders,
});
// Trae（模型清单在 state.vscdb 的 SQLite KV 里）：running 标记给页面用——
// Trae 开着时写入会被它内存里的清单覆盖，服务层会直接拒绝并说清原因。
const traeOptions = () => ({ savedFile: settings.traeStateFile as string | undefined });
let traeInfo = await describeTrae(traeOptions());
const traeAttachment = () => ({
  home: traeInfo.home, file: traeInfo.file, exists: traeInfo.exists, running: traeInfo.running,
});
// 日日新：上游提供 GET /v1/models 动态目录接口，模型清单不再硬编码。
// 动态拉取成功后 snDynamicModels 替代静态清单；拉取失败降级到静态清单。
let snKey = await snReadKey(dataDir);
let snBase = await snReadApiBase(dataDir);
let snSelection = await snReadSelection(dataDir) ?? snChatModels().map(model => model.upstream);
let snValidation: Awaited<ReturnType<typeof snValidate>> & { time?: string } | null = null;
// 动态模型清单：null = 尚未拉取或拉取失败（降级静态清单）；有值 = 动态清单
let snDynamicModels: SensenovaModel[] | null = null;
// 拉取动态清单并更新 snDynamicModels + snSelection（过滤掉已下线的模型）
async function snRefreshDynamicModels(signal?: AbortSignal | null): Promise<void> {
  if (!snKey) return;
  const api = await snFetchModelsApi(snKey, { baseUrl: snBase.apiBase, signal });
  if (api && api.length) {
    snDynamicModels = snMergeModels(api);
    // 过滤勾选：去掉上游已下线的模型，保留仍存在的
    const validIds = new Set(snDynamicModels.map(m => m.upstream));
    snSelection = snSelection.filter(id => validIds.has(id));
  } else {
    snDynamicModels = null; // 降级静态清单
  }
}
// 统一取模型清单：动态优先，静态兜底
const snModelsList = () => snDynamicModels ?? snModels();
// 统一取对话模型清单（排除图像生成）
const snChatModelsList = () => snModelsList().filter(m => m.chatProbe !== false);
// 上一轮的鉴权结论留在 status.json 里：Key 没变（掩码一致）就沿用，
// 别让每次重启把「已通过」打成「未验证」。Key 变过就当没验过，等页面自动补验。
if (previous.sensenova?.validated === true && previous.sensenova?.keyMask === snMaskKey(snKey))
  snValidation = previous.sensenova.validation ?? null;
let snProbeResults = {};
let snLastWrite: { time: string, target: string, count: number, changed: boolean } | null = null;
// 探测进度（probe-all 弹窗用）：存模块级变量，snSnapshot() 带上它
let snProbeProgress: { done: number, total: number, concurrency: number } | null = null;
const snSnapshot = () => ({
  keyPresent: !!snKey, keyMask: snMaskKey(snKey),
  validated: snValidation?.ok === true, validation: snValidation,
  models: snModelsList(), probeResults: snProbeResults, selection: snSelection,
  // 清单来源：live = 上游 /v1/models 动态拉取；static = 拉取失败降级静态元数据清单
  catalogSource: snDynamicModels ? 'live' : 'static',
  probeProgress: snProbeProgress,
  apiBase: snBase.apiBase, apiBaseCustom: snBase.custom, apiBaseDefault: SN_API_BASE,
  probeModel: SN_PROBE_MODEL, contextUnknown: SN_CONTEXT_UNKNOWN,
  keysUrl: SN_KEYS_URL, docsUrl: SN_DOCS_URL, write: snLastWrite,
});
// Agnes AI：与日日新同构（OpenAI 兼容 + 上游 /v1/models + 客户端直连），第四条接入线。
// 免费用户 RPM=20；视频与 SystemOne 端点独立，仅展示不接入文本探测/写入。
let agKey = await agReadKey(dataDir);
let agBase = await agReadApiBase(dataDir);
let agSelection = await agReadSelection(dataDir) ?? agChatModels().map(model => model.upstream);
let agValidation: Awaited<ReturnType<typeof agValidate>> & { time?: string } | null = null;
if (previous.agnes?.validated === true && previous.agnes?.keyMask === agMaskKey(agKey))
  agValidation = previous.agnes.validation ?? null;
let agDynamicModels: AgnesModel[] | null = null;
async function agRefreshDynamicModels(signal?: AbortSignal | null): Promise<void> {
  if (!agKey) return;
  const api = await agFetchModelsApi(agKey, { baseUrl: agBase.apiBase, signal });
  if (api && api.length) {
    agDynamicModels = agMergeModels(api);
    const validIds = new Set(agDynamicModels.map(m => m.upstream));
    agSelection = agSelection.filter(id => validIds.has(id));
  } else {
    agDynamicModels = null;
  }
}
const agModelsList = () => agDynamicModels ?? agModels();
const agChatModelsList = () => agModelsList().filter(m => m.chatProbe !== false);
let agProbeResults = {};
let agLastWrite: { time: string, target: string, count: number, changed: boolean } | null = null;
let agProbeProgress: { done: number, total: number, concurrency: number } | null = null;
const agSnapshot = () => ({
  keyPresent: !!agKey, keyMask: agMaskKey(agKey),
  validated: agValidation?.ok === true, validation: agValidation,
  models: agModelsList(), probeResults: agProbeResults, selection: agSelection,
  catalogSource: agDynamicModels ? 'live' : 'static',
  probeProgress: agProbeProgress,
  apiBase: agBase.apiBase, apiBaseCustom: agBase.custom, apiBaseDefault: AG_API_BASE,
  probeModel: AG_PROBE_MODEL, contextUnknown: AG_CONTEXT_UNKNOWN,
  keysUrl: AG_KEYS_URL, docsUrl: AG_DOCS_URL, write: agLastWrite,
});
// AtomCode：本机要装客户端、要登录、上游还要注入专属头，所以这一路必须走独立转发口。
// 状态里只暴露「装没装 / 登没登 / 目录从哪来 / 转发口在哪」，token 本身不出主进程。
let acFound = await detectAtomcode();
let acAuth = await readAuth();
let acCatalog = await acLoadCatalog(acAuth.values.access_token as string || null, { home: atomcodeHome() });
let acSelection = await acReadSelection(dataDir);
let acGateway = await readGateway(dataDir);
let acBridge: Awaited<ReturnType<typeof startAtomcodeBridge>> | null = null;
// 托管 daemon（模块级：shutdown 要能停它）；模型清单随 daemon 生命周期缓存。
let acDaemon: DaemonRuntime | null = null;
let acDaemonModels: Awaited<ReturnType<typeof daemonModels>> | null = null;
let acGate = { command: installCommands().command, official: AC_DOC };
const acToken = () => (typeof acAuth.values.access_token === 'string' ? acAuth.values.access_token as string : null);
const acModels = () => acCatalog.models;
if (acSelection === null) acSelection = acModels().map(model => model.upstream);
// 模型可用性探测（目录说可用 ≠ 网关真路由）：30 分钟缓存，强刷（登录/手动刷新）重测。
const AC_PROBE_TTL_MS = 30 * 60 * 1000;
let acModelProbe: Record<string, { ok: boolean, reason: 'ok' | 'rejected' | 'inconclusive', detail: string | null }> = {};
let acProbedAt = 0;
// 探测进度（probe-all 弹窗用）：存模块级变量，acSnapshot() 带上它，
// 避免 acRefreshCatalog 等内部 update({ atomcode: acSnapshot() }) 把它覆盖成 null
let acProbeProgress: { done: number, total: number, concurrency: number } | null = null;
const acSnapshot = () => ({
  installed: acFound.installed, version: acFound.version, binary: acFound.path,
  loggedIn: !!acToken(),
  account: accountInfo(acAuth.values, acAuth.mtimeMs),
  models: acModels().map(model => ({ id: model.id, upstream: model.upstream, name: model.name, context: model.context, images: model.images, levels: model.levels })),
  selection: acSelection,
  probe: acModelProbe,
  probeProgress: acProbeProgress,
  catalogSource: acCatalog.source, plan: acCatalog.plan,
  fetchedAt: acCatalog.fetchedAt, catalogError: acCatalog.error, planAPI: AC_PLAN_API,
  gateway: acGateway.gateway, gatewayCustom: acGateway.custom,
  bridgeRunning: !!acBridge, endpoint: acBridge?.endpoint ?? null,
  // 探测走了哪条路：daemon 挂了会降级网关探测。页面上据此提示"重新登录"，
  // 不自动重登——atomcode login 必须弹终端走浏览器 OAuth，静默重试只会再弹一个黑窗。
  probeVia: acLastProbeVia,
  approvalMode: serviceSettings.atomcodeApprovalMode,
  install: acGate, loginCommand: 'atomcode login', docsUrl: AC_DOC, siteUrl: AC_SITE,
});
const target = ['workbuddy', 'dsh', 'mofang', 'qoder', 'trae'].includes(settings.target) ? settings.target : 'workbuddy';
// 状态里会带上一轮留下的检测结果：重启后面板不至于一片空白，但也不当成新结论。
// ── 写入目标体检 ─────────────────────────────────────────────────────────
// 三个目标各回答两个问题：① 这个客户端的配置在不在（能不能写）② 里面现在有没有我们的条目（能不能移除）。
// 必须现读：用户随时可能在别的工具里改配置，缓存一份结论只会让按钮骗人。
const OWNERS = Object.values(SOURCE_OWNERS);
// 三条接入线共写同一份配置，所以「这里有 N 条」这句话必须说清是谁的。
// WorkBuddy 靠条目的 owner 字段分家，DSH / 墨坊 靠 provider id 前缀：mobridge、
// mobridge-atomcode、mobridge-sensenova——前缀匹配要给长的优先，否则 atomcode 会被记到 opencode 头上。
const PROVIDER_PREFIX: Record<keyof typeof SOURCE_OWNERS, string> = {
  opencode: KERNEL_OWNER.mobridge,
  atomcode: `${KERNEL_OWNER.mobridge}-atomcode`,
  sensenova: `${KERNEL_OWNER.mobridge}-sensenova`,
  agnes: `${KERNEL_OWNER.mobridge}-agnes`,
};
function emptySourceCounts() {
  const counts: Record<string, any> = {};
  for (const key of Object.keys(SOURCE_OWNERS)) counts[key] = { count: 0, ids: [] };
  return counts;
}
function countByProvider(ids: string[]) {
  const counts = emptySourceCounts();
  for (const id of ids) {
    const hit = (Object.entries(PROVIDER_PREFIX) as Array<[string, string]>)
      .sort((a, b) => b[1].length - a[1].length)
      .find(([, prefix]) => id === prefix || id.startsWith(prefix + '-'));
    if (hit) { counts[hit[0]].count += 1; counts[hit[0]].ids.push(id); }
  }
  return counts;
}
async function inspectTargets() {
  const report: any = {};
  // WorkBuddy：models.json 里的条目按 owner 标记认领。
  // ids 一起带出来：面板要能说清"到底写了哪几个模型"，而不是只给个数字。
  if (modelsFile) {
    try {
      const document = JSON.parse((await fs.readFile(modelsFile, 'utf8')).replace(/^\uFEFF/, ''));
      const list = Array.isArray(document) ? document : (document?.models || []);
      const owned = list.filter(entry => OWNERS.some(owner => isOwnedEntry(entry, owner)));
      const sources = emptySourceCounts();
      for (const entry of owned) {
        const hit = (Object.entries(SOURCE_OWNERS) as Array<[string, string]>)
          .find(([, owner]) => isOwnedEntry(entry, owner));
        if (!hit) continue;
        const id = String(entry.id || entry.name || '');
        sources[hit[0]].count += 1;
        if (id) sources[hit[0]].ids.push(id);
      }
      report.workbuddy = { available: true, file: modelsFile, owned: owned.length, sources, ids: owned.map(entry => String(entry.id || entry.name || '')).filter(Boolean) };
    } catch (error: any) {
      report.workbuddy = { available: false, file: modelsFile, owned: 0, sources: emptySourceCounts(), ids: [], note: error.message };
    }
  } else report.workbuddy = { available: false, file: null, owned: 0, sources: emptySourceCounts(), ids: [], note: '尚未定位 models.json' };
  // DSH：每个 profile 的 patch 里数 provider 键。
  dshProfiles = await listDshProfiles(dshHome);
  const dshIds = [];
  for (const profile of dshProfiles) {
    const text = await fs.readFile(profile.patchFile, 'utf8').catch(() => null);
    dshIds.push(...ownedProviderIds(text));
  }
  report.dsh = { available: dshProfiles.length > 0, profiles: dshProfiles.map(profile => profile.name), owned: dshIds.length, sources: countByProvider(dshIds), ids: dshIds, note: dshProfiles.length ? null : '未检测到 DSH profile' };
  // 墨坊：providers 数组里数带我们前缀的 id。
  mofangInfo = await describeMofang(mofangOptions());
  const mofangIds = (mofangInfo.providers || []).filter(id => {
    const value = String(id);
    return value === KERNEL_OWNER.mobridge || value.startsWith(`${KERNEL_OWNER.mobridge}-`);
  }).map(String);
  report.mofang = {
    available: mofangInfo.exists, file: mofangInfo.file,
    owned: mofangIds.length,
    sources: countByProvider(mofangIds),
    ids: mofangIds,
    note: mofangInfo.exists ? null : '未检测到墨坊配置',
  };
  // Qoder：settings.json 的 providers 里按 owner 标记认领（每路来源一条 provider）。
  qoderInfo = await describeQoder(qoderOptions());
  report.qoder = qoderReport(qoderInfo);
  // Trae：state.vscdb 的模型清单按 owner 标记认领；Trae 在运行时体检照常（只读）。
  traeInfo = await describeTrae(traeOptions());
  report.trae = traeReport(traeInfo);
  return report;
}
// Qoder 体检的呈现：sources 直接来自 describeQoder（按 provider 内的 owner 分家）。
function qoderReport(info) {
  const sources = emptySourceCounts();
  for (const [source, slice] of Object.entries(info.sources || {}) as Array<[string, any]>) {
    if (!sources[source]) continue;
    sources[source].count = slice.count;
    sources[source].ids = slice.ids;
  }
  return {
    available: info.exists === true, file: info.file,
    owned: info.ownedModels ?? 0,
    sources,
    ids: Object.values(info.sources || {} as Record<string, any>).flatMap((slice: any) => slice.ids),
    note: info.exists ? (info.error ?? null) : '未检测到 Qoder 设置（~/.qoder-cn/settings.json）',
  };
}
// Trae 体检的呈现：sources 直接来自 describeTrae（按 display_name 去重）。
function traeReport(info) {
  const sources = emptySourceCounts();
  for (const [source, slice] of Object.entries(info.sources || {}) as Array<[string, any]>) {
    if (!sources[source]) continue;
    sources[source].count = slice.count;
    sources[source].ids = slice.ids;
  }
  return {
    available: info.exists === true, file: info.file,
    owned: info.owned ?? 0,
    sources,
    ids: Object.values(info.sources || {} as Record<string, any>).flatMap((slice: any) => slice.ids),
    note: info.exists ? (info.error ?? null) : '未检测到 Trae 数据库（%APPDATA%/Trae CN）',
  };
}
async function refreshTargets() {
  try {
    const targets = await inspectTargets();
    update({ targets, targetPaths: await describeTargetPaths() });
  } catch (error: any) { log.write(`${new Date().toISOString()} 目标体检失败：${error.message}\n`); }
}

let state = { useSystemProxy: settings.useSystemProxy === true || (process.platform === 'win32' && settings.useSystemProxy !== false), phase: 'starting', message: '正在启动', endpoint, pid: process.pid, version: process.env.MOBRIDGE_VERSION || '0.2.1', opencodeVersion: null, models: [], excludedModels: settings.excludedModels || [], modelResults: previous.modelResults || {}, sync: null, availableModels: [], probe: { running: false }, target, targets: {}, settings: serviceSettings, cacheEntries: 0, dsh: dshAttachment(), mofang: mofangAttachment(), qoder: qoderAttachment(), trae: traeAttachment(), sensenova: snSnapshot(), agnes: agSnapshot(), atomcode: acSnapshot() };
// 状态写入串行化：一个慢的异步更新不能盖掉后发生的状态。
let statusWrites = Promise.resolve();
function update(patch) {
  state = { ...state, ...patch, updatedAt: new Date().toISOString() };
  const text = JSON.stringify(state, null, 2);
  statusWrites = statusWrites.then(() => atomicWrite(path.join(dataDir, 'status.json'), text)).catch(e => console.error('Status write failed:', e.message));
}
const logFile = path.join(dataDir, 'opencode.log');
try { if ((await fs.stat(logFile)).size > 5 * 1024 * 1024) await fs.rename(logFile, logFile + '.previous'); } catch {}
const log = createWriteStream(logFile, { flags: 'a', mode: 0o600 });
// 判定缓存：新鲜的判定直接用，不重新探测（见 probe-cache.js 的过期策略）。
// 目录变化后由 prune 清理，显式点"检测全部"时整体忽略。
// 更新日志全文:设置面板「更新日志」分区直接展示(打包时随 extraResources 落 resources)。
const changelog = (process.env.MOBRIDGE_CHANGELOG ? await fs.readFile(process.env.MOBRIDGE_CHANGELOG, 'utf8').catch(() => '') : '') || '更新日志文件缺失。';
const probeCache = createProbeCache({
  file: path.join(dataDir, 'probe-cache.json'),
  // 环境变量优先级高于用户设置：自动化/排障时用一个临时值覆盖，不必去改面板。
  okTtlMinutes: Number(process.env.MOBRIDGE_PROBE_TTL_MINUTES || serviceSettings.probeCacheMinutes) || undefined,
  rejectTtlMinutes: serviceSettings.rejectTtlMinutes,
  transientTtlMinutes: serviceSettings.transientTtlMinutes,
  log: message => log.write(`${new Date().toISOString()} ${message}\n`),
});
// 检测并发：串行等 11 个模型时，光两次超时就够等两分钟。并发跑让慢模型互相重叠，
// 一轮基本只取决于最慢的那一批。每次开队列时现读设置：用户把并发调小之后，
// 下一轮就该按新的来。
const probeConcurrency = () => Math.max(1, Math.min(10, Number(process.env.MOBRIDGE_PROBE_CONCURRENCY || serviceSettings.probeConcurrency) || 6));
// 只有"被检测通过"且"最近一次结果 ok"的模型才对外发布。
const validated = new Set();
const usableModels = () => models
  .filter(m => validated.has(m.id) && state.modelResults[m.id]?.ok === true)
  .map(m => ({ ...m, chatOnly: state.modelResults[m.id]?.chatOnly === true }));
const publishedModels = usableModels;
// 翻译兜底要挑另一个能干活的免费模型：顺序是偏好，列表为空时退到任意可用模型。
// 检测路径永远不翻译——探测必须量到模型本身，而不是翻译的功劳。
const TRANSLATOR_ORDER = ['opencode/big-pickle', 'opencode/nemotron-3.5-lightning-free', 'opencode/space-bunny-free', 'opencode/mimo-v2.6-flash-free'];
const attachTranslator = runtime => {
  runtime.backend.translator = failed => {
    const usable = usableModels().map(model => model.id).filter(id => id !== failed);
    return TRANSLATOR_ORDER.find(id => usable.includes(id)) ?? usable[0] ?? null;
  };
  return runtime;
};
let syncWrites = Promise.resolve();
let modelsFile = process.platform === 'win32'
  ? await resolveModelsFile({ saved: settings.workBuddyModelsFile })
  : process.env.MOBRIDGE_MODELS_FILE || path.join(os.homedir(), '.workbuddy/models.json');
update({ modelsFile });

// 写入位置现状：设置里指定的值、实际解析到的路径、是否真的存在。
// 设置面板与目标卡都用它，避免「以为写进 A、其实写到 B」。
async function describeTargetPaths() {
  const isFile = async (file?: string | null) => !!(file && (await fs.stat(file).catch(() => null))?.isFile());
  const mofang = await resolveMofangConfig(mofangOptions());
  return {
    workbuddy: {
      configured: settings.workBuddyModelsFile || null,
      resolved: modelsFile || null,
      exists: await isFile(modelsFile),
      note: modelsFile ? null : '尚未定位 models.json；点「自动查找」或「更改…」',
    },
    dsh: {
      configured: settings.dshHome || null,
      resolved: dshHome,
      exists: dshProfiles.length > 0,
      note: dshProfiles.length ? null : '该目录下没有可用的 DSH profile',
    },
    mofang: {
      configured: settings.mofangConfigFile || null,
      resolved: mofang.file,
      exists: mofang.exists,
      note: mofang.exists ? null : '未找到 config.json；请先启动一次墨坊，或手动指定',
    },
    qoder: {
      configured: settings.qoderConfigFile || null,
      resolved: qoderInfo.file,
      exists: qoderInfo.exists === true,
      note: qoderInfo.exists ? null : '未找到 settings.json；请先启动一次 Qoder，或手动指定',
    },
    trae: {
      configured: settings.traeStateFile || null,
      resolved: traeInfo.file,
      exists: traeInfo.exists === true,
      note: traeInfo.exists ? null : '未找到 state.vscdb；请先启动一次 Trae CN，或手动指定',
    },
  };
}
update({ targetPaths: await describeTargetPaths() });

// 换路径或切目标前先留存原始字节；任一步失败都能把本次操作触及的文件恢复原样。
async function snapshotFiles(files: string[]) {
  return Promise.all([...new Set(files)].map(async file => ({ file, bytes: await fs.readFile(file).catch(() => null) })));
}
async function restoreFiles(snapshots: Array<{ file: string, bytes: Buffer | null }>) {
  const failures: string[] = [];
  for (const { file, bytes } of snapshots.reverse()) {
    try {
      if (bytes === null) await fs.unlink(file).catch((error: { code?: string }) => { if (error.code !== 'ENOENT') throw error; });
      else await atomicWrite(file, bytes);
    } catch (error: any) { failures.push(`${file}：${error.message}`); }
  }
  if (failures.length) throw new Error(`配置回滚失败：${failures.join('；')}`);
}
async function snapshotTarget(target: TargetKey, nextSettings = settings) {
  let files: string[] = [];
  if (target === 'workbuddy') {
    const saved = nextSettings.workBuddyModelsFile as string | undefined;
    const file = saved
      ? (process.platform === 'win32' ? await validateModelsFile(path.resolve(saved)) : path.resolve(saved))
      : (process.platform === 'win32' ? await resolveModelsFile({})
        : (process.env.MOBRIDGE_MODELS_FILE || path.join(os.homedir(), '.workbuddy/models.json')));
    files = file ? [file] : [];
  } else if (target === 'dsh') {
    files = (await listDshProfiles(locateDshHome({ saved: nextSettings.dshHome as string | undefined }))).map(profile => profile.patchFile);
  } else if (target === 'mofang') files = [(await resolveMofangConfig({ savedFile: nextSettings.mofangConfigFile as string | undefined })).file];
  else if (target === 'qoder') files = [(await resolveQoderConfig({ savedFile: nextSettings.qoderConfigFile as string | undefined })).file];
  else {
    const { file } = await resolveTraeState({ savedFile: nextSettings.traeStateFile as string | undefined });
    files = [file, `${file}-wal`, `${file}-shm`];
  }
  return snapshotFiles(files);
}
function sameConfigFile(left: string, right: string) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
// 写入各来源到目标。skip 里的来源完全不碰——门禁拦下（写空集）时既不该写新目标，
// 也不该清旧目标，否则两边都没了。
async function writeAllSources(target: TargetKey, empty = false, skip: string[] = []) {
  const skipSet = new Set(skip);
  const published = skipSet.has('opencode') ? null : (empty ? [] : publishedModels().filter(model => !(settings.excludedModels || []).includes(model.id)));
  const atomcode = skipSet.has('atomcode') ? null : (empty ? [] : acWritableModels());
  const sensenova = skipSet.has('sensenova') ? null : (empty ? [] : snWritableModels());
  const agnes = skipSet.has('agnes') ? null : (empty ? [] : agWritableModels());
  if (!empty && target === 'trae' && [published, atomcode, sensenova, agnes].some(list => list && list.length))
    throw new Error('Trae 仅支持引导式接入，无法自动迁移模型；请关闭「切换目标时迁移配置」后切换，或先清空勾选');
  const done = { changed: false, count: 0, skipped: true };
  return {
    opencode: published === null ? done : await writePublished(target, published),
    atomcode: atomcode === null ? done : await writeAtomcode(target, atomcode),
    sensenova: sensenova === null ? done : await writeSensenova(target, sensenova),
    agnes: agnes === null ? done : await writeAgnes(target, agnes),
  };
}
function queueConfigWrite<T>(work: () => Promise<T>): Promise<T> {
  const result = syncWrites.then(work);
  syncWrites = result.then(() => {}, () => {});
  return result;
}

// 换路径前，旧位置里墨桥写过的条目必须摘掉（三路来源都摘），
// 否则用户会在旧配置里留下一堆指向本机转发口的死条目。失败必须上抛，由迁移事务回滚。
async function cleanupOldPaths(targets: TargetKey[]) {
  for (const target of targets) await writeAllSources(target, true);
}

// 用「即将落盘」的设置更新运行时路径，落盘失败时由调用方回滚这份快照。
async function applyTargetPaths(nextSettings) {
  const saved = nextSettings.workBuddyModelsFile as string | undefined;
  modelsFile = saved
    ? (process.platform === 'win32' ? await validateModelsFile(path.resolve(saved)) : path.resolve(saved))
    : (process.platform === 'win32' ? await resolveModelsFile({})
      : (process.env.MOBRIDGE_MODELS_FILE || path.join(os.homedir(), '.workbuddy/models.json')));
  dshHome = locateDshHome({ saved: nextSettings.dshHome as string | undefined });
  dshProfiles = await listDshProfiles(dshHome);
  mofangInfo = await describeMofang({ savedFile: nextSettings.mofangConfigFile as string | undefined });
  qoderInfo = await describeQoder({ savedFile: nextSettings.qoderConfigFile as string | undefined });
  traeInfo = await describeTrae({ savedFile: nextSettings.traeStateFile as string | undefined });
  update({ modelsFile, dsh: dshAttachment(), mofang: mofangAttachment(), qoder: qoderAttachment(), trae: traeAttachment() });
}

// 五个目标的写入形态不同：WorkBuddy 吃一份 models.json 清单，DSH 吃 profile patch
// 里的 llm-pi-ai provider，墨坊吃 config.json 的 providers 数组，
// Qoder 吃 settings.json 的 providers 对象，Trae 吃 state.vscdb 的模型清单键。
// 对外都返回 {changed, count, target}。
async function writePublished(target, published) {
  // 写入的条目经转发口被客户端调用——OpenCode 服务没起来时写进去也调不通,
  // 入口先拦:boot 已后台启动服务,正常不会走到这里;运行时未安装时引导自动下载。
  if (published.length && !runtime) throw new Error('OpenCode 运行时未就绪：进入「OpenCode 接入」页点「检测全部」会自动下载并启动，完成后即可写入');
  if (target === 'dsh')
    return syncDshProvider(dshProfiles, published, endpoint, key, { allowEmpty: true });
  if (target === 'mofang') {
    // 每次写入前重新定位：用户可能刚把旧的 ~/.ai-coding-tool 换成 ~/.mofang。
    mofangInfo = await describeMofang(mofangOptions());
    const { file } = await resolveMofangConfig(mofangOptions());
    return syncMofangProvider(published, endpoint, key, { file, allowEmpty: true });
  }
  if (target === 'qoder') {
    qoderInfo = await describeQoder(qoderOptions());
    const { file } = await resolveQoderConfig(qoderOptions());
    return syncQoderProviders(published, endpoint, key, { file, allowEmpty: true, source: 'opencode', labelOf: (m: { name?: string, id: string }) => `OC · ${m.name || m.id}` });
  }
  if (target === 'trae') {
    // Trae 引导式接入：Trae 用自有 AES-GCM 加密 API Key，墨桥直写 DB 的条目
    // 界面看不到（受控实验实锤：手动添加的条目 ak 84 字符加密，墨桥写的 64 字符明文）。
    // 改为引导用户在 Trae UI 手动添加一次（长期有效）。清理动作保留。
    if (published.length) return { changed: false, count: 0, skipped: true, target: 'trae', message: 'Trae 采用引导式接入：请按页面的填写参数在 Trae 里手动添加模型' };
    const { file } = await resolveTraeState(traeOptions());
    return syncTraeModels([], '', '', { file, allowEmpty: true, owner: SOURCE_OWNERS.opencode });
  }
  if (!modelsFile) throw new Error('未找到有效的 WorkBuddy 配置，请点击导入并选择 models.json；首次使用请先在 WorkBuddy 保存一个自定义模型。');
  return syncModels(modelsFile, published, `${endpoint}/chat/completions`, key, { allowEmpty: true, requireExisting: process.platform === 'win32' });
}

// 导入的写操作也串行化：两次并发写入会把同一份配置写乱。
function syncPublished(published = publishedModels().filter(m => !(settings.excludedModels || []).includes(m.id))): Promise<any> {
  return queueConfigWrite(async () => {
    let sync;
    const active = state.target || 'workbuddy';
    if (process.env.MOBRIDGE_NO_SYNC === '1') sync = { skipped: true, count: published.length, target: active };
    else {
      try { sync = await writePublished(active, published); }
      catch (e: any) { sync = { error: e.message, target: active }; }
    }
    update({ sync: { ...sync, time: new Date().toISOString() } });
    await refreshTargets();
    return sync;
  });
}
async function record(model, ok, error, status, code, durationMs, source = 'request', chatOnly = source === 'request' && state.modelResults[model]?.chatOnly === true, meta: any = {}) {
  if (stopping) return;
  const result = withRequestMeta({ model, ...modelResult(ok, error, status, code), durationMs, source, chatOnly }, meta);
  // 墨镜账本（T1.4）：只记转发口真实调用（探测流量不进账本）。fire-and-forget，
  // report 内部吞一切错误——记账绝不能影响转发主链路。
  if (source === 'request' && model) {
    try {
      ledgerHook.report({
        software: typeof meta.software === 'string' ? meta.software : 'unknown',
        model,
        upstream: 'opencode',
        ok,
        latencyMs: durationMs,
        category: result.category,
        status,
        error,
        usage: meta.usage && typeof meta.usage === 'object' ? meta.usage : null,
      });
    } catch { /* 旁路不抛 */ }
  }
  // 原始审批载荷留档：事后还查得出被拦下的是哪种本机动作。
  const captured = Array.isArray(meta.permissions) && meta.permissions.length ? { lastPermission: { time: result.time, entries: meta.permissions } } : {};
  // 上游自身出问题是"这一轮"的事，不是对模型的判定：
  // 记账照记，但模型继续留在可用列表里，不让一次抽风把它撤下。
  if (!ok && source === 'request' && ['invalid_model_output', 'invalid_tool_call', 'native_tool_activity', 'output_truncated'].includes(code)) {
    update({ lastRequest: result, ...captured });
    return;
  }
  if (ok) validated.add(model); else validated.delete(model);
  update({ lastRequest: result, ...(model ? { modelResults: { ...state.modelResults, [model]: result } } : {}), ...captured });
  // 可用清单从 state.models(已推送口径)重算,不读模块变量 models——
  // refresh 进行中模块变量被临时清空,照它算会把页面可用数闪成 0、勾选跟着被清。
  update({ availableModels: usableModelIds(state.models, validated, state.modelResults) });
  // 判定入缓存。探测结论照收；真实调用的成功也是证据（顺手把时间戳刷新，
  // 下次启动就不会再为它跑一遍探测）。真实调用失败不动缓存——一次抽风不是对模型的判定。
  const entry = model ? models.find(m => m.id === model) : undefined;
  if (entry && source === 'probe') probeCache.record(entry, { ok, chatOnly, category: result.category, message: result.error, durationMs, at: Date.parse(result.time) });
  else if (entry && ok && source === 'request') probeCache.record(entry, { ok: true, chatOnly, category: 'available', durationMs, at: Date.parse(result.time) });
}
// 在途可见性：慢或被上游重试的一轮在请求/响应上完全没有输出，
// 所以把 OpenCode 事件流上的进展发布出去，面板才能说清"卡在哪一步"。
const activities = new Map();
let activityTimer;
function publishActivity() {
  const now = Date.now();
  update({ activity: [...activities.values()].map(a => ({
    model: a.model, sessionID: a.sessionID, status: a.status || 'waiting',
    waitedMs: now - a.startedAt, sinceEventMs: a.lastEventAt ? now - a.lastEventAt : null,
    sinceContentMs: a.lastContentAt ? now - a.lastContentAt : null, repairModel: a.repairModel,
    attempt: a.attempt, ...(a.error ? { error: a.error } : {}),
  })) });
}
function noteActivity(progress) {
  if (!progress?.sessionID) return;
  if (progress.type === 'request.done') { activities.delete(progress.sessionID); publishActivity(); return; }
  const entry = activities.get(progress.sessionID) || { sessionID: progress.sessionID, startedAt: Date.now(), status: 'waiting' };
  Object.assign(entry, progress, { model: progress.model || entry.model, lastEventAt: Date.now() });
  if (progress.content) entry.lastContentAt = Date.now();
  activities.set(progress.sessionID, entry);
  // 上游安静时，等待时间仍然要继续走。
  if (!activityTimer) {
    activityTimer = setInterval(() => { if (activities.size) publishActivity(); else { clearInterval(activityTimer); activityTimer = null; } }, 5000);
    activityTimer.unref?.();
  }
  // 关键节点（换阶段、上游重试、审批、出错）立刻写，普通进展最多每秒写一次。
  const urgent = progress.type === 'bridge.phase' || progress.status === 'retry' || progress.status === 'permission' || progress.error;
  const now = Date.now();
  if (!urgent && now - (entry.writtenAt || 0) < 1000) return;
  entry.writtenAt = now;
  publishActivity();
}
let probing = false, probeTask;
// 「停止检测」的分线标志：置 true 后各线探测循环跳过队首未开始的模型（正在跑的单个
// 请求等它自然结束，最长 60s）。每次新一轮探测开始时由入口重置。
const probeStop = { oc: false, sn: false, ac: false, ag: false };
// 每轮探测一个 AbortController（scope）：stopProbes 除了置标志位，还要 abort 在跑的请求——
// 只靠标志位的话，正在跑的单个请求要等各自超时才结束（OC 默认 300s，用户实锤「停止中太久」）。
// 多线并测时各持各的 scope：新开一轮不影响已有轮的 signal 引用；停止时全部 abort。
const activeProbeScopes = new Set<AbortController>();
function beginProbeScope(): AbortController {
  const controller = new AbortController();
  activeProbeScopes.add(controller);
  return controller;
}
const probeAbort = new AbortController();

// 缓存里还有新鲜判定的模型直接采用：不花一次请求，也不再等它。
// 采用失败的判定同样有价值——它让"重启后又要为两个死模型各等一分钟"消失。
// 只有按能力指纹与过期时间都算新鲜的才算数（见 probe-cache.js）。
function adoptCachedModels(candidates) {
  const adopted = {};
  let count = 0;
  for (const model of candidates) {
    const verdict = probeCache.fresh(model);
    if (!verdict) continue;
    if (verdict.ok) validated.add(model.id);
    adopted[model.id] = {
      model: model.id, ok: verdict.ok === true, category: verdict.category ?? (verdict.ok ? 'available' : 'error'),
      time: new Date(verdict.at).toISOString(), source: 'cache', chatOnly: verdict.chatOnly === true,
      ...(Number.isFinite(verdict.durationMs) ? { durationMs: verdict.durationMs } : {}),
      ...(verdict.message ? { error: verdict.message } : {}),
    };
    count += 1;
  }
  if (count) {
    // 先合并出新的结果表，再拿它算可用清单。update() 是"算完 patch 才换 state"，
    // 这里如果直接调 usableModels()，读到的是上一份 modelResults：
    // "缓存判定成功、但上一轮结果失败"的模型就会被漏掉，而且再没有别的机会补上。
    // models 必须与 availableModels 成对推送（手册 S-27）：只推清单不推目录的话，
    // 一旦 refresh 的目录推送没跑成（崩溃/竞态），页面就是「列表空、可用 N、还能写入」。
    const modelResults = { ...state.modelResults, ...adopted };
    update({ models, modelResults, availableModels: usableModelIds(models, validated, modelResults) });
  }
  return count;
}

// 探测一个模型。每个模型有自己的超时预算（默认 60 秒，可在设置里调），
// 语义没命中（只回文本、动作不符）重试一次并共用同一份预算；判定一律经 record() 落进状态与缓存。
async function probeOneModel(model, signal = probeAbort.signal) {
  const started = performance.now();
  const timeoutMs = serviceSettings.probeTimeoutMs;
  const elapsed = () => Math.round(performance.now() - started);
  let limitMessage = null;  // 上游明确说额度/配额到顶：当场收手，别陪着退避重试
  let lastRetry = null;     // 只是一般的重试：留着，超时时用来解释原因
  const deadline = new AbortController();
  let timedOut = false;
  const meta = {
    probe: true,
    // 本地 OpenCode 收到 429 会自己退避重试，重试事件里带着上游原话。
    // 不接这个信号的话，用户看到的就是「检测中」干等 60 秒、最后记成「超时」——
    // 明明上游一秒就回了「免费额度已用完」。所以这里既用来提前收手，也用来给出真实原因。
    activity: info => {
      if (info.status !== 'retry' || !info.message) return;
      lastRetry = info.message;
      if (!/usage (limit|exceed)|quota|limit reached|subscribe|out of credits|insufficient|额度|配额|余额/i.test(info.message)) return;
      limitMessage = info.message;
      deadline.abort();
    },
  };
  const timer = setTimeout(() => { timedOut = true; deadline.abort(); }, timeoutMs);
  try {
    // OpenCode 目录里明说没有工具能力的模型不必浪费一次探测。
    if (model.toolcall === false) throw new BridgeError('OpenCode catalog does not advertise tool support', 502, 'invalid_tool_call');
    await probeModel({ complete: async token => runtime.backend.complete(await prepare(probeBody(model, token), models), AbortSignal.any([signal, deadline.signal]), meta) });
    await record(model.id, true, undefined, undefined, undefined, elapsed(), 'probe', undefined, meta);
  } catch (cause) {
    // 主动停止掐断的请求不算结论：不修复、不记录，该模型保留上一次判定
    if (signal.aborted) return;
    const e = limitMessage
      ? new BridgeError(limitMessage, 429, 'rate_limited')
      : timedOut && lastRetry
        ? new BridgeError(`${lastRetry}（等待 ${Math.round(elapsed() / 1000)} 秒仍未出结果）`, 504, 'timeout')
        : probeFailure(cause, timedOut);
    if (!stopping && e.code === 'no_action') {
      // 只回文本说明"能用"，不是"不能用"：按仅对话发布并关掉工具，而不是撤下它。
      await record(model.id, true, '探测时只返回文本、未产生动作；已按仅对话发布', undefined, 'chat_only', elapsed(), 'probe', true);
    } else if (!stopping && formatUnsupported(e)) {
      // 格式装不下工具调用：再用一次纯对话确认它至少能聊天，能就按仅对话发布。
      // 这一问只要一个字，但从一半预算起算：用户把检测超时调短时它不该还硬等 30 秒。
      try {
        const chatModel = { ...model, chatOnly: true };
        const chatBudget = Math.max(5000, Math.min(30000, Math.round(timeoutMs / 2)));
        await runtime.backend.complete(await prepare({ model: model.id, messages: [{ role: 'user', content: 'Reply only OK.' }] }, [chatModel]), AbortSignal.any([signal, AbortSignal.timeout(chatBudget)]));
        await record(model.id, true, '工具转换不兼容：' + e.message, undefined, 'chat_only', elapsed(), 'probe', true);
      } catch (chatError: any) {
        if (!stopping) await record(model.id, false, chatError.message, chatError.status, chatError.code, elapsed(), 'probe');
      }
    } else if (!stopping) await record(model.id, false, e.name === 'TimeoutError' ? 'Model probe timed out' : e.message, e.status, e.code, elapsed(), 'probe', undefined, meta);
  } finally { clearTimeout(timer); }
}

// 检测队列。force 用于"检测全部"：那是用户明确要求重新验证，缓存一律忽略。
function startProbes(modelID, reveal = false, autoImport = false, { force = false } = {}) {
  if (stopping || refreshing || configSearch) throw new Error('请等待模型读取或配置查找完成');
  if (probing) return { started: false, message: '检测正在进行' };
  probeStop.oc = false;
  const selected = modelID ? models.filter(m => m.id === modelID) : models;
  if (!selected.length) throw new Error('模型不在当前目录中');
  probing = true;
  // 本轮探测的硬中断 scope：停止时 abort 在跑的请求（见 stopProbes）
  const scope = beginProbeScope();
  // 先采用缓存判定，剩下的才需要真的发请求。
  const reused = force ? 0 : adoptCachedModels(selected);
  const reusable = new Set(selected.filter(model => probeCache.fresh(model)).map(model => model.id));
  const queue = selected.filter(model => force || !reusable.has(model.id));
  // 计划数要在 worker 开跑之前记下来：它们会立刻把队首领走，事后读 queue.length 会得到 0。
  const planned = queue.length;
  const pending = queue.map(model => model.id);
  const active = new Set();
  // total/done 是给页面画进度条用的：用户点完「检测全部」就把弹窗关掉了，
  // 页面上（尤其右下角的进度条）得能说出"还剩几个"，而不是只转一个圈。
  // done = 计划数 - 队列剩余 - 正在跑，这样出结论的瞬间数字就动，不用等下一轮。
  const publishProbe = () => update({
    probe: {
      running: true,
      current: [...active][0] ?? null,
      active: [...active],
      pending: [...pending],
      total: planned,
      done: Math.max(0, planned - pending.length - active.size),
      concurrency: probeConcurrency(),
    },
  });
  probeTask = (async () => {
    try {
      if (reveal) {
        // 幂等：单模型重测时它已经在清单里，不应该再插一行。
        const known = new Set(state.models.map(model => model.id));
        const added = selected.filter(model => !known.has(model.id));
        if (added.length) update({ models: [...state.models, ...added] });
      }
      publishProbe();
      // 并发工作池：每个 worker 领一个模型跑完再领下一个。上游对并发敏感，
      // 所以并发度保守（默认 3），并且慢模型不再挡住快模型出结果。
      const workers = Array.from({ length: Math.min(probeConcurrency(), queue.length) }, async () => {
        while (queue.length && !stopping && !probeStop.oc) {
          const model = queue.shift();
          active.add(model.id);
          publishProbe();
          try { await probeOneModel(model, scope.signal); }
          finally {
            active.delete(model.id);
            pending.splice(pending.indexOf(model.id), 1);
            publishProbe();
          }
        }
      });
      await Promise.all(workers);
      // 目录里已经没有的模型，判定留着只会让缓存越来越大。
      probeCache.prune(models);
      // 首次启动的整轮检测只做两件事：更新判定缓存 + 自动定位 WorkBuddy 配置路径。
      // **不自动写入客户端**——写入只由用户点「写入配置」显式触发（2026-11-18 用户定案）。
      if (autoImport && !stopping) {
        if (process.platform === 'win32' && !modelsFile && process.env.MOBRIDGE_NO_SYNC !== '1') {
          const found = await findConfig(true);
          if (found.candidates.length) {
            await validateModelsFile(found.candidates[0]);
            settings = { ...settings, workBuddyModelsFile: found.candidates[0] };
            await atomicWrite(settingsFile, JSON.stringify(settings));
            modelsFile = found.candidates[0]; update({ modelsFile });
          }
        }
      }
      log.write(`${new Date().toISOString()} 检测轮结束：判定缓存命中 ${reused} 个，实际探测 ${planned} 个\n`);
    } finally {
      probing = false;
      activeProbeScopes.delete(scope);
      // 停止检测时未执行的模型仍留在 pending，done 必须按真实完成数收尾。
      update({ probe: { running: false, current: null, active: [], pending: [...pending], total: planned, done: Math.max(0, planned - pending.length) }, cacheEntries: probeCache.size() });
    }
  })().catch(e => console.error('Model detection failed:', e.message));
  return probeRound({ reused, probing: planned }, probeTask);
}

function watchRuntime(current) {
  update({ opencodeVersion: current.version });
  current.child.on('exit', () => {
    // 隔离服务死掉之后所有转发都会失败，与其让 WorkBuddy 一个个超时，不如当场收摊。
    if (!stopping && runtime === current) {
      update({ phase: 'error', message: 'OpenCode 服务退出，请重启代理' });
      shutdown(1);
    }
  });
}

// findRuntime 的公共选项：代理环境、代理降级落盘、日志。boot 与 ensureRuntime 共用。
function runtimeFindOptions() {
  return {
    proxyEnv: startupProxyEnv,
    onProxyFallback: async () => {
      // 自动探测出来的代理坏掉了：把开关也落成"关"，让 OpenCode 之后的出站别再用它。
      if (settings.useSystemProxy !== true) {
        startupProxyEnv = await systemProxyEnvironment(false);
        update({ useSystemProxy: false });
      }
    },
    log: (message: string) => log.write(`${new Date().toISOString()} ${message}\n`),
  };
}

// OpenCode 运行时按需准备（单飞）：boot 只做本地探测，缺失时不阻塞启动——
// 日日新 / AtomCode / 配置写入与运行时毫无关系，不该陪 76 MB 下载等。
// 第一次真正用到 OpenCode 的动作（刷新目录 / 检测 / 跨盘找配置）走到这里：
// 下载（进度经 state.message 展示）→ 拉起后端 → 校验专用 agent → 读目录。
let ensureRuntimePromise: Promise<string> | null = null;
async function ensureRuntime(): Promise<string> {
  if (runtime && binary) return binary;
  ensureRuntimePromise ??= (async () => {
    const file = await findRuntime(dataDir, message => update({ message }), runtimeFindOptions());
    binary = file;
    update({ message: '正在启动 OpenCode 运行时' });
    runtime = attachTranslator(await startBackend(file, dataDir, log, startupProxyEnv));
    watchRuntime(runtime);
    const agents = await runtime.backend.request('/agent');
    if (!agents.some(a => a.name === 'mobridge')) throw new Error('Dedicated approval-gated agent missing');
    await refresh();
    update({ message: '运行中 · ' + models.length + ' 个免费模型' });
    return file;
  })().finally(() => { ensureRuntimePromise = null; });
  return ensureRuntimePromise;
}

// 重新读取模型目录。restartRuntime 用于切换代理：OpenCode 的启动环境是固定的，
// 代理变了只能换一个进程，而新进程就绪之前旧进程继续服务。
async function refresh(restartRuntime = false, useSystemProxy = state.useSystemProxy, { background = false } = {}) {
  if (refreshing) return refreshing;
  if (probing || stopping || configSearch) throw new Error('请等待检测或配置查找完成');
  validated.clear();
  // 保留上一轮清单:目录空/读取失败时不让页面变空(用户实锤「列表没展示但按钮还能触发」)
  const previousModels = models;
  models = [];
  // background 模式(启动自动检测已关):boot 立即就绪,目录在后台拉——
  // 不改 phase(boot 页已切主界面),进度只走 message;失败也只提示不置 error。
  update(background
    ? { message: '正在后台读取免费模型…' }
    : { phase: 'reading', message: '正在读取免费模型…', models: [], availableModels: [] });
  refreshing = (async () => {
    if (restartRuntime) {
      // 代理环境只在真的要重启运行时才算——普通刷新用不到它,别每次都白跑一遍
      // PowerShell 注册表查询(此前它在每个 refresh 入口都执行)。
      const proxyEnv = await systemProxyEnvironment(useSystemProxy);
      const next = attachTranslator(await startBackend(binary, dataDir, log, proxyEnv));
      if (stopping) { await next.stop(); return; }
      const old = runtime;
      runtime = next;
      watchRuntime(next);
      await old?.stop();
      update({ useSystemProxy });
    }
    let discovered = await runtime.backend.models();
    // 目录为空多半是 OpenCode 刚启动、providers 还没就绪(启动竞态):重试几次再下结论。
    // **首启(上一轮清单为空)同样要重试**——恰恰是首次启动最容易撞上竞态窗口,
    // 之前重试条件挂着 previousModels.length,首启空目录一次就定局、永远空(2026-11-28 实锤)。
    // 后台模式多等几轮(2s/4s/8s):boot 已就绪,后台慢慢来不挡人;前台只补一枪,别让用户干等。
    if (!discovered.length && !stopping) {
      const attempts = background ? 3 : 1;
      for (let i = 0; i < attempts && !stopping; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000 * 2 ** i));
        discovered = stopping ? [] : await runtime.backend.models().catch(() => []);
        if (discovered.length) break;
      }
    }
    if (stopping) return;
    models = discovered.length ? discovered : previousModels;
    // 显式推送 models + availableModels:之前成功分支只更新内存变量不推状态——
    // 渲染层列表空、右侧却残留旧勾选数并可写入(三现象同一根因,2026-11-27 实锤)。
    // availableModels 按缓存判定重算(boot 后台模式由 adoptCachedModels 补充 validated)。
    // 注意这里读的是 state.modelResults——本函数作用域里没有 modelResults 这个变量,
    // 裸引用会 ReferenceError,整个 refresh 一到成功出口就崩(2026-11-28 用户实锤)。
    const available = usableModelIds(models, validated, state.modelResults);
    update(background
      ? { message: discovered.length ? `运行中 · ${models.length} 个免费模型` : `目录读取为空，已保留上次的 ${models.length} 个模型`, models, availableModels: available }
      : { phase: 'ready', message: discovered.length ? `运行中 · ${models.length} 个免费模型` : models.length ? `目录读取为空，已保留上次的 ${models.length} 个模型；可稍后重试` : '免费模型目录暂未读取到；OpenCode 可能还没就绪，稍后点「刷新 OC 目录」重试', models, availableModels: available });
    return { count: models.length };
  })();
  try { return await refreshing; }
  catch (e: any) {
    if (background) { if (!stopping) update({ message: `模型清单后台读取失败：${e.message}` }); return { count: 0 }; }
    if (!stopping) update({ phase: 'error', message: `读取失败：${e.message}` });
    throw e;
  }
  finally { refreshing = null; }
}

// "读取免费模型"= 重读目录 + 补齐缺失的判定；缓存里新鲜的沿用，不重复花请求。
// 要强制重新验证应该点"检测全部"（force）。
async function readModels() {
  const result = await refresh(true);
  if (!stopping) startProbes(undefined, true);
  return result;
}
async function setSystemProxy(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('代理开关必须是布尔值');
  if (refreshing || probing || stopping || configSearch) throw new Error('请等待读取和检测完成');
  await refresh(true, enabled);
  if (stopping) return;
  settings = { ...settings, useSystemProxy: enabled };
  await atomicWrite(settingsFile, JSON.stringify(settings));
  startProbes(undefined, true);
  return { useSystemProxy: enabled };
}
let configSearch;
async function findConfig(afterProbe = false) {
  if (process.platform !== 'win32') throw new Error('自动查找仅用于 Windows');
  if (stopping || refreshing || !runtime || (probing && !afterProbe)) throw new Error('请等待服务就绪');
  if (configSearch) return configSearch;
  configSearch = (async () => {
    update({ configSearch: { running: true }, message: 'OpenCode 正在只读查找 WorkBuddy 配置…' });
    try {
      const result = await searchConfig(runtime.backend, usableModels(), await windowsSearchRoots(os.homedir()), probeAbort.signal);
      if (!stopping) update({ configSearch: { running: false, ...result }, message: '运行中' });
      return result;
    } catch (error: any) {
      if (!stopping) update({ configSearch: { running: false, candidates: [], errors: [error.message] } });
      throw error;
    }
  })();
  try { return await configSearch; } finally { configSearch = null; }
}

// 只读的「自动查找」：只给出路径，不触发写入（写入由设置面板拿到路径后统一提交）。
// 与 old find-config 的区别是它不会顺手 import —— 用户在设置里只想改位置，不想被写一次配置。
async function autoLocatePath(target) {
  if (target === 'workbuddy') {
    // 只用本地 stat 找常见位置，绝不启动跨盘模型查找（那条路依赖 OpenCode runtime，
    // 首启时能挂几分钟，设置面板的按钮会像死了一样）。放得偏就用「更改…」手动选。
    const file = await locateWorkbuddyFile();
    if (!file) throw new Error('没有在常见位置找到 WorkBuddy 的 models.json，请点「更改…」手动选择');
    return { target, path: file };
  }
  if (target === 'dsh') {
    const home = locateDshHome(); // 不带 saved：这次要看的是内置默认规则
    const profiles = await listDshProfiles(home);
    if (!profiles.length) throw new Error(`默认目录下没有 DSH profile：${home}；请先启动一次 DSH 或手动指定目录`);
    return { target, path: home };
  }
  if (target === 'mofang') {
    const { file, exists } = await resolveMofangConfig();
    if (!exists) throw new Error(`默认位置没有找到墨坊 config.json（预期 ${file}）；请先启动一次墨坊或手动指定文件`);
    return { target, path: file };
  }
  if (target === 'qoder') {
    const { file, exists } = await resolveQoderConfig();
    if (!exists) throw new Error(`默认位置没有找到 Qoder settings.json（预期 ${file}）；请先启动一次 Qoder 或手动指定文件`);
    return { target, path: file };
  }
  if (target === 'trae') {
    const { file, exists } = await resolveTraeState();
    if (!exists) throw new Error(`默认位置没有找到 Trae 的 state.vscdb（预期 ${file}）；请先启动一次 Trae CN 或手动指定文件`);
    return { target, path: file };
  }
  throw new Error('无效的写入目标');
}

async function selectModel(model, selected) {
  if (stopping || probing || refreshing || configSearch || state.phase !== 'ready') throw new Error('请等待检测完成后选择模型');
  if (typeof selected !== 'boolean' || !models.some(m => m.id === model)) throw new Error('无效的模型选择');
  const excluded = new Set(settings.excludedModels || []);
  if (selected) excluded.delete(model); else excluded.add(model);
  const next = { ...settings, excludedModels: [...excluded] };
  await atomicWrite(settingsFile, JSON.stringify(next));
  settings = next; update({ excludedModels: next.excludedModels });
  return { excludedModels: next.excludedModels };
}

async function importModels(selectedFile) {
  if (stopping || probing || refreshing || configSearch || state.phase !== 'ready') throw new Error('请等待读取和检测完成后导入');
  if (state.target === 'dsh') {
    // profile 可能是应用启动后才出现的（先开 DSH 再开 MoBridge 之外的顺序），
    // 每次写入前重扫一次，不把一份过期目录当成事实。
    dshProfiles = await listDshProfiles(dshHome);
    update({ dsh: dshAttachment() });
    const sync = await syncPublished();
    if (sync.error) throw new Error(sync.error);
    return sync;
  }
  if (selectedFile !== undefined) {
    await validateModelsFile(selectedFile);
    await saveSettings({ workBuddyModelsFile: selectedFile });
  }
  const sync = await syncPublished();
  if (sync.error) throw new Error(sync.error);
  return sync;
}

// 移除配置：写入空集合 = 只摘掉本插件写入的条目；文件里其它工具的配置原样保留。
// 幂等：本来就没有自己的条目时 writePublished 不会改文件（changed=false）。
// 一键移除:渠道(OC/AC/SN) × 目标(workbuddy/dsh/mofang/qoder/trae) 全组合清空。
// 每一步只摘该渠道 owner 标记的条目(用户手写的配置永远不动);单组合失败不中断,
// 失败原因进 summary(比如某渠道没配 Key,本来就没写过条目)。
async function removeAllWrites() {
  return queueConfigWrite(async () => {
    const summary: Array<Record<string, unknown>> = [];
    const channels: Array<[string, (t: string) => Promise<Record<string, unknown>>]> = [
      ['opencode', t => writePublished(t, [])],
      ['atomcode', t => writeAtomcode(t, [])],
      ['sensenova', t => writeSensenova(t, [])],
      ['agnes', t => writeAgnes(t, [])],
    ];
    for (const target of ['workbuddy', 'dsh', 'mofang', 'qoder', 'trae']) {
      for (const [channel, write] of channels) {
        try { summary.push({ channel, target, ...(await write(target)) }); }
        catch (error: any) {
          log.write(`${new Date().toISOString()} 移除全部失败 ${channel}/${target}：${error.message}\n`);
          summary.push({ channel, target, skipped: error.message.slice(0, 120) });
        }
      }
    }
    // 条目已全清，渠道侧的「上次写入」记忆一并作废并显式推送——
    // snLastWrite 只在 snImport/snRemove 里置空，这条批量路径不推的话，
    // 日日新页的写入徽标会残留旧值（S-27 同款「改了内存没推」）。
    snLastWrite = null;
    agLastWrite = null;
    update({ sensenova: snSnapshot(), atomcode: acSnapshot(), agnes: agSnapshot() });
    await refreshTargets();
    const failed = summary.filter(row => row.skipped);
    return { ok: failed.length === 0, summary, failed: failed.length };
  });
}
async function removeImported() {
  const sync = await syncPublished([]);
  if (sync.error) throw new Error(sync.error);
  return sync;
}

// 一键检测所有接入模型：四条线**并行**，每条线先重新获取模型列表，再逐个检测可用性。
// 串行的话 OC 探测（11 个模型，每个几秒到几十秒）跑完才轮到 AC/SN——用户只看到 OC 在跑，
// 以为其他线没检测（用户实锤）。并行后四线同时推进，各线进度在各自状态里。
async function probeAllLines() {
  const [opencode, atomcode, sensenova, agnes] = await Promise.all([
    // OC 线：重新读取目录 → 逐个探测（startProbes 启动后返回，需等 probeTask 真正完成）
    (async () => {
      try {
        await ensureRuntime();
        await readModels();
        startProbes(null, true, false, { force: true });
        // startProbes 启动探测后立即返回，必须等 probeTask 完成才算 OC 线结束
        await probeTask;
        return { started: true };
      } catch (e: any) { return { error: e.message }; }
    })(),
    // AC 线：重新读取目录 → 逐个探测（进度推 atomcode.probeProgress，完成后保留）
    (async () => {
      try {
        await acRefreshCatalog(true);
        // acRefreshCatalog 内部会 update({ atomcode: acSnapshot() }) 覆盖 probeProgress，
        // 所以设进度必须在它之后、startAcProbe 之前
        const modelsList = acModels();
        acProbeProgress = { done: 0, total: modelsList.length, concurrency: probeConcurrency() };
        update({ atomcode: acSnapshot() });
        const result = await startAcProbe(modelsList, (done, total) => { acProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ atomcode: acSnapshot() }); });
        // startAcProbe 返回结果但没写入 acModelProbe——必须手动存，否则 AC 页面永远显示"未检测"
        if (result && typeof result === 'object' && !('error' in result)) {
          acModelProbe = { ...acModelProbe, ...result };
          acProbedAt = Date.now();
        }
        // 完成后保留进度（done === total），弹窗据此显示「完成」而非丢失
        acProbeProgress = { done: modelsList.length, total: modelsList.length, concurrency: probeConcurrency() };
        update({ atomcode: acSnapshot() });
        return result;
      } catch (e: any) {
        acProbeProgress = null;
        update({ atomcode: acSnapshot() });
        return { error: e.message };
      }
    })(),
    // SN 线：逐个探测（内部处理密钥与目录）
    (async () => {
      try {
        // snProbeAction 内部会 update({ sensenova: snSnapshot() }) 覆盖 probeProgress，
        // 所以先跑 snProbeAction，再在末尾保留进度
        const result = await snProbeAction(null);
        // snProbeAction 末尾已设 probeProgress（done === total），这里再确认一次
        const snTotal = snModelsList().length;
        snProbeProgress = { done: snTotal, total: snTotal, concurrency: probeConcurrency() };
        update({ sensenova: snSnapshot() });
        return result;
      } catch (e: any) {
        snProbeProgress = null;
        update({ sensenova: snSnapshot() });
        return { error: e.message };
      }
    })(),
    // AG 线：与 SN 同构（agProbeAction 内部处理密钥与动态目录）
    (async () => {
      try {
        const result = await agProbeAction(null);
        const agTotal = agModelsList().length;
        agProbeProgress = { done: agTotal, total: agTotal, concurrency: probeConcurrency() };
        update({ agnes: agSnapshot() });
        return result;
      } catch (e: any) {
        agProbeProgress = null;
        update({ agnes: agSnapshot() });
        return { error: e.message };
      }
    })(),
  ]);
  // 完成后显式推送各线状态——各页面据此刷新模型列表与检测结果
  update({ atomcode: acSnapshot(), sensenova: snSnapshot(), agnes: agSnapshot() });
  return { opencode, atomcode, sensenova, agnes };
}

// 一键写入所有接出方：把当前各线勾选的模型写入全部可用目标。
async function writeAllTargets() {
  return queueConfigWrite(async () => {
    const summary: Array<Record<string, unknown>> = [];
    const published = publishedModels().filter(m => !(settings.excludedModels || []).includes(m.id));
    const acModelsList = acWritableModels();
    const snWritable = snWritableModels();
    const agWritable = agWritableModels();
    for (const target of ['workbuddy', 'dsh', 'mofang', 'qoder'] as const) {
      const row: Record<string, unknown> = { target };
      try {
        if (published.length) {
          const r = await writePublished(target, published);
          row.opencode = { changed: r.changed, count: r.count };
        }
      } catch (e: any) { row.opencode = { error: e.message }; }
      try {
        if (acModelsList.length) {
          const r = await writeAtomcode(target, acModelsList);
          row.atomcode = { changed: r.changed, count: r.count };
        } else if (acSelection.length && !acModelsList.length) {
          row.atomcode = { error: '勾选的 AC 模型未检测或检测未通过' };
        }
      } catch (e: any) { row.atomcode = { error: e.message }; }
      try {
        if (snWritable.length && snKey) {
          const r = await writeSensenova(target, snWritable);
          row.sensenova = { changed: r.changed, count: r.count };
        } else if (snSelection.length && snKey && !snWritable.length) {
          row.sensenova = { error: '勾选的 SN 模型未检测或检测未通过' };
        }
      } catch (e: any) { row.sensenova = { error: e.message }; }
      try {
        if (agWritable.length && agKey) {
          const r = await writeAgnes(target, agWritable);
          row.agnes = { changed: r.changed, count: r.count };
        } else if (agSelection.length && agKey && !agWritable.length) {
          row.agnes = { error: '勾选的 AG 模型未检测或检测未通过' };
        }
      } catch (e: any) { row.agnes = { error: e.message }; }
      summary.push(row);
      // 逐项推送进度：弹窗按「目标 × 渠道」实时回报，不用等全部写完才知道写到哪了。
      update({ batchWrite: { running: true, done: summary.length, total: 4, summary: [...summary] } });
    }
    update({ batchWrite: null });
    await refreshTargets();
    return { ok: true, summary };
  });
}

// ── AtomCode ─────────────────────────────────────────────────────────────
// 与日日新相反：这一路的模型必须经本机转发口出去，所以写入目标是「本机地址 + 本机口令」，
// 而上游凭据只留在服务进程里。
const acClient = {
  // 写进客户端配置的 id 一律用展示名（`AC · xxx`），和 OpenCode 那一路保持一致：
  // 客户端把 id 原样发回来，转发口去掉前缀再转给上游。若这里写上游真名，
  // 客户端发回来的就是真名，两套写法在同一份配置里并存只会增加对不上的机会。
  idOf: (model: { id: string }) => model.id,
  labelOf: (model: { id: string }) => model.id,
};
async function acSyncState() {
  acFound = await detectAtomcode();
  acAuth = await readAuth();
  acGateway = await readGateway(dataDir);
  update({ atomcode: acSnapshot() });
  return acSnapshot();
}
type AcProbeResults = Record<string, { ok: boolean, reason: 'ok' | 'rejected' | 'inconclusive', detail: string | null }>;
let acActiveProbe: { generation: number, abort: AbortController, task: Promise<AcProbeResults> } | null = null;
let acProbeGeneration = 0;
async function startAcProbe(models: Array<{ upstream: string }>, onProgress?: (done: number, total: number) => void) {
  if (acActiveProbe) {
    acActiveProbe.abort.abort();
    await acActiveProbe.task;
  }
  const generation = ++acProbeGeneration;
  const abort = new AbortController();
  activeProbeScopes.add(abort);
  const round: { generation: number, abort: AbortController, task: Promise<AcProbeResults> } = { generation, abort, task: null as unknown as Promise<AcProbeResults> };
  round.task = acProbeModels(models, abort.signal, onProgress)
    .catch(error => { log.write(`${new Date().toISOString()} AtomCode 探测失败：${error.message}\n`); return {}; })
    .finally(() => { activeProbeScopes.delete(abort); if (acActiveProbe === round) acActiveProbe = null; });
  acActiveProbe = round;
  return await round.task;
}
async function acRefreshCatalog(force = false) {
  acCatalog = await acLoadCatalog(acToken(), { force, home: atomcodeHome() });
  const known = acModels().map(model => model.upstream);
  const saved = await acReadSelection(dataDir);
  acSelection = (saved === null ? known : saved).filter(id => known.includes(id));
  acAuth = await readAuth();
  // 真跑一遍可用性：登录成功 / 手动强刷时重测，平时沿用 30 分钟内的结论。
  // 已登录但目录拿不到（离线快照）时也照测——转发口只认网关的路由表，目录来源无所谓。
  if (acToken() && acModels().length && (force || Date.now() - acProbedAt > AC_PROBE_TTL_MS || known.some(id => !(id in acModelProbe)))) {
    probeStop.ac = false;
    // 探测兜底 90 秒：daemon 慢/目录拉取慢时整轮探测会被拖进分钟级，登录后的
    // "加载中"就是这么来的。超时先按"不下结论"返回，探测在后台继续、完成时补推。
    const generation = acProbeGeneration + 1;
    const probeTask = startAcProbe(acModels());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutTask = new Promise<{ r: AcProbeResults | null, timedOut: boolean }>(resolve => {
      timer = setTimeout(() => resolve({ r: null, timedOut: true }), 90000);
    });
    const { r, timedOut } = await Promise.race([probeTask.then(r => ({ r, timedOut: false })), timeoutTask]);
    if (timer) clearTimeout(timer);
    if (!timedOut) {
      acModelProbe = { ...acModelProbe, ...r };
      acProbedAt = Date.now();
    }
    if (timedOut) probeTask.then(r => {
      if (generation !== acProbeGeneration) return;
      acModelProbe = { ...acModelProbe, ...r };
      acProbedAt = Date.now();
      update({ atomcode: acSnapshot() });
    });
    const rejected = known.filter(id => acModelProbe[id]?.reason === 'rejected');
    if (rejected.length) log.write(`${new Date().toISOString()} AtomCode 模型可用性探测：${rejected.join('、')} 被上游拒绝，已从可写入清单剔除\n`);
  }
  update({ atomcode: acSnapshot() });
  return acSnapshot();
}
// 实际重检登录状态：直接问 status-v2 的鉴权应答（checkAuth），**不拉实时目录**——
// 目录为空/接口维护会回落离线快照，把有效凭据误判成无效（2026-11-28 用户实锤）。
// 每次重检前重读 auth.toml：登录终端可能刚写入新凭据，用模块缓存的旧 token 会验错对象。
async function acCheckLoginState(): Promise<boolean> {
  try {
    const auth = await readAuth();
    const token = typeof auth.values.access_token === 'string' ? auth.values.access_token as string : null;
    return await acCheckAuth(token) === 'valid';
  } catch { return false; }
}

// 等用户在弹出的终端里完成浏览器授权：auth.toml 一有动静就返回。
// 上限 170s：比主进程转发口（200s）和页面 race（200s）的期限都短，超时不会误报成请求失败。
// 三个完成信号：
//   ① 首次登录看 token 是否出现；重新登录看 mtime 或 token 值有没有变化（mtime 粒度可能看不出同秒重写）。
//   ② 已有凭据的重新登录，AtomCode 可能**复用现有授权、不重写 auth.toml**（2026-11-28 实锤：
//      重新登录只动了 config.toml，auth.toml 的 token 还是前一天签发的）——mtime/token 永远
//      不变，只能实际重检凭据。30s 起、每 10s 一次（别 2s 一发地轰网关），凭据有效即完成。
//   ③ 超时：消息里给明确出路（重试 / 回本页「重新检测」）。
// 登录等待跳过开关：「停止检测」/跳过按钮触发——等待是页面级可中断操作,不该把用户锁满 170 秒。
let acLoginSkip = false;
async function acWaitForLogin(before: Awaited<ReturnType<typeof readAuth>>, deadlineMs = 170000) {
  const startedAt = Date.now();
  const beforeToken = typeof before.values.access_token === 'string' ? before.values.access_token as string : null;
  let lastRecheckAt = 0;
  while (Date.now() - startedAt < deadlineMs) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (stopping) return { ok: false, code: null, output: '本地服务正在停止，登录等待中断。' };
    const now = await readAuth();
    if (acLoginSkip) return { ok: false, code: null, output: '登录等待已跳过：如已在终端完成登录，回本页点「重新检测」刷新状态。' };
    const token = typeof now.values.access_token === 'string' ? now.values.access_token as string : null;
    if (token && (!before.present || now.mtimeMs !== before.mtimeMs || token !== beforeToken))
      return { ok: true, code: 0, output: `已在弹出的终端里完成登录（${path.basename(now.file)} 已更新）。` };
    if (token && before.present && Date.now() - startedAt > 30000 && Date.now() - startedAt - lastRecheckAt >= 10000) {
      lastRecheckAt = Date.now() - startedAt;
      if (await acCheckLoginState())
        return { ok: true, code: 0, output: '登录状态检查通过：凭据有效（经 AtomCode 鉴权接口确认）。' };
      // 凭据未通过网关验证 → 授权尚未完成,继续等待(直到超时,消息里已有出路)
    }
  }
  return { ok: false, code: null, output: '等待登录超时：如果终端窗口已关闭或授权没完成，请重试；若已在别处完成登录，回本页点「重新检测」。' };
}

// ── 托管 daemon（模块级：探测与转发口共用同一条路）────────────────────────
// daemon 用用户自己的 ~/.atomcode 登录态完成签名、直连 llm-api 真端点——
// api-ai 网关不路由 CodingPlan 模型，这条路是 AC 模型真正可用的唯一解。
let acDaemonStarting: Promise<DaemonRuntime | null> | null = null;
const acEnsureDaemon = async (): Promise<DaemonRuntime | null> => {
  if (stopping) return null;
  if (acDaemon?.alive()) return acDaemon;
  if (!acFound.installed || !acFound.path) return null;
  acDaemonStarting ??= startAtomcodeDaemon({ binary: acFound.path, log: m => log.write(`${new Date().toISOString()} ${m}\n`) })
    .then(rt => { acDaemon = rt; acDaemonModels = null; log.write(`${new Date().toISOString()} AtomCode daemon 就绪：${rt.endpoint}\n`); return rt; })
    .catch(e => { log.write(`${new Date().toISOString()} AtomCode daemon 启动失败：${e.message}\n`); acDaemon = null; return null; })
    .finally(() => { acDaemonStarting = null; });
  return await acDaemonStarting;
};
// 目录真名 → daemon 的选择 id（config 键，默认 AtomGit- 前缀兜底）。
const acDaemonSelection = async (upstream: string): Promise<{ rt: DaemonRuntime; selection: string } | null> => {
  const rt = await acEnsureDaemon();
  if (!rt) return null;
  acDaemonModels ??= await daemonModels(rt.endpoint, rt.token).catch(() => []);
  const hit = acDaemonModels.find(m => m.model === upstream)
    ?? acDaemonModels.find(m => m.model.toLowerCase() === upstream.toLowerCase());
  return { rt, selection: hit?.provider ?? `AtomGit-${upstream}` };
};
/** 经 daemon 跑一次补全（补全契约信封 + 外部工具校验），转发口与探测共用。 */
const acDaemonComplete = async (upstream: string, messages: Array<Record<string, unknown>>, tools: Array<Record<string, unknown>>, signal?: AbortSignal) => {
  const via = await acDaemonSelection(upstream);
  if (!via) return null;
  // 图片不能塞进 message 文本（daemon 的 message 只吃纯文本，base64 会被上游以"参数错误"拒绝），
  // 必须抽出来走 images 字段（ImageInput 结构体：{ data, media_type }）。
  // 关键：只传最后一条 user 消息的图片，历史图片只保留占位符文本。
  // 原因：daemon 的 images 字段会把所有图片都送给模型，如果传整个历史的图片，
  // 模型会混淆哪张是当前图（2026-12-09 实测：82 张历史图导致模型回复"附件 #10"）。
  const images: Array<{ data: string; media_type: string }> = [];
  // 找到最后一条 user 消息的索引
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { lastUserIdx = i; break; }
  }
  const stripped = messages.map((m, mi) => {
    const content = m.content;
    if (!Array.isArray(content)) return m;
    // 只有最后一条 user 消息才抽取图片，其他消息的图片只换成占位符
    const shouldExtractImages = mi === lastUserIdx;
    const parts = content.map((p: any) => {
      const url = p?.type === 'image_url' ? p.image_url?.url : p?.type === 'image' ? p.source?.data : null;
      if (typeof url !== 'string' || !url) return p;
      if (shouldExtractImages) {
        // 提取 base64 数据和 media_type（normalizeImageParts 已产出干净 data URL）
        let base64Data: string;
        let mediaType = 'image/png';
        if (url.startsWith('data:')) {
          const match = url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) {
            mediaType = match[1];
            base64Data = match[2];
          } else {
            base64Data = url.split(',')[1] || url;
          }
        } else {
          base64Data = url;
        }
        // 去空白 + 补 URL-safe 字符（normalizeImageParts 应已处理，这里兜底）
        base64Data = base64Data.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        // 规范化 mime：image/jpg → image/jpeg
        if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
        images.push({ data: base64Data, media_type: mediaType });
        return { type: 'text', text: `[图片附件 #${images.length}]` };
      } else {
        // 历史图片：只保留占位符，不传给 daemon
        return { type: 'text', text: '[历史图片]' };
      }
    });
    return { ...m, content: parts };
  });
  const reply = await daemonChat({
    endpoint: via.rt.endpoint, token: via.rt.token,
    message: buildDaemonCompletionMessage(stripped, tools),
    images: images.length ? images : undefined,
    provider: via.selection,
    // 授权档位是用户设置项（settings.json 的 atomcodeApprovalMode），不再写死。
    approvalMode: serviceSettings.atomcodeApprovalMode,
    workingDir: dataDir, signal,
  });
  const parsed = parseDaemonReply(reply.content);
  const toolCalls = parsed.calls.map(call => {
    const validated = validateAction(call, tools);
    return { id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function' as const, function: { name: validated.name, arguments: JSON.stringify(validated.arguments) } };
  });
  return { content: parsed.content ?? '', tool_calls: toolCalls, reasoning: reply.reasoning };
};
/**
 * 可用性探测：daemon 优先（签名正确、真端点），daemon 不可用才回落网关静态头探测。
 * 判定口径与 probePlanModels 一致：真回复=可用；包装错误=拒绝；其它故障=不下结论。
 */
// 最近一轮探测走的哪条路（daemon / gateway）：daemon 挂了页面要提示重新登录。
let acLastProbeVia: 'daemon' | 'gateway' | null = null;
const acProbeModels = async (models: Array<{ upstream: string }>, signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<Record<string, { ok: boolean, reason: 'ok' | 'rejected' | 'inconclusive', detail: string | null }>> => {
  const via = await acDaemonSelection(models[0]?.upstream ?? '').catch(() => null);
  if (!via) {
    acLastProbeVia = 'gateway';
    // gateway 兜底路径同样推 N/M 进度（此前只有 daemon 路径有——AC 检测曾出现孤零零的耗时）
    return probePlanModels(acGateway.gateway, acToken() ?? '', models, {
      signal: signal ?? null, concurrency: probeConcurrency(),
      onProgress: (done, total) => update({ atomcode: { ...acSnapshot(), probeProgress: { done, total, concurrency: Math.min(probeConcurrency(), models.length) } } }),
    });
  }
  acLastProbeVia = 'daemon';
  const canary = '请只回复两个字符：OK，不要任何其他内容。';
  const results: Record<string, { ok: boolean, reason: 'ok' | 'rejected' | 'inconclusive', detail: string | null }> = {};
  let acDone = 0;
  // 与 OpenCode / 日日新同一套并发池口径，别让模型多时全部裸并发砸向网关。
  await runWithConcurrency(models, probeConcurrency(), async model => {
    try {
      // daemon 刚启动失败/不可用时，后续每个模型都会在这里白等一次启动超时，
      // 2 个模型也能把整轮探测拖进分钟级（登录后卡"加载中"的主因）。失败一次即整轮降级。
      // 「停止检测」：置位后未开始的模型直接跳过（AC 线）。
      if (probeStop.ac) return;
      const via2 = await acDaemonSelection(model.upstream).catch(() => null);
      if (!via2) { Object.assign(results, await probePlanModels(acGateway.gateway, acToken() ?? '', [model], { signal: signal ?? null })); return; }
      const reply = await daemonChat({
        endpoint: via2.rt.endpoint, token: via2.rt.token,
        message: buildDaemonCompletionMessage([{ role: 'user', content: canary }], []),
        provider: via2.selection,
        approvalMode: serviceSettings.atomcodeApprovalMode,
        workingDir: dataDir, timeoutMs: 45000, signal,
      });
      // 手动停止掐断的请求不算结论（保留该模型上一次判定）
      if (signal?.aborted) return;
      const parsed = parseDaemonReply(reply.content);
      const text = String(parsed.content ?? '').trim();
      const wrapped = wrappedUpstreamError(text);
      if (wrapped) { results[model.upstream] = { ok: false, reason: 'rejected', detail: wrapped }; return; }
      if (/OK/i.test(text)) { results[model.upstream] = { ok: true, reason: 'ok', detail: null }; return; }
      // 有真实回复但没按哨兵词答：模型确实路由到了，按可用对待
      results[model.upstream] = { ok: true, reason: 'ok', detail: null };
    } catch (error: any) {
      if (signal?.aborted || probeStop.ac) return;
      const message = String((error as Error).message || '');
      // 服务端明确拒绝（权益/模型名不存在）→ 拒绝；其余按网络类故障不下结论
      if (/not enabled|Invalid model|not found/i.test(message))
        results[model.upstream] = { ok: false, reason: 'rejected', detail: message.slice(0, 200) };
      else
        results[model.upstream] = { ok: false, reason: 'inconclusive', detail: message.slice(0, 200) };
    } finally { acDone += 1; onProgress?.(acDone, models.length); }
  });
  return results;
};
async function writeAtomcode(target, models) {
  const endpoint = models.length && !acBridge ? '' : `${acBridge?.endpoint || ''}/v1`;
  const bridgeKey = acBridge?.key || '';
  if (models.length && !acBridge) throw new Error('AtomCode 转发口未启动，请重启服务后重试');
  if (target === 'dsh')
    return syncDshProvider(dshProfiles, models, endpoint, bridgeKey, {
      allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-atomcode`, displayName: '墨桥 · AtomCode', ...acClient,
    });
  if (target === 'mofang') {
    mofangInfo = await describeMofang(mofangOptions());
    const { file } = await resolveMofangConfig(mofangOptions());
    return syncMofangProvider(models, endpoint, bridgeKey, {
      file, allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-atomcode`,
      owner: SOURCE_OWNERS.atomcode, name: '墨桥 · AtomCode', ...acClient,
    });
  }
  if (target === 'qoder') {
    const { file } = await resolveQoderConfig(qoderOptions());
    return syncQoderProviders(models, endpoint, bridgeKey, {
      file, allowEmpty: true, source: 'atomcode', owner: SOURCE_OWNERS.atomcode, ...acClient,
    });
  }
  if (target === 'trae') {
    // Trae 引导式接入：ak 加密问题导致直写条目界面不可见，改为引导手动添加。
    if (models.length) return { changed: false, count: 0, skipped: true, target: 'trae', message: 'Trae 采用引导式接入：请按页面的填写参数在 Trae 里手动添加模型' };
    const { file } = await resolveTraeState(traeOptions());
    return syncTraeModels([], '', '', { file, allowEmpty: true, owner: SOURCE_OWNERS.atomcode });
  }
  if (!modelsFile) throw new Error('未找到有效的 WorkBuddy 配置，请先导入并选择 models.json');
  return syncModels(modelsFile, models, `${endpoint}/chat/completions`, bridgeKey, {
    allowEmpty: true, requireExisting: process.platform === 'win32',
    owner: SOURCE_OWNERS.atomcode, clientId: model => model.id,
  });
}
async function acImport() {
  return queueConfigWrite(async () => {
    // 四条线统一门禁：必须检测通过（ok）才写入；未检测 / 检测不可用一律拦。
    const chosen = acWritableModels();
    const active = state.target || 'workbuddy';
    if (!chosen.length && acSelection.length) {
      return { changed: false, count: 0, target: active, blocked: acSelection.length, message: '勾选的模型尚未检测或检测未通过，请先检测后再写入' };
    }
    const result = await writeAtomcode(active, chosen);
    update({ atomcode: acSnapshot() });
    return { ...result, target: active, blocked: acSelection.length - chosen.length };
  });
}
async function acRemove() {
  return queueConfigWrite(async () => {
    const active = state.target || 'workbuddy';
    const result = await writeAtomcode(active, []);
    update({ atomcode: acSnapshot() });
    return { ...result, target: active };
  });
}

// ── 日日新（SenseNova）────────────────────────────────────────────────────
// 它与 OpenCode 走的是两套完全不同的链路：OpenCode 经本机转发口，日日新直连上游。
// 但「写进哪个目标、只动自己的条目」这套规矩是一致的，所以复用同一批写入器，
// 靠 owner / providerId 区分来源，三方写同一份 models.json 也互不擦除。
const snClient = {
  // ── 命名契约（2026-11-28 用户定案，全客户端统一）──
  // id 字段 = 转发口/上游认的名字：SN 直连商汤 → 上游真名（sensenova-6.9-flash）；
  //   OC/AC 经本机转发口 → 展示名（OC · x / AC · x，转发口按它路由）。
  // name/label 字段 = 一律 `家族前缀 · 目录展示名`（SN · xxx / AC · xxx / OC · xxx）——
  //   用户在任何客户端里都能一眼认出是墨桥哪条线的模型；禁止裸名、也禁止抄 id
  //   （WorkBuddy 按 name:id 拼接显示，抄 id 会连读两遍——D-16 实锤）。
  // D-16 的正确解法是 label 用「目录展示名」而不是去掉前缀——DSH 曾为规避连读把
  // label 覆盖成纯展示名，前缀丢失（2026-11-28 用户实锤，已改回 snClient.labelOf）。
  idOf: (model: { upstream: string }) => model.upstream,
  labelOf: (model: { id: string, name?: string }) => model.name ? `SN · ${model.name}` : model.id,
};
async function snSyncState() {
  snKey = await snReadKey(dataDir);
  snBase = await snReadApiBase(dataDir);
  // Key 在就拉动态清单，失败降级静态
  if (snKey) await snRefreshDynamicModels();
  const saved = await snReadSelection(dataDir);
  const known = snChatModelsList().map(model => model.upstream);
  snSelection = (saved === null ? known : saved).filter(id => known.includes(id));
  update({ sensenova: snSnapshot() });
  return snSnapshot();
}
async function writeSensenova(target, models) {
  if (models.length && !snKey) throw new Error('请先填写日日新 API Key');
  const endpoint = snBase.apiBase;
  const credential = snKey || '';
  if (target === 'dsh')
    // SN 直连商汤:条目 name 用纯目录展示名——DSH 界面会把 name/id 一起展示,
    // 再带一层 `SN · ` 前缀就成了用户实锤的「多个名字」;防混靠 owner 标记即可。
    return syncDshProvider(dshProfiles, models, endpoint, credential, {
      allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-sensenova`, displayName: '墨桥 · 日日新',
      // 命名契约（2026-11-28 用户定案）：所有客户端的条目 label 一律带家族前缀
      // `SN · 目录展示名`（与本线 WorkBuddy/墨坊/Qoder 同款）——此前为规避「name/id 连读」
      // 把 DSH 的 label 覆盖成纯展示名，前缀丢失（用户实锤：DSH 下拉里日日新模型没有 SN·）。
      // 连读的正确解法是 label 用「展示名」而非「抄 id」——见 snClient.labelOf 注释。
      ...snClient,
    });
  if (target === 'mofang') {
    mofangInfo = await describeMofang(mofangOptions());
    const { file } = await resolveMofangConfig(mofangOptions());
    return syncMofangProvider(models, endpoint, credential, {
      file, allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-sensenova`,
      owner: SOURCE_OWNERS.sensenova, name: '墨桥 · 日日新', ...snClient,
    });
  }
  if (target === 'qoder') {
    const { file } = await resolveQoderConfig(qoderOptions());
    return syncQoderProviders(models, endpoint, credential, {
      file, allowEmpty: true, source: 'sensenova', owner: SOURCE_OWNERS.sensenova, ...snClient,
    });
  }
  if (target === 'trae') {
    // Trae 引导式接入：ak 加密问题导致直写条目界面不可见，改为引导手动添加。
    if (models.length) return { changed: false, count: 0, skipped: true, target: 'trae', message: 'Trae 采用引导式接入：请按页面的填写参数在 Trae 里手动添加模型' };
    const { file } = await resolveTraeState(traeOptions());
    return syncTraeModels([], '', '', { file, allowEmpty: true, owner: SOURCE_OWNERS.sensenova });
  }
  if (!modelsFile) throw new Error('未找到有效的 WorkBuddy 配置，请先导入并选择 models.json');
  // WorkBuddy 是平铺清单且没有转发口：id 必须是上游真名，否则上游直接 404
  // （2026-11-18 的线上事故：写入的是 `SN · xxx` 展示名，上游回 model is not found）。
  // name 写展示名（SN · 展示名），WorkBuddy 的模型列表里好认——注意别抄 id：
  // WorkBuddy 按「name:id」拼接显示，name 里再带一遍上游名就连读两遍（用户反馈太长）。
  return syncModels(modelsFile, models, `${endpoint}/chat/completions`, credential, {
    allowEmpty: true, requireExisting: process.platform === 'win32',
    owner: SOURCE_OWNERS.sensenova, clientId: model => model.upstream, labelOf: snClient.labelOf,
  });
}
async function snImport() {
  if (!snKey) throw new Error('请先填写日日新 API Key');
  return queueConfigWrite(async () => {
    // 四条线统一门禁：必须检测通过（ok）才写入；未检测 / 检测不可用一律拦。
    const chosen = snWritableModels();
    if (!chosen.length && snSelection.length) {
      const probed = snSelection.some(id => snProbeResults[id]);
      return { changed: false, count: 0, target: state.target || 'workbuddy', blocked: snSelection.length, message: probed ? '勾选的模型检测均未通过，请重新检测后再写入' : '勾选的模型尚未检测，请先检测后再写入' };
    }
    const active = state.target || 'workbuddy';
    const result = await writeSensenova(active, chosen);
    snLastWrite = { time: new Date().toISOString(), target: active, count: result.count ?? chosen.length, changed: result.changed !== false };
    update({ sensenova: snSnapshot() });
    return { ...result, target: active };
  });
}
async function snRemove() {
  return queueConfigWrite(async () => {
    const active = state.target || 'workbuddy';
    const result = await writeSensenova(active, []);
    if (result.changed !== false) snLastWrite = null;
    update({ sensenova: snSnapshot() });
    return { ...result, target: active };
  });
}

// ── Agnes AI ─────────────────────────────────────────────────────────────
// 与日日新同构：OpenAI 兼容 + 上游 /v1/models + 客户端直连上游，无本机转发口。
// 命名契约与 SN 一致：id = 上游真名（agnes-3.0-flash）；label = `AG · 目录展示名`。
const agClient = {
  idOf: (model: { upstream: string }) => model.upstream,
  labelOf: (model: { id: string, name?: string }) => model.name ? `AG · ${model.name}` : model.id,
};
async function agSyncState() {
  agKey = await agReadKey(dataDir);
  agBase = await agReadApiBase(dataDir);
  if (agKey) await agRefreshDynamicModels();
  const saved = await agReadSelection(dataDir);
  // 模型类型不限制：勾选里可以含图像/视频/系统一，过滤时用全量清单而不是 chat 清单。
  // 默认勾选仍只给文本模型（不把视频/图像一上来全勾上）。
  const known = agModelsList().map(model => model.upstream);
  const defaults = agChatModelsList().map(model => model.upstream);
  agSelection = (saved === null ? defaults : saved).filter(id => known.includes(id));
  update({ agnes: agSnapshot() });
  return agSnapshot();
}
async function writeAgnes(target, models) {
  if (models.length && !agKey) throw new Error('请先填写 Agnes API Key');
  const endpoint = agBase.apiBase;
  const credential = agKey || '';
  if (target === 'dsh')
    return syncDshProvider(dshProfiles, models, endpoint, credential, {
      allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-agnes`, displayName: '墨桥 · Agnes',
      ...agClient,
    });
  if (target === 'mofang') {
    mofangInfo = await describeMofang(mofangOptions());
    const { file } = await resolveMofangConfig(mofangOptions());
    return syncMofangProvider(models, endpoint, credential, {
      file, allowEmpty: true, providerId: `${KERNEL_OWNER.mobridge}-agnes`,
      owner: SOURCE_OWNERS.agnes, name: '墨桥 · Agnes', ...agClient,
    });
  }
  if (target === 'qoder') {
    const { file } = await resolveQoderConfig(qoderOptions());
    return syncQoderProviders(models, endpoint, credential, {
      file, allowEmpty: true, source: 'agnes', owner: SOURCE_OWNERS.agnes, ...agClient,
    });
  }
  if (target === 'trae') {
    // Trae 引导式接入：与 SN 同一口径，直写条目界面不可见，改引导手动添加。
    if (models.length) return { changed: false, count: 0, skipped: true, target: 'trae', message: 'Trae 采用引导式接入：请按页面的填写参数在 Trae 里手动添加模型' };
    const { file } = await resolveTraeState(traeOptions());
    return syncTraeModels([], '', '', { file, allowEmpty: true, owner: SOURCE_OWNERS.agnes });
  }
  if (!modelsFile) throw new Error('未找到有效的 WorkBuddy 配置，请先导入并选择 models.json');
  // WorkBuddy 平铺清单：id 必须是上游真名（agnes-3.0-flash），name 用 `AG · 展示名`。
  return syncModels(modelsFile, models, `${endpoint}/chat/completions`, credential, {
    allowEmpty: true, requireExisting: process.platform === 'win32',
    owner: SOURCE_OWNERS.agnes, clientId: model => model.upstream, labelOf: agClient.labelOf,
  });
}
async function agImport() {
  if (!agKey) throw new Error('请先填写 Agnes API Key');
  return queueConfigWrite(async () => {
    // 四条线统一门禁：必须检测通过（ok）才写入；未检测 / 检测不可用一律拦。
    const chosen = agWritableModels();
    if (!chosen.length && agSelection.length) {
      const probed = agSelection.some(id => agProbeResults[id]);
      return { changed: false, count: 0, target: state.target || 'workbuddy', blocked: agSelection.length, message: probed ? '勾选的模型检测均未通过，请重新检测后再写入' : '勾选的模型尚未检测，请先检测后再写入' };
    }
    const active = state.target || 'workbuddy';
    const result = await writeAgnes(active, chosen);
    agLastWrite = { time: new Date().toISOString(), target: active, count: result.count ?? chosen.length, changed: result.changed !== false };
    update({ agnes: agSnapshot() });
    return { ...result, target: active };
  });
}
async function agRemove() {
  return queueConfigWrite(async () => {
    const active = state.target || 'workbuddy';
    const result = await writeAgnes(active, []);
    if (result.changed !== false) agLastWrite = null;
    update({ agnes: agSnapshot() });
    return { ...result, target: active };
  });
}
async function agValidateAction() {
  if (!agKey) throw new Error('尚未配置 API Key，请先填写');
  const scope = beginProbeScope();
  await agRefreshDynamicModels(scope.signal);
  update({ agnes: agSnapshot() });
  const result = await agValidate(agKey, { baseUrl: agBase.apiBase, preferred: AG_PROBE_MODEL, timeoutMs: serviceSettings.sensenovaTimeoutMs, signal: scope.signal });
  agValidation = { ...result, time: new Date().toISOString() };
  try {
    if (result.ok) { probeStop.ag = false; const agTotal = agModelsList().length; agProbeResults = await agProbeAll(agKey, agModelsList(), { baseUrl: agBase.apiBase, timeoutMs: serviceSettings.sensenovaTimeoutMs, concurrency: probeConcurrency(), shouldStop: () => probeStop.ag, signal: scope.signal, onProgress: (done, total) => { agProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ agnes: agSnapshot() }); } }); agProbeProgress = { done: agTotal, total: agTotal, concurrency: probeConcurrency() }; update({ agnes: agSnapshot() }); }
  } finally { activeProbeScopes.delete(scope); }
  const agTotal = agModelsList().length;
  agProbeProgress = { done: agTotal, total: agTotal, concurrency: probeConcurrency() };
  update({ agnes: agSnapshot() });
  return { ...result, available: Object.values(agProbeResults).filter((item: any) => item?.ok === true).length };
}
async function agProbeAction(only) {
  if (!agKey) throw new Error('尚未配置 API Key，请先填写');
  const ids = Array.isArray(only) && only.length ? only : null;
  const scope = beginProbeScope();
  await agRefreshDynamicModels(scope.signal);
  update({ agnes: agSnapshot() });
  try {
    probeStop.ag = false;
    agProbeResults = { ...agProbeResults, ...await agProbeAll(agKey, agModelsList(), { baseUrl: agBase.apiBase, only: ids, timeoutMs: serviceSettings.sensenovaTimeoutMs, concurrency: probeConcurrency(), shouldStop: () => probeStop.ag, signal: scope.signal, onProgress: (done, total) => { agProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ agnes: agSnapshot() }); } }) };
  } finally { activeProbeScopes.delete(scope); }
  // 进度分母跟随本轮实际检测的目标数：检测选中 = 勾选数，检测全部 = 全量。
  const agTotal = ids ? ids.length : agModelsList().length;
  agProbeProgress = { done: agTotal, total: agTotal, concurrency: probeConcurrency() };
  update({ agnes: agSnapshot() });
  return { available: Object.values(agProbeResults).filter((item: any) => item?.ok === true).length };
}
async function snValidateAction() {
  if (!snKey) throw new Error('尚未配置 API Key，请先填写');
  const scope = beginProbeScope();
  // 先拉动态模型清单，再鉴权 + 探测——确保模型列表是最新的
  await snRefreshDynamicModels(scope.signal);
  update({ sensenova: snSnapshot() });
  const result = await snValidate(snKey, { baseUrl: snBase.apiBase, preferred: SN_PROBE_MODEL, timeoutMs: serviceSettings.sensenovaTimeoutMs, signal: scope.signal });
  snValidation = { ...result, time: new Date().toISOString() };
  // 鉴权通过就把每个模型都真跑一遍：账号能连不等于每个模型都可用。
  try {
    if (result.ok) { probeStop.sn = false; const snTotal = snModelsList().length; snProbeResults = await snProbeAll(snKey, snModelsList(), { baseUrl: snBase.apiBase, timeoutMs: serviceSettings.sensenovaTimeoutMs, concurrency: probeConcurrency(), shouldStop: () => probeStop.sn, signal: scope.signal, onProgress: (done, total) => { snProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ sensenova: snSnapshot() }); } }); snProbeProgress = { done: snTotal, total: snTotal, concurrency: probeConcurrency() }; update({ sensenova: snSnapshot() }); }
  } finally { activeProbeScopes.delete(scope); }
  // snSnapshot() 现在含 probeProgress，末尾 update 不再丢失
  const snTotal = snModelsList().length;
  snProbeProgress = { done: snTotal, total: snTotal, concurrency: probeConcurrency() };
  update({ sensenova: snSnapshot() });
  return { ...result, available: Object.values(snProbeResults).filter((item: any) => item?.ok === true).length };
}
async function snProbeAction(only) {
  if (!snKey) throw new Error('尚未配置 API Key，请先填写');
  const ids = Array.isArray(only) && only.length ? only : null;
  const scope = beginProbeScope();
  // 探测前先拉动态模型清单（确保清单是最新的）
  await snRefreshDynamicModels(scope.signal);
  update({ sensenova: snSnapshot() });
  try {
    probeStop.sn = false;
    snProbeResults = { ...snProbeResults, ...await snProbeAll(snKey, snModelsList(), { baseUrl: snBase.apiBase, only: ids, timeoutMs: serviceSettings.sensenovaTimeoutMs, concurrency: probeConcurrency(), shouldStop: () => probeStop.sn, signal: scope.signal, onProgress: (done, total) => { snProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ sensenova: snSnapshot() }); } }) };
  } finally { activeProbeScopes.delete(scope); }
  // snSnapshot() 现在含 probeProgress，末尾 update 不再丢失
  // 进度分母跟随本轮实际检测的目标数：检测选中 = 勾选数，检测全部 = 全量。
  const snTotal = ids ? ids.length : snModelsList().length;
  snProbeProgress = { done: snTotal, total: snTotal, concurrency: probeConcurrency() };
  update({ sensenova: snSnapshot() });
  return { available: Object.values(snProbeResults).filter((item: any) => item?.ok === true).length };
}

// 写入门禁（四条线统一）：必须检测通过（ok）才允许写入，未检测 / 检测不可用一律拦。
// 不按模型类型过滤——视频 / 图片 / 文字都可以，以探测结论为准。
const snWritableModels = () => snModelsList().filter(m => snSelection.includes(m.upstream) && snProbeResults[m.upstream]?.ok === true);
const agWritableModels = () => agModelsList().filter(m => agSelection.includes(m.upstream) && agProbeResults[m.upstream]?.ok === true);
const acWritableModels = () => acModels().filter(m => acSelection.includes(m.upstream) && acModelProbe[m.upstream]?.reason === 'ok');

// 切换写入目标：旧目标先摘掉自己的条目（否则两处都会指向这个本机转发口，
// 关掉 MoBridge 后留下两份死配置），再持久化选择、立刻把当前勾选写进新目标。
async function setTarget(next) {
  if (!['workbuddy', 'dsh', 'mofang', 'qoder', 'trae'].includes(next)) throw new Error('无效的写入目标');
  // 后台检测在跑时也允许切目标：一整轮探测最坏要几分钟（60s × 12 个模型 / 并发 3），
  // 让用户在这期间点不动「写入目标」没有任何道理。
  // 并发安全靠两点保证：① 所有写入都排在 syncWrites 这条串行队列上；
  // ② 先把内存里的目标切过去，再清理旧目标——这样清理期间排进来的写入会落到新目标，
  //    而不会在清理之后又把条目写回旧目标。
  if (stopping || refreshing || configSearch || state.phase !== 'ready') throw new Error('请等待读取和检测完成');
  if (state.target === next) return { target: next, changed: false, count: 0 };
  dshProfiles = await listDshProfiles(dshHome);
  if (next === 'dsh' && !dshProfiles.length) throw new Error('未检测到 DSH 配置；请先启动一次 DeepSeek Harness（~/.dsh/profiles）');
  if (next === 'mofang') {
    mofangInfo = await describeMofang(mofangOptions());
    if (!mofangInfo.exists) throw new Error('未检测到墨坊配置；请先启动一次墨坊（~/.mofang/config.json）');
  }
  if (next === 'qoder') {
    qoderInfo = await describeQoder(qoderOptions());
    if (!qoderInfo.exists) throw new Error('未检测到 Qoder 设置；请先启动一次 Qoder（~/.qoder-cn/settings.json）');
  }
  if (next === 'trae') {
    traeInfo = await describeTrae(traeOptions());
    if (!traeInfo.exists) throw new Error('未检测到 Trae 数据库；请先启动一次 Trae CN（%APPDATA%/Trae CN）');
    // 切换不再写入（Trae 已改引导式接入），运行中也能切：清理残留时 syncTraeModels 会自行拦。
  }
  // 迁移与普通写入共用串行队列；失败时恢复新旧目标的原始字节和设置。
  return queueConfigWrite(async () => {
    const previous = (state.target || 'workbuddy') as TargetKey;
    if (previous === next) return { target: next, changed: false, count: 0 };
    const previousFiles = await snapshotTarget(previous);
    const nextFiles = await snapshotTarget(next);
    if (nextFiles.some(nextFile => previousFiles.some(previousFile => sameConfigFile(previousFile.file, nextFile.file))))
      throw new Error('新旧写入目标指向同一配置文件，无法安全迁移');
    const previousSettings = await snapshotFiles([settingsFile]);
    const runtimeSnapshot = { settings, mofangInfo, qoderInfo, traeInfo };
    state = { ...state, target: next };
    try {
      let sync = null;
      if (serviceSettings.migrateOnTargetSwitch) {
        // 门禁拦下的来源（勾选了但未检测/检测未通过）：不迁移、也不清旧目标，避免两边都没条目。
        const blocked = [];
        if (snSelection.length && !snWritableModels().length) blocked.push('sensenova');
        if (agSelection.length && !agWritableModels().length) blocked.push('agnes');
        if (acSelection.length && !acWritableModels().length) blocked.push('atomcode');
        // 先确保新目标各线都可写，再清理旧目标；任一步失败都整体回滚。
        sync = await writeAllSources(next, false, blocked);
        if (previous !== 'trae' || traeInfo.owned) await writeAllSources(previous, true, blocked);
        const updated = { ...settings, target: next };
        await atomicWrite(settingsFile, JSON.stringify(updated));
        settings = updated;
      } else {
        const updated = { ...settings, target: next };
        await atomicWrite(settingsFile, JSON.stringify(updated));
        settings = updated;
      }
      mofangInfo = await describeMofang(mofangOptions());
      qoderInfo = await describeQoder(qoderOptions());
      traeInfo = await describeTrae(traeOptions());
      update({ target: next, dsh: dshAttachment(), mofang: mofangAttachment(), qoder: qoderAttachment(), trae: traeAttachment() });
      await refreshTargets();
      if (sync) return { ...sync, target: next, changed: true, migrated: true, count: Object.values(sync).reduce((sum, result: any) => sum + (result.count || 0), 0) };
      return { target: next, changed: true, count: 0, migrated: false };
    } catch (error: any) {
      state = { ...state, target: previous };
      settings = runtimeSnapshot.settings;
      ({ mofangInfo, qoderInfo, traeInfo } = runtimeSnapshot);
      update({ dsh: dshAttachment(), mofang: mofangAttachment(), qoder: qoderAttachment(), trae: traeAttachment() });
      try { await restoreFiles([...nextFiles, ...previousFiles, ...previousSettings]); }
      catch (rollbackError: any) { throw new Error(`${error.message}；${rollbackError.message}`); }
      throw new Error('迁移失败，已恢复原配置：' + error.message);
    }
  });
}

// ── 设置 ─────────────────────────────────────────────────────────────────
// 面板只发改动的那几个字段，这里合并进整份 settings.json 再统一落盘：
// 一次只调超时的请求不该把 target / excludedModels 一起抹掉。
// 不拦"检测中"——超时和并发都是每次取用现读，下一轮自然按新值走。
async function saveSettings(patch) {
  const picked = pickKnownKeys(patch);
  // 路径项不进 normalizeSettings（那是数值/布尔旋钮的归一器），单独取值、校验、落盘。
  const pathPicked = pickPathPatch(patch);
  if (!Object.keys(picked).length && !Object.keys(pathPicked).length) throw new Error('没有可保存的设置项');

  // 只处理「真的变了」的路径；逐个校验，找不到就直接报错，绝不静默回退到默认目录。
  const changedTargets: TargetKey[] = [];
  for (const [key, value] of Object.entries(pathPicked) as Array<[PathKey, string | null]>) {
    const before = (settings[key] as string | undefined) || null;
    if ((value || null) === before) continue;
    if (value) await validateTargetPath(PATH_TARGET[key], value);
    changedTargets.push(PATH_TARGET[key]);
  }

  const next = normalizeSettings({ ...serviceSettings, ...picked });
  const merged = { ...settings, ...next };
  for (const [key, value] of Object.entries(pathPicked) as Array<[PathKey, string | null]>) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }

  // 路径迁移是事务：先写新位置、再清旧位置；任一步失败都恢复文件、设置和内存路径。
  return queueConfigWrite(async () => {
    const runtimeSnapshot = { modelsFile, dshHome, dshProfiles, mofangInfo, qoderInfo, traeInfo };
    const oldSettings = settings;
    const oldServiceSettings = serviceSettings;
    const oldByTarget = new Map(await Promise.all(changedTargets.map(async target => [target, await snapshotTarget(target)] as const)));
    const newByTarget = new Map(await Promise.all(changedTargets.map(async target => [target, await snapshotTarget(target, merged)] as const)));
    const oldFiles = [...oldByTarget.values()].flat();
    const newFiles = [...newByTarget.values()].flat();
    const migratingTargets = changedTargets.filter(target => {
      const before = oldByTarget.get(target) || [];
      const after = newByTarget.get(target) || [];
      return !(before.length === after.length && before.every(file => after.some(nextFile => sameConfigFile(file.file, nextFile.file))));
    });
    if (migratingTargets.length && newFiles.some(newFile => oldFiles.some(oldFile => sameConfigFile(oldFile.file, newFile.file))))
      throw new Error('新旧配置路径指向同一文件，无法安全迁移');
    const oldSettingsFile = await snapshotFiles([settingsFile]);
    try {
      if (migratingTargets.length) {
        await cleanupOldPaths(migratingTargets);
        await applyTargetPaths(merged);
        if (migratingTargets.includes((state.target || 'workbuddy') as TargetKey)) await writeAllSources((state.target || 'workbuddy') as TargetKey);
      } else if (changedTargets.length) {
        await applyTargetPaths(merged);
      }
      await atomicWrite(settingsFile, JSON.stringify(merged));
    } catch (error: any) {
      ({ modelsFile, dshHome, dshProfiles, mofangInfo, qoderInfo, traeInfo } = runtimeSnapshot);
      settings = oldSettings;
      serviceSettings = oldServiceSettings;
      update({ modelsFile, dsh: dshAttachment(), mofang: mofangAttachment(), qoder: qoderAttachment(), trae: traeAttachment() });
      try { await restoreFiles([...newFiles, ...oldFiles, ...oldSettingsFile]); }
      catch (rollbackError: any) { throw new Error(`${error.message}；${rollbackError.message}`); }
      throw new Error('路径迁移失败，已恢复原配置：' + error.message);
    }
    probeCache.configure({
      okTtlMinutes: next.probeCacheMinutes,
      transientTtlMinutes: next.transientTtlMinutes,
      rejectTtlMinutes: next.rejectTtlMinutes,
    });
    serviceSettings = next;
    settings = merged;
    const targetPaths = await describeTargetPaths();
    update({ settings: next, targetPaths });
    if (changedTargets.length) await refreshTargets();
    log.write(`${new Date().toISOString()} 设置已更新：${JSON.stringify({ ...picked, ...pathPicked })}\n`);
    return { settings: next, targetPaths, changedTargets: changedTargets.map(t => TARGET_LABEL[t]) };
  });
}

// 清空判定缓存：只丢"结论"，不动当前这一轮的检测结果（那是刚量出来的事实）。
async function clearProbeCache() {
  if (probing) throw new Error('检测进行中，请等这一轮结束后再清空判定缓存');
  const removed = await probeCache.clear();
  update({ cacheEntries: 0 });
  log.write(`${new Date().toISOString()} 判定缓存已清空（${removed} 条）\n`);
  return { removed, cacheEntries: 0 };
}

// 收摊时每个环节都可能有"永远等不到"的情况：探测里的上游连接、运行时子进程、
// 半截的磁盘写入。给它们各自一个上限，超时就往下走——退出这件事不能无限期挂着，
// 主进程那边等不到就会强杀，结果一样只是更难看。
const settle = (work, ms) => Promise.race([
  Promise.resolve(work).catch(() => {}),
  new Promise(resolve => setTimeout(resolve, ms)),
]);

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  await settle(familyRegistry?.stop(), 1500);
  probeAbort.abort();
  (server as any)?.abortAll?.(); server?.closeAllConnections();
  server?.removeAllListeners('request');
  // 收摊期间进来的请求直接 503，而不是挂在半死的服务上。
  server?.on('request', (_req, res) => { res.writeHead(503); res.end(); });
  // 退出时**不动**客户端的配置文件。
  // 早先这里会 syncPublished([]) 把条目摘掉，那是把"退出"当成了"移除"：
  // 用户点一下窗口的 ×，客户端里刚配好的模型就集体消失，属于没有任何提示的数据副作用。
  // 摘条目只应该由「移除配置」这个显式动作触发（server 的 /admin/remove）。
  try { acBridge?.close(); } catch { /* 已关闭 */ }
  try { acDaemon?.stop(); } catch { /* 已退出 */ }
  if (code === 0) update({ phase: 'stopped', message: '已停止' });
  await settle(runtime?.stop(), 2500);
  await settle(refreshing, 1500);
  await settle(probeTask, 2000);
  await settle(syncWrites, 2000);
  await settle(probeCache.flush(), 1500);
  await settle(statusWrites, 1500);
  log.end(); await fs.unlink(lockFile).catch(() => {});
  server?.close();
  process.exit(code);
}
// 被 Electron 强杀时也要有机会收摊：IPC 断开与会话结束都当作退出信号。
process.on('message', message => { if (message === 'shutdown') shutdown(); });
process.on('disconnect', () => shutdown());
process.on('SIGTERM', () => shutdown()); process.on('SIGINT', () => shutdown());
process.on('uncaughtException', e => { update({ phase: 'error', message: e.message }); shutdown(1); });
process.on('unhandledRejection', (e: any) => { update({ phase: 'error', message: String(e?.message || e) }); shutdown(1); });
try {
  update({ phase: 'starting', bootStep: 'service' }); // 启动页真实步骤：后台服务进程已拉起
  const cached = await probeCache.load();
  update({ bootStep: 'config' }); // 本地配置与判定缓存已加载
  // 冷启动（缓存里一条新鲜判定都没有）先清一次：上一次异常退出可能把自己的条目留在了配置里。
  // 热启动跳过这一步——下面用到缓存判定之后会立刻把同一份清单写回去，先清后写只会平白多两次备份。
  if (!cached) await syncPublished([]);
  let startupProxyEnv;
  try { startupProxyEnv = await systemProxyEnvironment(state.useSystemProxy); }
  catch (error: any) {
    // 全新安装默认跟随系统代理，但一台根本没配手动代理的机器也必须能下载。
    // 明确保存过"开"的用户例外：那是用户的选择，出错就该报出来。
    if (settings.useSystemProxy === true) throw error;
    startupProxyEnv = await systemProxyEnvironment(false);
    update({ useSystemProxy: false });
    log.write(`${new Date().toISOString()} 未检测到可用的系统代理，首次下载改为直连：${error.message}\n`);
  }
  // OpenCode 运行时按需准备：boot 只做本地探测（毫秒级、不打网络、不下载）。
  // 缺失时不阻塞启动——日日新 / AtomCode / 配置写入照常可用，OpenCode 相关动作
  // 触发 ensureRuntime 时才真正下载（进度经 state.message 展示）。
  try {
    binary = await findRuntime(dataDir, message => update({ message }), { ...runtimeFindOptions(), autoInstall: false });
  } catch (error: any) {
    binary = null;
    log.write(`${new Date().toISOString()} OpenCode 运行时未就绪，启动跳过（${error.message}）；用到时按需准备\n`);
  }
  server = createServer({ server, key, selectModel, backend: { complete: (...args) => runtime.backend.complete(...args) }, getModels: publishedModels,
    // OpenCode 相关动作先按需准备运行时：boot 缺运行时不阻塞，第一次用到时再下载。
    refresh: async () => { await ensureRuntime(); return readModels() },
    probe: async (modelID, reveal, autoImport, opts) => { await ensureRuntime(); return startProbes(modelID, reveal, autoImport, opts) },
    findConfig: async (...args) => { await ensureRuntime(); return findConfig(...args) },
    importModels, removeImported, removeAllWrites, setSystemProxy, setTarget,
    probeAllLines, writeAllTargets,
    inspectTargets: async () => { await refreshTargets(); return state.targets },
    saveSettings, autoLocatePath, clearCache: clearProbeCache,
    sensenova: {
      saveKey: async value => { const keyMask = await snSaveKey(dataDir, value); snValidation = null; snProbeResults = {}; await snSyncState(); return { keyMask } },
      clearKey: async () => { const removed = await snClearKey(dataDir); snValidation = null; snProbeResults = {}; snLastWrite = null; await snSyncState(); return { removed } },
      saveBase: async value => { const saved = await snSaveApiBase(dataDir, value); snValidation = null; snProbeResults = {}; await snSyncState(); return saved },
      resetBase: async () => { const saved = await snSaveApiBase(dataDir, ''); snValidation = null; snProbeResults = {}; await snSyncState(); return saved },
      validate: snValidateAction,
      probe: snProbeAction,
      selection: async value => { await snSaveSelection(dataDir, value?.ids); await snSyncState(); return { selection: snSelection, excluded: snChatModelsList().map(m => m.upstream).filter(id => !snSelection.includes(id)) } },
      import: snImport,
      remove: snRemove,
    },
    agnes: {
      saveKey: async value => { const keyMask = await agSaveKey(dataDir, value); agValidation = null; agProbeResults = {}; await agSyncState(); return { keyMask } },
      clearKey: async () => { const removed = await agClearKey(dataDir); agValidation = null; agProbeResults = {}; agLastWrite = null; agDynamicModels = null; await agSyncState(); return { removed } },
      saveBase: async value => { const saved = await agSaveApiBase(dataDir, value); agValidation = null; agProbeResults = {}; await agSyncState(); return saved },
      resetBase: async () => { const saved = await agSaveApiBase(dataDir, ''); agValidation = null; agProbeResults = {}; await agSyncState(); return saved },
      validate: agValidateAction,
      probe: agProbeAction,
      selection: async value => { await agSaveSelection(dataDir, value?.ids); await agSyncState(); return { selection: agSelection, excluded: agModelsList().map(m => m.upstream).filter(id => !agSelection.includes(id)) } },
      import: agImport,
      remove: agRemove,
    },
    atomcode: {
      detect: async () => { await acSyncState(); return acSnapshot() },
      install: async () => {
        const result = await runInstall();
        await acSyncState();
        return { ...result, ...acSnapshot() };
      },
      login: async () => {
        const found = acFound.installed ? { path: acFound.path } : await detectAtomcode();
        if (!found.path) return { ok: false, code: null, terminal: null, output: '未找到 atomcode，请先安装', ...acSnapshot() };
        // 浏览器 OAuth 必须有 TTY 才进得去：弹一个可见终端窗口让用户自己跑 `atomcode login`，
        // 这里只盯着 auth.toml 等结果。终端弹不出来（精简系统/非 Windows）才退回无头直跑。
        const before = await readAuth();
        acLoginSkip = false;
        const opened = await openLoginTerminal(found.path);
        const result = opened.ok
          ? await acWaitForLogin(before)
          : await runLogin(found.path);
        await acSyncState();
        // 登录结果先上屏：目录刷新与可用性探测还要跑一会（有 90s 兜底），
        // 不能让用户在终端里明明登录成功了、页面却一直干等。
        update({ atomcode: acSnapshot(), message: result.ok ? 'AtomCode 登录成功，正在刷新目录与可用性…' : 'AtomCode 登录未完成' });
        acClearCache();
        await acRefreshCatalog(true);
        return { ...result, terminal: opened.ok ? opened.terminal : null, ...acSnapshot() };
      },
      refresh: async () => { acClearCache(); await acRefreshCatalog(true); return acSnapshot() },
      // 单模型重测：只重跑勾选的那几个（省额度），结论并入 30 分钟缓存表。
      probe: async (ids) => {
        probeStop.ac = false;
        const wanted = Array.isArray(ids) && ids.length
          ? acModels().filter(model => ids.includes(model.upstream) || ids.includes(model.id))
          : acModels();
        if (!wanted.length) return acSnapshot();
        const r = await startAcProbe(wanted, (done, total) => { acProbeProgress = { done, total, concurrency: probeConcurrency() }; update({ atomcode: acSnapshot() }); });
        acModelProbe = { ...acModelProbe, ...r };
        if (Object.keys(r).length) acProbedAt = Date.now();
        update({ atomcode: acSnapshot() });
        return acSnapshot();
      },
      'save-gateway': async value => { acGateway = await saveGateway(dataDir, value); update({ atomcode: acSnapshot() }); return acGateway },
      'reset-gateway': async () => { acGateway = await saveGateway(dataDir, ''); update({ atomcode: acSnapshot() }); return acGateway },
      selection: async value => { acSelection = await acSaveSelection(dataDir, value?.ids); update({ atomcode: acSnapshot() }); return { selection: acSelection } },
      import: acImport,
      remove: acRemove,
    },
    status: () => state, onResult: record, onActivity: noteActivity,
    // 「停止检测」：三线探测循环的统一中断开关（底部进度条上的停止按钮触发）。
    // 标志位让未开始的模型直接跳过；abort 掐断每线在跑的请求——否则要等各自超时
    // （OC 默认 300s），用户看到的就是「停止中」挂很久。
    stopProbes: () => { probeStop.oc = probeStop.sn = probeStop.ac = probeStop.ag = true; acLoginSkip = true; for (const c of activeProbeScopes) c.abort(); activeProbeScopes.clear(); return { stopped: true }; } });
  // 端口此时已由 createServer 安装真实路由；registry 只发布这个实际监听端口。
  familyRegistry = await startFamilyRegistry({
    port, dataDir, version: process.env.MOBRIDGE_VERSION || '0.2.1',
    log: message => log.write(`${new Date().toISOString()} ${message}\n`),
  });
  // AtomCode 转发口：独立端口、独立口令，错了也不影响主转发口。
  // daemon 优先/网关兜底的实现在模块级 acDaemonComplete（探测与转发共用同一条路）。
  try {
    acBridge = await startAtomcodeBridge({
      dataDir,
      port: atomcodePort,
      getState: () => ({ models: acModels(), token: acToken(), gateway: acGateway.gateway }),
      daemon: { complete: acDaemonComplete },
      // 墨镜账本（T1.4）：AtomCode 口的每次转发也记一行（渠道=atomcode，model=上游真名）。
      onCall: info => { try { ledgerHook.report({ ...info, upstream: 'atomcode' }); } catch { /* 旁路不抛 */ } },
    });
  } catch (error: any) {
    acBridge = null;
    update({ atomcode: { ...acSnapshot(), bridgeError: (error as Error).message } });
    log.write(`AtomCode 转发口启动失败：${(error as Error).message}`);
  }
  update({ phase: 'starting', bootStep: 'atomcode' }); // AtomCode 检测与目录加载
  // AC 目录后台拉取(不 await):boot 不被 AtomCode daemon 冷启动拖住——
  // acEnsureDaemon 本身是懒模式,谁先需要目录/探测/转发谁触发;完成后快照自动推送。
  void acRefreshCatalog(false).catch(() => {});
  update({ atomcode: acSnapshot() });
  // SN 动态模型清单后台拉取（不阻塞 boot）：Key 在就拉，失败降级静态清单
  if (snKey) void snRefreshDynamicModels().then(() => update({ sensenova: snSnapshot() })).catch(() => {});
  // AG 动态模型清单后台拉取（同 SN 口径）
  if (agKey) void agRefreshDynamicModels().then(() => update({ agnes: agSnapshot() })).catch(() => {});
  await refreshTargets();
  if (binary) {
    update({ bootStep: 'runtime', message: '正在启动 OpenCode 隔离模型服务' });
    runtime = attachTranslator(await startBackend(binary, dataDir, log, startupProxyEnv));
    watchRuntime(runtime);
    // 确认运行的是本产品要的专用 agent，而不是用户自己的构建 agent。
    const agents = await runtime.backend.request('/agent');
    if (!agents.some(a => a.name === 'mobridge')) throw new Error('Dedicated approval-gated agent missing');
    update({ bootStep: 'bridge', message: '转发口就绪' });
    if (serviceSettings.autoProbeOnStart) {
      // 启动自动检测(默认开):等目录就绪 + 整轮探测,boot 页等完才切主界面(原行为)。
      update({ bootStep: 'catalog' });
      await refresh();
      update({ cacheEntries: probeCache.size() });
      // 启动即整轮检测(默认开):探测只更新墨桥自己的判定与可用清单,
      // **不再自动写入客户端**——写入只由用户点「写入配置」显式触发(2026-11-18 用户定案)。
      update({ bootStep: 'probe' });
      const round = startProbes(undefined, true, false);
      if (!('completion' in round)) throw new Error(round.message || '启动探测未能开始');
      // startProbes 为面板保持“立即返回已开始”；启动页则必须等 worker、缓存与收尾全部完成。
      await round.completion;
      console.log(`MoBridge ready at ${endpoint}; ${models.length} free models; probe cache hit ${round?.reused ?? 0}, probing ${round?.probing ?? 0}`);
    } else {
      // 启动自动检测已关(用户拍板 2026-11-27):boot 只等墨桥服务,秒级切主界面;
      // 模型目录后台拉取(OpenCode 冷启动约 1 分钟),完成后补缓存判定。
      // 第二参只收 boolean(useSystemProxy)——此前误传 startupProxyEnv(env 对象),
      // 靠 restartRuntime=false 才没炸;代理环境本就只在重启运行时分支里现算。
      update({ phase: 'ready', bootStep: 'catalog', cacheEntries: probeCache.size(), message: '墨桥服务就绪；模型清单后台加载中…', changelog });
      console.log(`MoBridge ready at ${endpoint} (background catalog load)`);
      void refresh(false, state.useSystemProxy, { background: true })
        .then(() => { adoptCachedModels(models); update({ cacheEntries: probeCache.size() }); })
        .catch(() => {});
    }
  } else {
    // 无运行时也照常就绪：其余接入线（日日新 / AtomCode / 配置写入）全部可用。
    // 这里必须显式把 phase 置为 ready——if 分支靠 refresh() 置位，这条分支没有
    // refresh，漏了它 phase 就停在 starting，页面永远显示"加载中"（同事电脑实锤）。
    update({ phase: 'ready', bootStep: 'runtime', cacheEntries: probeCache.size(), message: 'OpenCode 运行时未安装：进入「OpenCode 接入」页或点「检测全部」时自动下载', changelog });
    console.log(`MoBridge ready at ${endpoint} (deferred OpenCode runtime)`);
  }
} catch (e: any) { update({ phase: 'error', message: e.message }); if (!runtime) await shutdown(1); }
