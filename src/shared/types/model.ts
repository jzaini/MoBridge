// 模型域:模型条目(OpenCode 目录)与来源探测结果(日日新/AtomCode 共用形状)。

/** 单个免费模型的描述（来自 OpenCode 官方目录静态快照）。 */
export interface ModelInfo {
  id: string
  name?: string
  context?: number
  [key: string]: unknown
}

/** 单个来源（日日新）里一个模型的真实可用性判定。 */
export interface SourceProbeResult {
  model: string
  ok: boolean
  latencyMs: number | null
  status: number | null
  error: string | null
  code: string | null
  time: string
}
