// 写入目标域:目标种类、同步结果、体检快照、路径现状、选择载荷。
// 从 types.ts 按领域拆出(接口契约的三方共用原则不变:主进程/预加载/渲染层同一份形状)。

/**
 * 写入目标：WorkBuddy、DSH，或墨坊（jzWorkBuddy / ai-coding-tool-ts）。
 * 三者写入形态不同——前两者是「一整份清单」，DSH 是 profile patch，
 * 墨坊是 config.json 里 providers 数组中的一条。
 */
export type TargetKind = 'workbuddy' | 'dsh' | 'mofang' | 'qoder' | 'trae'

/** 写入/移除后回传的同步结果。 */
export interface SyncState {
  changed?: boolean
  count?: number
  target?: TargetKind
  time?: string
  [key: string]: unknown
}

/**
 * 一个写入目标的体检结果。
 * 页面用它决定「移除配置」能不能点：能不能移除取决于条目此刻在不在，
 * 而不取决于我们这一轮有没有写过。
 */
export interface TargetInspection {
  available: boolean
  /** 这个目标里属于墨桥的条目总数（三条接入线合计）。 */
  owned: number
  /**
   * 按接入线拆开的条目：opencode / atomcode / sensenova → { count, ids }。
   * WorkBuddy 的 models.json 是三路共写一份，只看总数会让人在 OpenCode 页
   * 把日日新写进去的条目当成自己的——所以面板必须按线取数、按线列清单。
   * 老配置里认不出归属的条目不会出现在这个表里，此时渲染层退回用 owned / ids。
   */
  sources?: Record<string, { count: number, ids: string[] }>
  /** 我们写进去的条目标识（模型名/provider id）。面板用它展示"到底写了哪几个"，不用再猜。 */
  ids?: string[]
  file?: string | null
  profiles?: string[]
  note?: string | null
}

/** 单个写入目标的路径现状：改动前先看清楚「写到哪、找不找得到」。 */
export interface TargetPathInfo {
  /** 用户在设置里手动指定的路径；null = 走内置默认规则。 */
  configured?: string | null
  /** 当前实际解析出来的路径（文件：WorkBuddy / 墨坊；目录：DSH）。 */
  resolved?: string | null
  /** 该路径此刻是否可用（文件存在 / DSH 有 profile）。 */
  exists: boolean
  /** 未定位时的一句人话说明。 */
  note?: string | null
}

/** 选择动作的单模型载荷。 */
export interface SelectionValue {
  model: string
  selected: boolean
}
