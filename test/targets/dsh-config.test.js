import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderPatch, dshProvider, dshModelEntry, syncDshProvider, listDshProfiles, ownedProviderIds, PROVIDER_ID } from '../../src/service/config/dsh-config.ts';

const PATCH = `# 用户自己的注释保留
- id: ui-settings
  name: "@deepseek-ai/dsh-client-ui-settings"
  config:
    enabled: true
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      deepseek-v4.1:
        displayName: DeepSeek V4.1
        api: openai-completions
        baseURL: https://api.deepseek.com
        models:
          - id: deepseek-flash
            name: DeepSeek V4.1 Flash
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    models: []
`;
const FREE = [{ id: 'opencode/space-bunny-free', name: 'space bunny free', images: true, context: 1048576, output: 524288, chatOnly: false }];

test('ownedProviderIds 只认精确家族 id 与连字符子命名空间', () => {
  const text = renderPatch('', dshProvider(FREE, 'http://127.0.0.1/v1', 'k'));
  const withOthers = text.replace('      mobridge:', '      mobridgeish:\n        models: []\n      mobridge:');
  assert.deepEqual(ownedProviderIds(withOthers), [PROVIDER_ID]);
});

test('写入 provider：只新增自己的块，其他 provider 与注释原样保留', () => {
  const text = renderPatch(PATCH, dshProvider(FREE, 'http://127.0.0.1:41980/v1', 'k-1'));
  assert.match(text, /# 用户自己的注释保留/);
  assert.match(text, /deepseek-v4\.1:/);
  assert.match(text, /mobridge:/);
  assert.match(text, /Authorization: Bearer k-1\n/);
  // 不能出现第二条 llm-pi-ai：patch 按 id 整段替换 config，会顶掉别的 provider。
  assert.equal(text.match(/- id: llm-pi-ai/g).length, 1);
});

test('摘除 provider 后回到原文（内容级）', () => {
  const added = renderPatch(PATCH, dshProvider(FREE, 'http://127.0.0.1:41980/v1', 'k-1'));
  const removed = renderPatch(added, null);
  assert.equal(removed, PATCH);
});

test('model 条目按目录声明换算，仅对话模型也能落地', () => {
  const entry = dshModelEntry({ id: 'opencode/x', name: 'X', images: false, context: 200000, output: 32000 });
  assert.deepEqual(entry, { id: 'opencode/x', name: 'OC · X', input: ['text'], contextWindow: 200000, maxTokens: 32000 });
  const bare = dshModelEntry({ id: 'opencode/y', name: 'Y' });
  assert.equal(bare.contextWindow, 262144);
  assert.equal(bare.maxTokens, 32768);
  assert.equal(dshModelEntry({ id: 'opencode/z', name: 'Z', chatOnly: true }).name, 'OC · Z（仅对话）');
});

// 命名契约（2026-11-28 用户定案）：直连条目 id=上游真名，label 一律带家族前缀 `SN · 目录展示名`。
// 此前 DSH 分支把 label 覆盖成纯展示名，前缀丢失（用户实锤：DSH 下拉里日日新模型没有 SN·）。
test('SN 直连写入 DSH：id=上游真名，label 带 SN · 前缀（命名契约，不许裸名也不许连读）', () => {
  const snModel = { id: 'SN · SenseNova 6.8 Flash', upstream: 'sensenova-6.8-flash', name: 'SenseNova 6.8 Flash', images: true, context: 250000 };
  const entry = dshModelEntry(snModel, { idOf: m => m.upstream, labelOf: m => `SN · ${m.name}` });
  assert.equal(entry.id, 'sensenova-6.8-flash', '真正发给商汤的报文用上游真名');
  assert.equal(entry.name, 'SN · SenseNova 6.8 Flash', '展示名带家族前缀（不许裸名）');
  assert.notEqual(entry.name, entry.id, 'name 与 id 不同串——WorkBuddy/DSH 的 name:id 展示不会连读两遍');
});

// 回归（2026-11-30）：移除必须按 providerId 摘自己的键。此前 removeProvider 写死
// mobridge，AC/SN 线移除永远报“配置未改动”；共存时点 AC 移除还会误删 OpenCode 线。
test('按 providerId 摘除 AC/SN 线条目，回到原文', () => {
  for (const id of ['mobridge-atomcode', 'mobridge-sensenova']) {
    const added = renderPatch(PATCH, dshProvider(FREE, 'http://127.0.0.1:41980/v1', 'k-1'), id);
    assert.match(added, new RegExp(id + ':'));
    assert.equal(renderPatch(added, null, id), PATCH);
    // 用别的 providerId 移除不能碰这条条目
    assert.equal(renderPatch(added, null), added);
  }
});

test('三线共存：各删各的，互不擦除', () => {
  let text = renderPatch(PATCH, dshProvider(FREE, 'http://127.0.0.1:41980/v1', 'k-1'));
  text = renderPatch(text, dshProvider(FREE, 'http://127.0.0.1:31282/v1', 'k-2'), 'mobridge-atomcode');
  text = renderPatch(text, dshProvider(FREE, 'https://token.sensenova.cn/v1', 'k-3'), 'mobridge-sensenova');
  const acRemoved = renderPatch(text, null, 'mobridge-atomcode');
  assert.equal(acRemoved.includes('mobridge-atomcode'), false);
  assert.match(acRemoved, /mobridge:/);
  assert.match(acRemoved, /mobridge-sensenova:/);
  const ocRemoved = renderPatch(acRemoved, null);
  assert.equal(ocRemoved.includes('mobridge:'), false);
  assert.match(ocRemoved, /mobridge-sensenova:/);
  assert.equal(renderPatch(ocRemoved, null, 'mobridge-sensenova'), PATCH);
});

test('syncDshProvider：AC 线空模型收摊只摘 mobridge-atomcode', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ferry-dsh-ac-'));
  const profile = path.join(home, 'profiles', 'desktop');
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(path.join(profile, 'cordis.patch.yml'), PATCH);
  await fs.writeFile(path.join(profile, 'package.json'), '{"name":"p"}');
  const profiles = await listDshProfiles(home);
  const wrote = await syncDshProvider(profiles, FREE, 'http://127.0.0.1:31282/v1', 'k-2', { allowEmpty: true, providerId: 'mobridge-atomcode', displayName: '墨桥 · AtomCode' });
  assert.equal(wrote.changed, true);
  const cleaned = await syncDshProvider(profiles, [], '', '', { allowEmpty: true, providerId: 'mobridge-atomcode' });
  assert.equal(cleaned.changed, true);
  assert.equal(await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8'), PATCH);
  await fs.rm(home, { recursive: true, force: true });
});

test('非数组顶层与注释-only 移除不破坏原文', () => {
  assert.throws(() => renderPatch('foo: bar\n', dshProvider(FREE, 'http://x', 'k')), /顶层必须是 YAML 数组/);
  assert.throws(() => renderPatch('- id: [unclosed', dshProvider(FREE, 'http://x', 'k')), /YAML/);
  assert.equal(renderPatch('# keep me\n', null), '# keep me\n');
  const added = renderPatch('# keep me\n', dshProvider(FREE, 'http://x', 'k'));
  assert.match(added, /# keep me/);
});

test('syncDshProvider：后续 profile 失败时回滚已写入 profile', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ferry-dsh-rollback-'));
  try {
    const profiles = [];
    for (const name of ['a-good', 'z-bad']) {
      const profile = path.join(home, 'profiles', name);
      await fs.mkdir(profile, { recursive: true });
      await fs.writeFile(path.join(profile, 'package.json'), '{}');
      await fs.writeFile(path.join(profile, 'cordis.patch.yml'), PATCH);
      profiles.push({ name, patchFile: path.join(profile, 'cordis.patch.yml') });
    }
    await fs.writeFile(profiles[1].patchFile, '- id: [unclosed\n');
    await assert.rejects(syncDshProvider(profiles, FREE, 'http://x', 'k'), /YAML/);
    const kept = await fs.readFile(profiles[0].patchFile, 'utf8');
    assert.equal(kept, PATCH, '回滚：失败的写入必须把已写入的 profile 恢复原状');
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('从空 patch 起步也能建出结构', () => {
  const text = renderPatch('', dshProvider(FREE, 'http://127.0.0.1:41980/v1', 'k'));
  assert.match(text, /- id: llm-pi-ai/);
  assert.match(text, /baseURL: http:\/\/127\.0\.0\.1:41980\/v1/);
  assert.equal(renderPatch(text, null).includes(PROVIDER_ID), false);
});

test('无法解析的配置直接报错而不是覆盖', () => {
  assert.throws(() => renderPatch('- id: [unclosed', dshProvider(FREE, 'http://x', 'k')), /YAML/);
});

test('syncDshProvider：写入、幂等、备份、退出清理', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ferry-dsh-'));
  const profile = path.join(home, 'profiles', 'desktop');
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(path.join(profile, 'cordis.patch.yml'), PATCH);
  await fs.writeFile(path.join(profile, 'package.json'), '{"name":"p"}');
  const profiles = await listDshProfiles(home);
  assert.deepEqual(profiles.map(p => p.name), ['desktop']);

  const first = await syncDshProvider(profiles, FREE, 'http://127.0.0.1:41980/v1', 'k-1');
  assert.equal(first.changed, true);
  assert.equal(first.count, 1);
  const backups = (await fs.readdir(profile)).filter(name => name.includes('.mobridge-') && name.endsWith('.bak'));
  assert.equal(backups.length, 1);

  const second = await syncDshProvider(profiles, FREE, 'http://127.0.0.1:41980/v1', 'k-1');
  assert.equal(second.changed, false);

  const cleaned = await syncDshProvider(profiles, [], 'http://127.0.0.1:41980/v1', 'k-1', { allowEmpty: true });
  assert.equal(cleaned.changed, true);
  const final = await fs.readFile(path.join(profile, 'cordis.patch.yml'), 'utf8');
  assert.equal(final, PATCH);
  assert.equal(final.includes(PROVIDER_ID), false);
  await fs.rm(home, { recursive: true, force: true });
});

test('非数组顶层与注释-only 移除不破坏原文', () => {
  assert.throws(() => renderPatch('foo: bar\n', dshProvider(FREE, 'http://x', 'k')), /顶层必须是 YAML 数组/);
  assert.throws(() => renderPatch('- id: [unclosed', dshProvider(FREE, 'http://x', 'k')), /YAML/);
  assert.equal(renderPatch('# keep me\n', null), '# keep me\n');
  const added = renderPatch('# keep me\n', dshProvider(FREE, 'http://x', 'k'));
  assert.match(added, /# keep me/);
});

test('listDshProfiles 跳过 node_modules 之类的非 profile 目录', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ferry-dsh-list-'));
  await fs.mkdir(path.join(home, 'profiles', 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(home, 'profiles', 'web'), { recursive: true });
  await fs.writeFile(path.join(home, 'profiles', 'web', 'package.json'), '{}');
  assert.deepEqual((await listDshProfiles(home)).map(p => p.name), ['web']);
  await fs.rm(home, { recursive: true, force: true });
});
