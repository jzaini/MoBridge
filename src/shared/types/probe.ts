// 服务运行中的子状态:探测进度、配置自动查找。
// 从 types.ts 按领域拆出。

/** 探测状态：运行中的模型列表与当前正在探测的模型。 */
export interface ProbeState {
  running?: boolean
  active?: string[]
  current?: string
  pending?: string[]
  /** 本轮计划检测的模型总数；与 done 一起给页面算进度条。 */
  total?: number
  /** 本轮已出结论的模型数（含命中缓存的）。 */
  done?: number
  [key: string]: unknown
}

/** 配置自动查找状态（Windows 上先尝试自动定位 WorkBuddy 的 models.json）。 */
export interface ConfigSearchState {
  running?: boolean
  candidates?: string[]
  errors?: string[]
}
