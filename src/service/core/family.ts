import fs from 'node:fs/promises';
import path from 'node:path';
import {
  OWNER, defineCapability, familyCall, heartbeat, register, unregister,
  type CapabilityManifest,
} from '@mofamily/kernel';
import { atomicWrite } from '../sync/sync.ts';

export const FAMILY_PRODUCT_ID = OWNER.mobridge;
const HEARTBEAT_MS = 30_000;

/** 显式开关优先；未显式开启时，隔离数据目录与测试进程一律不写真实 registry。 */
export function registryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MOBRIDGE_REGISTRY === '1') return true;
  if (env.MOBRIDGE_REGISTRY === '0') return false;
  return !env.MOBRIDGE_DATA_DIR && !env.NODE_TEST_CONTEXT;
}

/** familyCall 只认 token 文件；旧客户端继续使用 api-key，两文件保存同一个秘密。 */
export async function ensureFamilyToken(dataDir: string, key: string): Promise<void> {
  const file = path.join(dataDir, 'token');
  const current = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (current?.trim() !== key) {
    await atomicWrite(file, key);
  }
  await fs.chmod(file, 0o600);
}

export interface FamilyRegistry {
  enabled: boolean;
  manifest?: CapabilityManifest;
  stop: () => Promise<void>;
}

/**
 * 服务进程持有真实端口，因此由它登记、每 30 秒心跳并按 instanceId 注销。
 * 登记与 familyCall 自检都只是旁路：失败不阻止墨桥本地服务可用。
 */
export async function startFamilyRegistry(options: {
  port: number;
  dataDir: string;
  version: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  heartbeatMs?: number;
}): Promise<FamilyRegistry> {
  const env = options.env ?? process.env;
  if (!registryEnabled(env)) return { enabled: false, stop: async () => {} };
  const manifest = defineCapability({
    id: FAMILY_PRODUCT_ID,
    name: '墨桥 MoBridge',
    version: options.version,
    port: options.port,
    capabilities: ['openai-compatible', 'model-catalog', 'family-health'],
    dataDir: options.dataDir,
  });
  const registered = await register(manifest, { env });
  if (!registered.ok || !registered.manifest) {
    options.log?.(`[mobridge] registry 登记失败（降级运行）：${registered.error}`);
    return { enabled: false, stop: async () => {} };
  }
  const instanceId = registered.manifest.instanceId;
  let pending: Promise<void> | null = null;
  let stopped = false;
  const beat = (): void => {
    if (stopped || pending) return;
    pending = heartbeat(FAMILY_PRODUCT_ID, { env, instanceId }).then(result => {
      if (!result.ok) options.log?.(`[mobridge] registry 心跳失败：${result.error}`);
    }).catch(error => {
      options.log?.(`[mobridge] registry 心跳异常：${String(error)}`);
    }).finally(() => {
      pending = null;
    });
  };
  const timer = setInterval(beat, options.heartbeatMs ?? HEARTBEAT_MS);
  timer.unref();

  // 走真实 registry 发现、token 读取、HTTP 与信封校验，避免只登记却协议不通。
  const checked = await familyCall({
    productId: FAMILY_PRODUCT_ID, path: '/family/health', env, timeoutMs: 3000,
  });
  if (!checked.ok) options.log?.(`[mobridge] familyCall 自检失败（本地服务仍可用）：${checked.error}`);

  return {
    enabled: true,
    manifest: registered.manifest,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      await pending?.catch(() => {});
      const removed = await unregister(FAMILY_PRODUCT_ID, { env, instanceId });
      if (!removed.ok) options.log?.(`[mobridge] registry 注销失败：${removed.error}`);
    },
  };
}
