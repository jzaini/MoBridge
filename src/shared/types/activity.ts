// 实时活动:探测/写入的进行中条目。
// 从 types.ts 按领域拆出。

/** 一条实时活动（探测/写入的进行中条目）。 */
export interface ActivityItem {
  model?: string
  [key: string]: unknown
}
