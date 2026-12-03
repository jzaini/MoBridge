// 创建时间：2026-11-30 15:50:39
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allModels, chatModels } from '../../src/service/config/sensenova.ts';
import { validateKey } from '../../src/service/domain/sensenova.ts';

test('日日新目录：只有对话模型进入默认清单，chatProbe 由 kind 派生', () => {
  const models = allModels();
  assert.ok(models.length > chatModels().length);
  assert.ok(chatModels().every(model => model.kind === 'chat' && model.chatProbe === true));
  assert.ok(models.filter(model => model.kind === 'image').every(model => model.chatProbe === false));
});

test('日日新鉴权：手动停止后立即结束，不再 fallback 到其它模型', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls += 1;
    assert.equal(init.signal.aborted, false);
    controller.abort();
    throw new DOMException('stopped', 'AbortError');
  };
  try {
    const result = await validateKey('test-key', { preferred: 'preferred-model', signal: controller.signal });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'stopped');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
