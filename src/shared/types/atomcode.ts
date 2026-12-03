// AtomCode 接入状态:本机客户端状态 + CodingPlan 目录 + 独立转发口。
// 从 types.ts 按领域拆出。

export interface AtomcodeModel {
  id: string
  upstream: string
  name: string
  context: number | null
  images: boolean
  levels: string[]
}

export interface AtomcodeProbeResult {
  ok: boolean
  reason: 'ok' | 'rejected' | 'inconclusive'
  detail: string | null
}

export interface AtomcodeState {
  installed?: boolean
  version?: string | null
  binary?: string | null
  loggedIn?: boolean
  account?: { username: string; email: string; expiresAt: string | null; tokenPresent: boolean }
  models?: AtomcodeModel[]
  probe?: Record<string, AtomcodeProbeResult>
  /** 逐模型检测的实时进度(检测期间推送,完成后清 null)。 */
  probeProgress?: { done: number; total: number; concurrency: number } | null
  /** 最近一轮探测走的链路；daemon 不可用时降级到网关。 */
  probeVia?: 'daemon' | 'gateway' | null
  approvalMode?: 'build' | 'plan' | 'accept_edits'
  selection?: string[]
  catalogSource?: 'live' | 'offline' | 'none'
  plan?: { planName: string; planType: string; tier: string; expiresAt: string | null; remainingDays: number | null; quotaExhausted: boolean } | null
  fetchedAt?: string | null
  catalogError?: string | null
  planAPI?: string
  gateway?: string
  gatewayCustom?: boolean
  bridgeRunning?: boolean
  endpoint?: string | null
  bridgeError?: string
  install?: { command: string; official: string }
  loginCommand?: string
  docsUrl?: string
  siteUrl?: string
}
