// 设置域:服务侧可配置项(渲染层形状)与应用行为设置。
// 从 types.ts 按领域拆出;服务侧唯一真源在 service/domain/settings.ts 的 SETTINGS_DEFAULTS。

/**
 * 服务侧可配置项：检测超时、并发、判定缓存时长、启动是否自动检测。
 * 与服务进程 `domain/settings.ts` 的 SETTINGS_DEFAULTS 一一对应——
 * 那边是唯一真源，这里只声明形状给渲染层用。
 */
export interface ServiceSettings {
  /** 单个模型检测的总预算（毫秒）。 */
  probeTimeoutMs: number
  /** 同时探测几个模型。 */
  probeConcurrency: number
  /** 可用判定的缓存有效期（分钟），0 = 不复用。 */
  probeCacheMinutes: number
  /** 失败判定的缓存有效期（分钟）。 */
  rejectTtlMinutes: number
  /** 超时/限流这类瞬时故障的缓存有效期（分钟）。 */
  transientTtlMinutes: number
  /** 启动后是否自动跑一轮完整检测（关掉后只用上次的判定结果）。 */
  autoProbeOnStart: boolean
  /** 切换写入目标时是否自动"搬走"：摘旧目标里墨桥的条目 + 把勾选写进新目标。默认关。 */
  migrateOnTargetSwitch: boolean
  /** 日日新单模型检测超时（毫秒）。 */
  sensenovaTimeoutMs: number
  /**
   * 本机主转发口：OpenCode 走它，三个写入目标写进客户端的也是它。
   * 默认值与任何旧项目无关（旧项目用 41980/41982），见 constants.ts。
   */
  port: number
  /** AtomCode 独立转发口（它要注入自己的头，语义与主转发口不同，必须分开监听）。 */
  atomcodePort: number
  /**
   * AtomCode daemon 的授权档位（approval_mode），随每次对话下发给 daemon。
   * bypass 被刻意排除：那会让 daemon 原生工具不经询问直接执行。
   */
  atomcodeApprovalMode: 'build' | 'plan' | 'accept_edits'
}

/** 主进程侧的应用行为设置（写在 app-settings.json，与服务设置分开存）。 */
export interface AppSettings {
  /** 开机自动启动。 */
  autoLaunch: boolean
  /** 由开机启动拉起时不显示窗口（只留托盘）。 */
  startHidden: boolean
}

/** 渲染层读到的应用设置：实际值 + 系统层面的真实状态与能力。 */
export interface AppSettingsInfo extends AppSettings {
  /** 注册表 / 系统里此刻真实的开机自启状态（用户可能在任务管理器里改过）。 */
  autoLaunchActive: boolean
  /** 开发模式下不写注册表，页面据此说明"为什么打开没生效"。 */
  supported: boolean
  /** 数据目录、日志文件、版本，设置面板的"关于"要用。 */
  dataDir?: string
  logFile?: string
  appVersion?: string
}
