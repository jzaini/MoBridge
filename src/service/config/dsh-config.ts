import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { OWNER as KERNEL_OWNER } from '@mofamily/kernel';
import { parseDocument, isMap, isSeq } from 'yaml';
import { atomicWrite, pruneBackups } from '../sync/sync.ts';

// DSH（DeepSeek Harness）侧没有 models.json 这种“一整份模型清单”的文件：
// 模型来源是 profile 里 cordis.patch.yml 的 llm-pi-ai 插件配置。
// 它的 patch 语义是“按 id 整段替换 config”，所以必须把 provider 合并进
// 已有的那一条，绝不能追加第二条 llm-pi-ai——那会把用户的其它 provider 整段顶掉。
export const PROVIDER_ID = KERNEL_OWNER.mobridge;
export const ENTRY_ID = 'llm-pi-ai';
const ENTRY_NAME = '@deepseek-ai/dsh-llm-pi-ai';
const PATCH_HEADER = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
`;

const positive = value => Number.isInteger(value) && value > 0 ? value : null;

// dsh 的模型条目只需要“怎么连、能吃多少”：
// 上下文与输出上限取 OpenCode 目录里声明的值，没声明就用 dsh 自己的默认。
// id/name 支持按来源定制：
//   - OC 线经本机转发口(31280)——id 保持展示名(`OC · x`),转发口认;
//   - SN 线直连商汤(idOf/labelOf 来自 snClient)——id 必须是上游真名,
//     写展示名商汤直接 404 model is not found(2026-11-27 用户实锤)。
// 之前 dshModelEntry 不接收 idOf/labelOf,dshProvider 传了也被忽略——SN 直连条目
// 的 id 错写成展示名,调用必 404;name 还硬编码 OC 前缀,SN 条目显示名也错挂。
export function dshModelEntry(model: any, { idOf, labelOf }: { idOf?: (m: any) => string, labelOf?: (m: any) => string } = {}) {
  const contextWindow = positive(model.context) ?? positive(model.input) ?? 262144;
  const maxTokens = positive(model.output) ?? 32768;
  return {
    id: idOf ? idOf(model) : model.id,
    // DSH 没有“按模型关工具”的开关；只回文本的模型在名字上标出来，
    // 免得用户在 DSH 里对着一堆工具调用失败猜原因。
    name: labelOf ? labelOf(model) : `OC · ${model.name}${model.chatOnly === true ? '（仅对话）' : ''}`,
    input: model.images === true ? ['text', 'image'] : ['text'],
    contextWindow,
    maxTokens,
  };
}

export function dshProvider(models: any[], endpoint: string, key: string, { displayName = '墨桥 · OpenCode', idOf, labelOf }: { displayName?: string, idOf?: (m: any) => string, labelOf?: (m: any) => string } = {}) {
  return {
    displayName,
    api: 'openai-completions',
    baseURL: endpoint.replace(/\/+$/, ''),
    // 本机转发口要 Bearer 口令；dsh 认这里的 Authorization 头，
    // 这样口令只留在这份我们自己维护的配置里，不碰 ~/.dsh/.credentials.yaml。
    headers: { Authorization: `Bearer ${key}` },
    models: models.map(model => dshModelEntry(model, { idOf, labelOf })),
  };
}

export function locateDshHome(options: { env?: Record<string, string | undefined>; home?: string; saved?: string | null } = {}) {
  const { env = process.env, home = os.homedir(), saved } = options;
  // 用户在设置里指定的目录优先于环境变量；两者都没有才回落 ~/.dsh。
  const configured = saved?.trim() || env.DSH_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(home, '.dsh');
}

// 只认有 package.json 的目录：profiles 下还有 node_modules 这种同名干扰项。
export async function listDshProfiles(home = locateDshHome()) {
  const directory = path.join(home, 'profiles');
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const profiles = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const directoryPath = path.join(directory, entry.name);
    const manifest = await fs.stat(path.join(directoryPath, 'package.json')).catch(() => null);
    if (!manifest?.isFile()) continue;
    profiles.push({ name: entry.name, patchFile: path.join(directoryPath, 'cordis.patch.yml') });
  }
  return profiles;
}

function entryMap(document: any): any {
  const seq = document.contents;
  if (!isSeq(seq)) return null;
  return seq.items.find(item => isMap(item) && item.get('id') === ENTRY_ID) ?? null;
}

// provider 为 null 表示“摘掉自己的条目”。只删传入 providerId 对应的键，
// 用户写的其它 provider 一律原样保留；摘完变空的容器才顺手收掉。
// 移除必须认 providerId：此前行参被忽略、写死删 mobridge，AC/SN 线条目永远
// 摘不掉（面板报“配置未改动”），共存时还会误删 OpenCode 线（2026-11-30 用户实锤）。
function removeProvider(document: any, providerId: string = PROVIDER_ID) {
  const entry = entryMap(document);
  if (!entry) return document;
  const config = entry.get('config');
  const providers = isMap(config) ? config.get('providers') : null;
  if (!isMap(providers) || !providers.has(providerId)) return document;
  providers.delete(providerId);
  if (providers.items.length === 0) config.delete('providers');
  if (isMap(config) && config.items.length === 0) entry.delete('config');
  if (entry.items.length <= 2 && !entry.has('config')) {
    const seq = document.contents;
    const index = seq.items.indexOf(entry);
    if (index >= 0) seq.items.splice(index, 1);
  }
  return document;
}

function addProvider(document: any, provider: any, providerId: string) {
  let entry = entryMap(document);
  if (!entry) {
    // `[]` 与空文档都按块状风格补：默认的流式写法（`[ { … } ]`）人能读但没人愿意维护。
    if (!isSeq(document.contents)) document.contents = document.createNode([], { flow: false });
    else if (document.contents.items.length === 0) document.contents.flow = false;
    entry = document.createNode({ id: ENTRY_ID, name: ENTRY_NAME, config: { providers: {} } }, { flow: false });
    document.contents.items.push(entry);
  }
  const config = isMap(entry.get('config')) ? entry.get('config') : entry.set('config', {});
  const providers = isMap(config.get('providers')) ? config.get('providers') : config.set('providers', {});
  providers.set(providerId, provider);
  return document;
}

// 纯文本进、纯文本出：解析用 yaml 的文档模型（保留注释与既有排版），
// 空文件、只有注释、`[]` 三种起步形态都能收敛到同一个结构。
export function renderPatch(text: any, provider: any, providerId: string = PROVIDER_ID) {
  const source = text?.trim() ? text : PATCH_HEADER + '[]\n';
  const document = parseDocument(source, { keepSourceTokens: true });
  if (document.errors.length) throw new Error(`DSH 配置不是可解析的 YAML：${document.errors[0].message}`);
  if (provider === null && document.contents === null) return String(source);
  if (document.contents !== null && !isSeq(document.contents))
    throw new Error('DSH 配置顶层必须是 YAML 数组；为避免覆盖现有配置，已停止写入');
  const next = provider === null ? removeProvider(document, providerId) : addProvider(document, provider, providerId);
  // 不按 80 列折行：Bearer 口令被折成两行虽然 YAML 解析等价，
  // 但人看一眼会以为配置坏了，也容易被别的工具按行处理坏。
  return next.toString({ lineWidth: 0 });
}

export function providerSummary(provider: any) {
  return provider?.models?.length ?? 0;
}

// 只读检测：这份 patch 里现在有哪些墨桥写进去的 provider。
// 页面要用它判断「移除配置」能不能点——能不能移除取决于条目在不在，而不是取决于我们写没写过。
export function ownedProviderIds(text: string | null) {
  if (!text?.trim()) return [];
  try {
    const document = parseDocument(text);
    if (document.errors.length) return [];
    const entry = entryMap(document);
    if (!entry) return [];
    const config = entry.get('config');
    const providers = isMap(config) ? config.get('providers') : null;
    if (!isMap(providers)) return [];
    return providers.items.map(item => String(item.key)).filter(id => id === PROVIDER_ID || id.startsWith(`${PROVIDER_ID}-`));
  } catch { return []; }
}

// 写入所有 DSH profile。models 为空 = 收摊，只摘自己的条目。
// 与 WorkBuddy 的 syncModels 保持同一套规矩：内容相同不写、写前备份、原子替换。
export async function syncDshProvider(profiles: any[], models: any[], endpoint: string, key: string, { allowEmpty = false, providerId = PROVIDER_ID, displayName = '墨桥 · OpenCode', idOf, labelOf }: { allowEmpty?: boolean, providerId?: string, displayName?: string, idOf?: (m: any) => string, labelOf?: (m: any) => string } = {}) {
  if (!profiles.length) throw new Error('未检测到 DSH profile；请先启动一次 DeepSeek Harness（~/.dsh/profiles）');
  if (!models.length && !allowEmpty) throw new Error('Empty model discovery; existing DSH configuration preserved');
  const provider = models.length ? dshProvider(models, endpoint, key, { displayName, idOf, labelOf }) : null;
  let changed = false;
  const touched = [];
  const written: Array<{ file: string, old: string | null, next: string }> = [];
  try {
    for (const profile of profiles) {
      const old = await fs.readFile(profile.patchFile, 'utf8').catch((error: { code?: string }) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (old === null && provider === null) continue;
      let next;
      try { next = renderPatch(old ?? '', provider, providerId); }
      catch (error) { throw new Error(`${profile.name}：${(error as Error).message}`); }
      if (next === (old ?? '')) continue;
      const current = await fs.readFile(profile.patchFile, 'utf8').catch((error: { code?: string }) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (current !== old) throw new Error(`${profile.name} 的 DSH 配置在写入过程中被修改，请重试`);
      if (old !== null) {
        const backup = `${profile.patchFile}.mobridge-${Date.now()}.bak`;
        await fs.writeFile(backup, old, { mode: 0o600, flag: 'wx' });
        await pruneBackups(profile.patchFile);
      }
      await atomicWrite(profile.patchFile, next);
      written.push({ file: profile.patchFile, old, next });
      changed = true;
      touched.push(profile.name);
    }
  } catch (error: any) {
    const rollbackErrors: string[] = [];
    for (const item of written.reverse()) {
      try {
        const current = await fs.readFile(item.file, 'utf8');
        if (current !== item.next) throw new Error('文件已被其它进程修改');
        if (item.old === null) await fs.unlink(item.file);
        else await atomicWrite(item.file, item.old);
      } catch (rollbackError: any) { rollbackErrors.push(`${path.basename(path.dirname(item.file))}：${rollbackError.message}`); }
    }
    if (rollbackErrors.length) throw new Error(`${error.message}；部分 profile 回滚失败（${rollbackErrors.join('；')}），请从同名 .bak 备份恢复`);
    throw error;
  }
  return { changed, count: providerSummary(provider), profiles: touched, target: 'dsh' };
}
