// 墨桥全项目接口契约的「单一真源」。
// 主进程（main/index.ts 的广播状态）、预加载（contextBridge 暴露的 Bridge）、
// 渲染层（useService 订阅的状态）三方共用同一份类型，避免三处重复定义彼此漂移。
//
// 注意：本目录只写「可擦除」的 TS 语法（interface / type / 类型注解），
// 不使用 enum / namespace / 装饰器——因为服务层与测试会在 Node 下以
// --experimental-strip-types 直接加载，strip-types 只支持可擦除语法。
//
// 按领域拆分（2026-11-28，用户定案）：本文件只做聚合出口，外部统一
// `from '.../shared/types'` 导入，子领域文件不做对外契约——新增类型时
// 放对应领域文件并在下面 re-export，保持 import 面不变。
//
//   target.ts    写入目标域：TargetKind / SyncState / TargetInspection / TargetPathInfo / SelectionValue
//   model.ts     模型域：ModelInfo / SourceProbeResult（SN/AC 共用形状）
//   sensenova.ts 日日新接入状态
//   atomcode.ts  AtomCode 接入状态
//   service.ts   服务状态机：ServicePhase / ServiceAction / ActionEnvelope / ServiceState / TraySummary
//   probe.ts     运行中子状态：ProbeState / ConfigSearchState
//   settings.ts  设置域：ServiceSettings / AppSettings / AppSettingsInfo
//   activity.ts  实时活动：ActivityItem

export * from './types/target.ts'
export * from './types/model.ts'
export * from './types/sensenova.ts'
export * from './types/atomcode.ts'
export * from './types/service.ts'
export * from './types/probe.ts'
export * from './types/settings.ts'
export * from './types/activity.ts'
