// 日日新接入状态:清单是静态快照,可用性靠真实请求量出来。
// 从 types.ts 按领域拆出;探测结果形状在 ./model.ts。
import type { SourceProbeResult } from './model.ts'

export interface SensenovaState {
  keyPresent?: boolean
  keyMask?: string | null
  validated?: boolean
  validation?: SourceProbeResult & { preferred?: string, fallback?: boolean, attempts?: SourceProbeResult[], time?: string } | null
  models?: Array<{ id: string; upstream: string; name: string; kind: string; billing?: 'free' | 'paid'; context: number | null; images: boolean; caps: string[]; note: string; chatProbe?: boolean }>
  probeResults?: Record<string, SourceProbeResult>
  /** 逐模型检测的实时进度(检测期间推送,完成后清 null——浮层显示「N/M · 并行 6」)。 */
  probeProgress?: { done: number; total: number; concurrency: number } | null
  /** 清单来源：live = 上游 /v1/models 动态拉取；static = 拉取失败降级静态清单。 */
  catalogSource?: 'live' | 'static'
  selection?: string[]
  apiBase?: string
  apiBaseCustom?: boolean
  apiBaseDefault?: string
  probeModel?: string
  contextUnknown?: string
  keysUrl?: string
  docsUrl?: string
  write?: { time: string; target: string; count: number; changed: boolean } | null
}

/** Agnes 接入状态：与日日新完全同构（直连上游 + 动态目录 + 逐模型探测 + 勾选写入）。 */
export type AgnesState = SensenovaState
