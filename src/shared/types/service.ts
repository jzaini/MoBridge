// 服务状态机域:生命周期、动作、探测/查找状态、设置、全局状态聚合。
// 从 types.ts 按领域拆出;子领域类型在 ./target.ts、./model.ts、./sensenova.ts、./atomcode.ts。
import type { ModelInfo } from './model.ts'
import type { AtomcodeState } from './atomcode.ts'
import type { SensenovaState, AgnesState } from './sensenova.ts'
import type { ConfigSearchState, ProbeState } from './probe.ts'
import type { ServiceSettings } from './settings.ts'
import type { ActivityItem } from './activity.ts'
import type { SyncState, TargetInspection, TargetKind, TargetPathInfo } from './target.ts'

/**
 * 后台服务生命周期阶段。
 * `reading` 是「进程活着、正在重读模型目录」——它不是"未连接"，
 * 页面判断"服务是否可用"时必须把它算进来，否则用户点一次「刷新目录」
 * 就会被瞬间打回第 1 步（服务其实一直是好的）。
 */
export type ServicePhase = 'starting' | 'reading' | 'ready' | 'error' | 'stopped'

/** 主进程接受的动作名（白名单，见 main/index.ts 的 ACTIONS）。 */
export type ServiceAction =
  | 'refresh'
  | 'probe'
  | 'import'
  | 'remove'
  | 'system-proxy'
  | 'restart'
  | 'choose-config'
  | 'find-config'
  | 'selection'
  | 'target'

/** 主进程经 ipcMain.handle('action') 返回的双层信封。 */
export interface ActionEnvelope {
  ok: boolean
  result?: unknown
  error?: string
}

/** 渲染层订阅的全局服务状态——三方共用同一份形状。 */
export interface ServiceState {
  phase: ServicePhase
  message?: string
  target?: TargetKind
  models?: ModelInfo[]
  availableModels?: string[]
  excludedModels?: string[]
  modelResults?: Record<string, Record<string, unknown>>
  probe?: ProbeState
  configSearch?: ConfigSearchState
  activity?: ActivityItem[]
  modelsFile?: string
  sync?: SyncState
  endpoint?: string
  pid?: number
  version?: string
  opencodeVersion?: string
  useSystemProxy?: boolean
  updatedAt?: string
  dsh?: { home?: string; profiles?: string[]; [key: string]: unknown }
  /** 墨坊侧挂载情况：配置文件位置、已有 provider 清单、当前激活项。 */
  mofang?: { home?: string; file?: string | null; providers?: string[]; active?: string | null; [key: string]: unknown }
  /** Qoder 侧挂载情况：settings.json 位置、里面非墨桥的 provider 键。 */
  qoder?: { home?: string; file?: string | null; exists?: boolean; providers?: string[]; userProviders?: string[]; [key: string]: unknown }
  /** Trae 侧挂载情况：state.vscdb 位置、是否有我们的条目、Trae 是否在运行。 */
  trae?: { home?: string; file?: string | null; exists?: boolean; running?: boolean; owned?: number; [key: string]: unknown }
  /** 日日新（直连上游，无需本机转发口）：密钥、真实可用性、勾选与写入记录。 */
  sensenova?: SensenovaState
  /** Agnes（与日日新同构的第四条接入线）：密钥、真实可用性、勾选与写入记录。 */
  agnes?: AgnesState
  /** AtomCode：本机安装/登录状态、CodingPlan 目录、独立转发口。 */
  atomcode?: AtomcodeState
  /** 三个写入目标的体检快照：客户端配置在不在、里面有没有墨桥写的条目。 */
  targets?: Partial<Record<TargetKind, TargetInspection>>
  /** 写入位置：设置里指定的值 / 实际解析到的路径 / 是否真的存在。 */
  targetPaths?: Partial<Record<TargetKind, TargetPathInfo>>
  /** 服务侧的可配置项（检测/缓存），设置在页面里改，服务里生效。 */
  settings?: ServiceSettings
  /** 判定缓存里现在有多少条结论。 */
  cacheEntries?: number
  /** 更新日志全文(服务层启动时从 CHANGELOG.md 读入,设置面板直接展示)。 */
  changelog?: string
  /** 启动阶段（boot 页真实步骤清单由它驱动：service/config/runtime/bridge/atomcode/catalog/probe）。 */
  bootStep?: string
  actionBusy?: string | false
  /** 主进程正在收摊（停服务、可选摘条目、释放端口）：渲染层据此盖退出遮罩。 */
  shuttingDown?: boolean
}

/** 托盘 / 面板使用的轻量状态抽象（与 ServiceState 字段兼容的子集）。 */
export interface TraySummary {
  phase: ServicePhase
  message?: string
  target?: TargetKind
  useSystemProxy?: boolean
}
