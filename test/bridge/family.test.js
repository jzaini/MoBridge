import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  familyCall, list, register, unregister, verifyEnvelope,
} from '@mofamily/kernel';
import { createServer } from '../../src/service/core/server.ts';
import { ensureFamilyToken, registryEnabled, startFamilyRegistry } from '../../src/service/core/family.ts';

async function temporary(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mobridge-family-'));
  try { return await run(root); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}

function isolatedEnv(root, extra = {}) {
  return { ...process.env, APPDATA: root, MOBRIDGE_DATA_DIR: path.join(root, 'data'), MOBRIDGE_REGISTRY: '1', ...extra };
}

test('registry 隔离：数据目录覆盖或测试进程默认不写 registry', () => {
  assert.equal(registryEnabled({ MOBRIDGE_DATA_DIR: 'D:/tmp/data' }), false);
  assert.equal(registryEnabled({ NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(registryEnabled({ MOBRIDGE_DATA_DIR: 'D:/tmp/data', MOBRIDGE_REGISTRY: '0' }), false);
  assert.equal(registryEnabled({}), true);
});

test('token 与旧 api-key 同密钥，原子修复陈旧 token 且不改旧文件', async () => temporary(async root => {
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir, 'api-key'), 'existing-secret', { mode: 0o600 });
  await ensureFamilyToken(dataDir, 'existing-secret');
  await ensureFamilyToken(dataDir, 'existing-secret');
  assert.equal(await fs.readFile(path.join(dataDir, 'token'), 'utf8'), 'existing-secret');
  assert.equal(await fs.readFile(path.join(dataDir, 'api-key'), 'utf8'), 'existing-secret');
  await fs.writeFile(path.join(dataDir, 'token'), 'stale');
  await ensureFamilyToken(dataDir, 'existing-secret');
  assert.equal(await fs.readFile(path.join(dataDir, 'token'), 'utf8'), 'existing-secret');
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dataDir, 'token'))).mode & 0o777, 0o600);
}));

test('真实端口登记、familyCall 发现/鉴权/信封校验与 instance 安全注销', async () => temporary(async root => {
  const env = isolatedEnv(root);
  const dataDir = env.MOBRIDGE_DATA_DIR;
  await fs.mkdir(dataDir, { recursive: true });
  const key = 'family-test-secret';
  await ensureFamilyToken(dataDir, key);
  const server = createServer({
    key,
    getModels: () => [{ id: 'opencode/test', name: 'Test' }],
    status: () => ({ phase: 'ready', message: '运行中' }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  let lifecycle;
  try {
    lifecycle = await startFamilyRegistry({ port, dataDir, version: '0.2.1', env });
    assert.equal(lifecycle.enabled, true);
    assert.equal(lifecycle.manifest.port, port);
    assert.equal(lifecycle.manifest.dataDir, dataDir);
    assert.ok(lifecycle.manifest.instanceId);
    const entries = await list({ env });
    assert.equal(entries.find(entry => entry.id === 'mobridge')?.port, port);
    const health = await familyCall({ productId: 'mobridge', path: '/family/health', env });
    assert.equal(health.ok, true, health.error);
    assert.deepEqual(health.json, { product: 'mobridge', phase: 'ready', message: '运行中' });
    const models = await familyCall({ productId: 'mobridge', path: '/family/models', env });
    assert.equal(models.ok, true, models.error);
    assert.deepEqual(models.json.data.map(model => model.id), ['OC · Test']);
    const raw = await fetch(`http://127.0.0.1:${port}/family/health`, { headers: { Authorization: `Bearer ${key}` } }).then(res => res.json());
    raw.ts -= 60_000;
    assert.throws(() => verifyEnvelope(raw), /信封已过期/);

    await lifecycle.stop();
    await lifecycle.stop();
    assert.equal((await list({ env })).some(entry => entry.id === 'mobridge'), false);

    // 旧实例即使还持有 id，也不能摘掉新实例写入的分片。
    const base = { ...lifecycle.manifest, lastSeen: new Date().toISOString() };
    await register({ ...base, instanceId: 'old-instance' }, { env });
    const current = await register({ ...base, instanceId: 'new-instance' }, { env });
    assert.equal(current.ok, true);
    const staleRemoval = await unregister('mobridge', { env, instanceId: 'old-instance' });
    assert.equal(staleRemoval.ok, false);
    assert.match(staleRemoval.error, /instance mismatch/);
    assert.equal((await list({ env }))[0].instanceId, 'new-instance');
    assert.equal((await unregister('mobridge', { env, instanceId: 'new-instance' })).ok, true);
  } finally {
    await lifecycle?.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}));

test('禁用 registry 时不创建分片，也不发出 familyCall 自检', async () => temporary(async root => {
  const env = isolatedEnv(root, { MOBRIDGE_REGISTRY: '0' });
  const lifecycle = await startFamilyRegistry({ port: 31280, dataDir: env.MOBRIDGE_DATA_DIR, version: '0.2.1', env });
  assert.equal(lifecycle.enabled, false);
  await lifecycle.stop();
  await assert.rejects(fs.stat(path.join(root, 'MoFamily', 'registry')), { code: 'ENOENT' });
}));
