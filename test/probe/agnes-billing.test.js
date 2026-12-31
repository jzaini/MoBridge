import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allModels, chatModels } from '../../src/service/config/agnes.ts';
import { mergeModels, probeAll, probeByKind } from '../../src/service/domain/agnes.ts';

// 计费口径真源：官方 2026-06 起免费开放核心 Flash 系，Pro 系按量预扣。
// 2026-12-30 实测：agnes-2.5-pro 余额不足返回 403 insufficient_user_quota。

test('Agnes 静态清单：Flash 系标 free，Pro 系标 paid', () => {
  const models = allModels();
  assert.ok(models.length > 0);
  for (const m of models) assert.ok(m.billing === 'free' || m.billing === 'paid', `${m.upstream} 缺少 billing 标注`);
  const free = models.filter(m => m.billing === 'free').map(m => m.upstream);
  const paid = models.filter(m => m.billing === 'paid').map(m => m.upstream);
  assert.ok(free.includes('agnes-2.5-flash'));
  assert.ok(free.includes('agnes-3.0-flash'));
  assert.deepEqual(paid.sort(), [
    'agnes-2.5-pro', 'agnes-2.5-pro-alpha', 'agnes-2.5-pro-beta',
    'agnes-2.5-pro-theta', 'agnes-3.0-pro',
  ]);
});

test('Agnes 对话模型：免费 2 个 / 收费 5 个', () => {
  const chat = chatModels();
  assert.equal(chat.filter(m => m.billing === 'free').length, 2);
  assert.equal(chat.filter(m => m.billing === 'paid').length, 5);
});

test('mergeModels：静态已有的模型保留 billing，未知新模型保守标 paid', () => {
  const merged = mergeModels([
    { id: 'agnes-2.5-flash' },
    { id: 'agnes-2.5-pro' },
    { id: 'agnes-new-unknown-model' },
  ]);
  assert.equal(merged.find(m => m.upstream === 'agnes-2.5-flash').billing, 'free');
  assert.equal(merged.find(m => m.upstream === 'agnes-2.5-pro').billing, 'paid');
  assert.equal(merged.find(m => m.upstream === 'agnes-new-unknown-model').billing, 'paid', '未知模型不能默认标免费');
});

test('probeByKind：每一类模型走各自的真实端点', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith('/images/generations')) return new Response(JSON.stringify({ data: [{ url: 'https://example.com/a.png' }] }), { status: 200 });
    if (url.endsWith('/videos')) return new Response(JSON.stringify({ task_id: 'task_1' }), { status: 200 });
    if (url.endsWith('/systemone')) return new Response(JSON.stringify({ state: {} }), { status: 200 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }), { status: 200 });
  };
  const models = allModels();
  const kinds = {
    chat: models.find(m => m.kind === 'chat'),
    image: models.find(m => m.kind === 'image'),
    video: models.find(m => m.kind === 'video'),
    systemone: models.find(m => m.kind === 'systemone'),
  };
  for (const [kind, model] of Object.entries(kinds)) {
    const r = await probeByKind('sk-test', model, { baseUrl: 'https://api.agnes-ai.cn/v1', fetchImpl });
    assert.equal(r.ok, true, `${kind} 探测应成功`);
  }
  assert.deepEqual(calls.map(c => c.url), [
    'https://api.agnes-ai.cn/v1/chat/completions',
    'https://api.agnes-ai.cn/v1/images/generations',
    'https://api.agnes-ai.cn/v1/videos',
    'https://api.agnes-ai.cn/v1/systemone',
  ]);
  assert.equal(calls[2].body.mode, 'text');
  assert.equal(calls[3].body.model, 'agnes-sys1-1.0');
});

test('probeAll：非文本模型不再一刀切标不适用，按各自协议探测', async () => {
  const models = allModels();
  const image = models.find(m => m.kind === 'image');
  const video = models.find(m => m.kind === 'video');
  const fetchImpl = async (url) => {
    if (url.endsWith('/images/generations')) return new Response(JSON.stringify({ data: [{ url: 'https://example.com/a.png' }] }), { status: 200 });
    if (url.endsWith('/videos')) return new Response(JSON.stringify({ error: { message: 'Model is blocked' } }), { status: 403 });
    return new Response('{}', { status: 200 });
  };
  const results = await probeAll('sk-test', [image, video], {
    baseUrl: 'https://api.agnes-ai.cn/v1', timeoutMs: 5000, concurrency: 2, fetchImpl,
  });
  assert.equal(results[image.upstream].ok, true, '图像模型应真实探测通过');
  assert.equal(results[video.upstream].ok, false, '视频模型 403 应如实报不可用');
  assert.notEqual(results[video.upstream].code, 'not_applicable', '不再一刀切标不适用');
  assert.match(results[video.upstream].error, /403/);
});
