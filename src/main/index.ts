import { app, BrowserWindow, Menu, ipcMain, dialog, screen, shell, nativeTheme, clipboard } from 'electron'
import { fork, execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { createWriteStream, existsSync, type WriteStream } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { APP_NAME, DEFAULT_SERVICE_PORT, DEFAULT_ATOMCODE_PORT, isAllowedExternal } from '../shared/constants'
import type { AppSettings, AppSettingsInfo, ServiceState } from '../shared/types'
import { activityText } from './activity'
import { createTray, updateTrayMenu, type TrayState } from './tray'

// Electron 只管窗口、托盘和后台服务的生命周期；真正的逻辑全在 fork 出来的
// 服务进程（src/service，esbuild 打包为 out/service/main.mjs）里——同一个核心
// 既能被桌面端驱动，也能 `npm start` 单跑。
app.setName(APP_NAME)
// AUMID 只在打包态设置：NSIS 安装器注册的快捷方式带着这个 AUMID，任务栏/通知
// 从快捷方式解析到墨桥图标。开发态一旦显式设 AUMID，Windows 找不到对应快捷方式
// 就回退用 exe 内嵌图标——electron.exe 的默认原子图标会盖掉 BrowserWindow 的
// icon 选项（窗口图标只在"没有显式 AUMID"时才被任务栏采用）。dev 下托盘图标
// 不受影响（Tray API 直接绘制，不走 AUMID 解析），通知走 Electron 默认 AUMID。
if (app.isPackaged) app.setAppUserModelId('com.mofang.mobridge')

let window: BrowserWindow | undefined
let tray: ReturnType<typeof createTray>
let service: ReturnType<typeof fork> | undefined
let timer: NodeJS.Timeout | undefined
let log: WriteStream | undefined
let quitting = false
// 退出确认：before-quit 里挂起，等渲染层确认弹窗经 quit-confirm/quit-cancel 回话。
// 声明在模块级——action()（早于 before-quit 注册）也要能碰它。
let quitResolver: ((decision: { remove: boolean, cancelled?: boolean } | null) => void) | null = null
let mayQuit = false
let actionBusy: string | false = false
let state: ServiceState = { phase: 'starting', message: '正在启动隔离模型服务', models: [], modelResults: {} }
let dataDir = ''

// ── 本地端口 ────────────────────────────────────────────────────────────
// 端口是设置项（settings.json 的 port / atomcodePort），但执行者是主进程：
// fork 服务时把端口算好当环境变量传下去，之后所有 admin 调用也走同一个值。
// 两边读同一份文件，所以不会出现"面板写了 31290、实际还在监听 31280"的分裂。
function validPort(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null
}
let servicePort = validPort(process.env.MOBRIDGE_PORT) ?? DEFAULT_SERVICE_PORT
let atomcodePort = validPort(process.env.MOBRIDGE_ATOMCODE_PORT) ?? DEFAULT_ATOMCODE_PORT

/** 环境变量优先（排障时用一次性值覆盖），其次 settings.json，最后是默认值。 */
async function loadServicePorts(): Promise<{ port: number, atomcodePort: number }> {
  let main = validPort(process.env.MOBRIDGE_PORT)
  let sub = validPort(process.env.MOBRIDGE_ATOMCODE_PORT)
  if (main === null || sub === null) {
    try {
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'settings.json'), 'utf8')) as Record<string, unknown>
      main = main ?? validPort(saved.port)
      sub = sub ?? validPort(saved.atomcodePort)
    } catch { /* 首次运行还没有 settings.json */ }
  }
  servicePort = main ?? DEFAULT_SERVICE_PORT
  // AtomCode 口留空就跟着主端口走（+2），用户不必改两处。
  atomcodePort = sub ?? Math.min(65535, servicePort + 2)
  return { port: servicePort, atomcodePort }
}

// ── 应用行为设置 ─────────────────────────────────────────────────────────
// 这几项不属于"检测"而是"这台机器上怎么跑"：开机自启、启动时是否露面。
// 它们写在 app-settings.json，与服务层的 settings.json 分开：
// 服务进程完全不需要知道窗口怎么显示，主进程也不需要知道检测超时。
//
// 这里刻意没有"关窗收到托盘"这一项：关窗口就是关软件。
// 一个看不见的常驻进程占着内存、还攥着打包产物的文件句柄，用户既不该被迫接受，
// 也不该靠"记得去托盘里退一次"才能真的关掉它。
const APP_SETTINGS_DEFAULTS: AppSettings = {
  autoLaunch: false,
  // 开机拉起的默认不抢屏幕：它只是个后台通路，用户真要用会从托盘点开。
  startHidden: true,
}
let appSettings: AppSettings = { ...APP_SETTINGS_DEFAULTS }

const appSettingsFile = () => path.join(dataDir, 'app-settings.json')

// 开机自启只能由装好的应用注册：开发态注册的是 electron.exe，
// 指向一个随时会被清理的路径，宁可不写（面板上会说明为什么点了没生效）。
function loginItemSupported(): boolean {
  return app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin')
}

function applyAutoLaunch(enabled: boolean) {
  if (!loginItemSupported()) return
  try {
    // --hidden 交给启动分支判断：跟着开机一起起来的只留托盘。
    app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] })
  } catch { /* 系统拒绝（策略/权限）时不阻断启动，面板会显示真实状态 */ }
}

function autoLaunchActive(): boolean {
  if (!loginItemSupported()) return false
  try { return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin === true } catch { return false }
}

function appSettingsInfo(): AppSettingsInfo {
  return {
    ...appSettings,
    // 系统里此刻的真实状态：用户可能在任务管理器里关掉过，不能只回显自己的文件。
    autoLaunchActive: autoLaunchActive(),
    supported: loginItemSupported(),
    dataDir,
    logFile: path.join(dataDir, 'app.log'),
    appVersion: app.getVersion(),
  }
}

async function loadAppSettings() {
  try {
    const saved = JSON.parse(await fs.readFile(appSettingsFile(), 'utf8')) as Partial<AppSettings>
    appSettings = {
      autoLaunch: saved.autoLaunch === true,
      startHidden: saved.startHidden !== false,
    }
  } catch { /* 首次运行没有这个文件，用默认值 */ }
}

async function applyAppSettings(patch: unknown): Promise<AppSettingsInfo> {
  const source = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch as Record<string, unknown> : {}
  appSettings = {
    autoLaunch: typeof source.autoLaunch === 'boolean' ? source.autoLaunch : appSettings.autoLaunch,
    startHidden: typeof source.startHidden === 'boolean' ? source.startHidden : appSettings.startHidden,
  }
  await fs.writeFile(appSettingsFile(), JSON.stringify(appSettings, null, 2)).catch(() => {})
  applyAutoLaunch(appSettings.autoLaunch)
  return appSettingsInfo()
}

// WCO 原生区域（右上角最小化/最大化/关闭那一块）由 Electron 画，底色必须和
// 渲染层 .app-header 的 --surface **完全同色**（浅 #ffffff / 深 #242426）。
// 之前这里用的是 --background（#f5f5f7 / #1c1c1e），比白色顶栏灰一档，
// 于是顶栏右侧出现一条肉眼可见的色带。两处使用点（初始 + 主题切换）共用这一个函数。
const TITLE_BAR_SURFACE = { light: '#ffffff', dark: '#242426' } as const
const TITLE_BAR_SYMBOL = { light: '#7a7a80', dark: '#cfcfd4' } as const
const titleBarColors = (dark: boolean) => ({
  color: dark ? TITLE_BAR_SURFACE.dark : TITLE_BAR_SURFACE.light,
  symbolColor: dark ? TITLE_BAR_SYMBOL.dark : TITLE_BAR_SYMBOL.light,
})

const ACTIONS = ['refresh', 'probe', 'probe-stop', 'import', 'remove', 'remove-all', 'system-proxy', 'restart', 'choose-config', 'find-config', 'selection', 'target',
  // 一键化：检测所有接入线 / 写入所有接出方
  'probe-all', 'write-all-targets',
  // 本地服务的启停：主进程管子进程，动作名以 service- 开头与服务层动作区分。
  'service-stop', 'service-start',
  // 日日新：与上面同一套动作语义，只是作用于直连上游的那条链路。
  'sn-save-key', 'sn-clear-key', 'sn-save-base', 'sn-reset-base', 'sn-validate', 'sn-probe', 'sn-selection', 'sn-import', 'sn-remove',
  // Agnes：与日日新同一套动作语义（第四条直连上游的接入线）。
  'ag-save-key', 'ag-clear-key', 'ag-save-base', 'ag-reset-base', 'ag-validate', 'ag-probe', 'ag-selection', 'ag-import', 'ag-remove',
  // AtomCode：多出「安装 / 登录 / 刷新目录 / 网关」四个本机动作。
  'ac-detect', 'ac-install', 'ac-login', 'ac-refresh', 'ac-save-gateway', 'ac-reset-gateway', 'ac-selection', 'ac-import', 'ac-remove',
  // AtomCode 单模型重测：与 sn-probe 同语义，只重跑勾选的那几个模型。
  'ac-probe',
  // 只读体检：页面切页签时重新确认「当前目标里到底有没有我们的条目」。
  'inspect-targets',
  // 写入位置：选文件/目录（主进程弹系统对话框）与只读自动定位（服务层找路径、不写入）。
  'pick-target-path', 'auto-locate-path',
  // 退出确认（渲染层组件弹窗）与取消退出：确认框由页面用 Naive UI 呈现，
  // 主进程在这里等决定。放在门禁之前——退出确认不属于任何"服务是否就绪"的语义。
  'quit-confirm', 'quit-cancel',
  // 引导式接入（Trae）：复制各类本机密钥到剪贴板（口令照旧不下发到页面）。
  'copy-bridge-key', 'copy-sensenova-key', 'copy-atomcode-key', 'copy-agnes-key',
  // 设置（服务侧的检测/缓存旋钮）与判定缓存清理。
  'settings', 'clear-cache'] as const
type ActionName = (typeof ACTIONS)[number]

function targetName(result?: { target?: string }): string {
  if (result?.target === 'dsh') return 'DSH'
  if (result?.target === 'mofang') return '墨坊'
  if (result?.target === 'qoder') return 'Qoder'
  if (result?.target === 'trae') return 'Trae'
  return 'WorkBuddy'
}

// 与服务层 platform.ts 同一套数据目录规则；默认目录名为 MoBridge。
function dataDirectory(platform = process.platform, env = process.env, home = app.getPath('home')): string {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'MoBridge')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'MoBridge')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'MoBridge')
}
function importMessage(result: { changed?: boolean, count?: number, target?: string }): string {
  return result.changed === false
    ? `${targetName(result)} 配置已是最新，共 ${result.count} 个模型，无需重复写入。`
    : `已将 ${result.count} 个可用模型写入 ${targetName(result)}。`
}
// 托盘只要"现在在观察哪件事"这一句文案：入参就用托盘的轻量状态，
// 不必要求完整的 ServiceState（否则 tray.ts 的 labels 类型就配不上）。
function activityLabel(s: TrayState): string {
  const a = (s.activity || [])[0]
  if (!a) return s.probe?.running ? '正在检测模型…' : s.message || '正在启动…'
  return activityText(a as never) || s.message || '…'
}

function publish() {
  // shuttingDown 随 state 一起广播：渲染层读到就盖"正在退出"遮罩，
  // 让停服务/释放端口的过程可见，而不是点了关闭就没反应。
  if (window && !window.isDestroyed()) window.webContents.send('state', { ...state, actionBusy, shuttingDown: quitting })
  updateTrayMenu(tray, state as TrayState, actionBusy,
    { show: '打开控制面板', quit: `退出 ${APP_NAME}`, activity: activityLabel },
    { show: showWindow, quit: () => app.quit(), action: (name, value) => trayAction(name, value), settings: openSettings })
}

async function readState() {
  try {
    const value = JSON.parse(await fs.readFile(path.join(dataDir, 'status.json'), 'utf8')) as ServiceState
    // pid 对不上说明这份状态是别的实例（或上一次运行）留下的，不认。
    if (value.pid === service?.pid && !quitting) { state = value; publish() }
  } catch { /* status.json 尚未生成，属正常 */ }
}

async function callService(name: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const key = (await fs.readFile(path.join(dataDir, 'api-key'), 'utf8')).trim()
  const response = await fetch(`http://127.0.0.1:${servicePort}/admin/${name}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(150000),
  })
  const result = await response.json() as Record<string, unknown> & { error?: { message?: string } }
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`)
  await readState()
  return result
}

async function action(name: ActionName, value: unknown): Promise<Record<string, unknown>> {
  // 退出确认的两条回调：渲染层的确认弹窗点完按钮回这里，唤醒 before-quit 里等决定的流程。
  if (name === 'quit-confirm') { quitResolver?.({ remove: (value as { remove?: boolean })?.remove === true }); return {} }
  if (name === 'quit-cancel') { quitResolver?.({ remove: false, cancelled: true }); return {} }
  // 引导式接入（Trae）的"复制密钥"：口令照旧不下发到页面，只进剪贴板。
  if (name === 'copy-bridge-key' || name === 'copy-sensenova-key' || name === 'copy-atomcode-key' || name === 'copy-agnes-key') {
    const fileMap: Record<string, string> = { 'copy-bridge-key': 'api-key', 'copy-sensenova-key': 'sensenova.key', 'copy-atomcode-key': 'atomcode-key', 'copy-agnes-key': 'agnes.key' }
    const text = (await fs.readFile(path.join(dataDir, fileMap[name]), 'utf8')).trim()
    clipboard.writeText(text)
    return { copied: true }
  }
  if (state.configSearch?.running) throw new Error('请等待配置查找完成')
  // 「停止检测」必须在检测进行中可用——它正是为了中断检测而存在的，不能被
  // 「请等待服务就绪」「检测正在进行」这类门禁拦住。直接透传给服务层。
  if (name === 'probe-stop') return await callService('probe-stop', {})
  if (actionBusy) throw new Error('请等待当前操作完成')
  // 服务启停归主进程管（子进程在这儿），不受「服务是否 ready」的门禁约束：
  // 停止恰恰要在运行时可用；启动恰恰要在停止时才允许。
  if (name === 'service-stop') {
    actionBusy = name; publish()
    try {
      await stopService()
      state = { ...state, phase: 'stopped', message: '本地服务已停止', endpoint: undefined, pid: undefined, probe: { running: false }, actionBusy: undefined }
      return {}
    } finally { actionBusy = false; publish() }
  }
  if (name === 'service-start') {
    if (state.phase !== 'stopped') throw new Error('本地服务已在运行，无需重复启动')
    actionBusy = name; publish()
    try {
      state = { ...state, phase: 'starting', message: '正在启动隔离模型服务', endpoint: undefined }
      publish()
      await startService()
      return {}
    } finally { actionBusy = false; publish() }
  }
  if (name === 'restart') {
    actionBusy = name; publish()
    try {
      await restartService()
      return {}
    } finally { actionBusy = false; publish() }
  }
  // 选路径只是唤起系统对话框，不碰服务、也不写盘；返回路径交给渲染层统一提交 settings。
  // 放在 ready 门禁之前：服务没起来时也应该能先把位置改好。
  if (name === 'pick-target-path') {
    const spec = (value && typeof value === 'object' ? value : {}) as { target?: string }
    const target = spec.target || ''
    const labels: Record<string, string> = {
      workbuddy: 'WorkBuddy 的 models.json',
      dsh: 'DSH 数据目录（内含 profiles/）',
      mofang: '墨坊的 config.json',
      qoder: 'Qoder 的 settings.json',
      trae: 'Trae 的 state.vscdb（SQLite 数据库）',
    }
    if (!labels[target]) throw new Error('无效的写入目标')
    const isDir = target === 'dsh'
    const selection = await dialog.showOpenDialog({
      title: '选择' + labels[target],
      message: isDir ? '请选择 DSH 实际使用的数据目录（下面应有 profiles 子目录）。' : '请选择该客户端实际使用的配置文件。',
      properties: isDir ? ['openDirectory'] : ['openFile'],
      ...(isDir ? {} : { filters: target === 'trae' ? [{ name: 'SQLite 数据库', extensions: ['*'] }] : [{ name: 'JSON 配置', extensions: ['json'] }] }),
    })
    if (selection.canceled || !selection.filePaths.length) return { canceled: true }
    return { target, path: selection.filePaths[0] }
  }
  // 两种占位分开说：检测在跑就说检测，服务没就绪就说服务——以前混成一句
  // "请等待服务启动和检测完成"，服务明明运行中却提"启动"，用户当成 bug 上报过。
  if (state.probe?.running) throw new Error('模型检测正在进行，结束后才能继续')
  if (state.phase !== 'ready' && !(name === 'system-proxy' && state.phase === 'error'))
    throw new Error(state.phase === 'reading' ? '正在重读模型目录，请稍候' : '请等待服务就绪后再操作')
  if (name === 'inspect-targets') return await callService('inspect-targets')
  // 日日新 / AtomCode 与普通动作共用主进程忙碌门禁，避免并发选择、安装或登录。
  if (name.startsWith('sn-') || name.startsWith('ac-') || name.startsWith('ag-')) {
    actionBusy = name; publish()
    try {
      if (name.startsWith('sn-')) return await actionSensenova(name, value)
      if (name.startsWith('ag-')) return await actionAgnes(name, value)
      return await actionAtomcode(name, value)
    } finally { actionBusy = false; publish() }
  }
  if (name === 'settings') {
    const patch = (value && typeof value === 'object') ? value as Record<string, unknown> : {}
    const result = await callService('settings', patch)
    // 端口不是热参数：监听套接字定了就改不了。写完设置发现端口变了，就重启一次服务，
    // 而不是留一句"请自行重启"让用户去猜。
    const before = { port: servicePort, atomcodePort }
    const after = await loadServicePorts()
    if (after.port === before.port && after.atomcodePort === before.atomcodePort) return result
    await restartService()
    return { ...result, restarted: true, port: after.port, atomcodePort: after.atomcodePort }
  }
  if (name === 'clear-cache') return await callService('clear-cache')
  actionBusy = name; publish()
  try {
    let modelsFile: string | undefined
    // Windows 上先尝试自动查找配置：找到就转成 import，没找到再让用户手动选。
    // 这段只针对 WorkBuddy 的 models.json；DSH / 墨坊 / Qoder / Trae 各有自己的配置文件，不走查找。
    if (process.platform === 'win32' && state.target !== 'dsh' && state.target !== 'mofang' && state.target !== 'qoder' && state.target !== 'trae' && (name === 'find-config' || (name === 'import' && (!state.modelsFile || !(await fs.stat(state.modelsFile).catch(() => null))?.isFile())))) {
      let found = state.configSearch
      if (name === 'find-config' || !found?.candidates?.length) {
        found = await callService('find-config') as never as ServiceState['configSearch']
      }
      const candidates = found?.candidates || []
      if (candidates.length) {
        // 多个候选里取"校验前最后访问时间"最新的那份：不再弹窗让用户挑。
        modelsFile = candidates[0]
      } else {
        await dialog.showMessageBox({ type: 'info', message: found?.errors?.length ? '自动查找未完成，请手动选择' : '自动查找未找到配置，请手动选择',
          detail: found?.errors?.join('\n') || '请先在 WorkBuddy 保存一个自定义模型，再重试。' })
      }
      name = modelsFile ? 'import' : 'choose-config'
    }
    if (process.platform === 'win32' && name === 'choose-config') {
      const selection = await dialog.showOpenDialog({ title: '选择 WorkBuddy 的 models.json', message: '请选择 WorkBuddy 实际使用的配置文件。首次使用请先在 WorkBuddy 保存一个自定义模型。', properties: ['openFile'], filters: [{ name: 'JSON 配置', extensions: ['json'] }] })
      if (selection.canceled || !selection.filePaths.length) return { canceled: true }
      modelsFile = selection.filePaths[0]
      name = 'import'
    }
    const body = name === 'system-proxy' ? { enabled: value }
      : name === 'selection' ? value as Record<string, unknown>
      : name === 'target' ? { target: value }
      : name === 'auto-locate-path' ? { target: value }
      : name === 'probe' && typeof value === 'string' ? { model: value }
      : modelsFile ? { modelsFile }
      : {}
    return await callService(name, body)
  } finally { actionBusy = false; publish() }
}

// 日日新动作：统一转发到服务层的 /admin/sensenova/*，主进程只管白名单与超时。
async function actionSensenova(name: string, value: unknown): Promise<Record<string, unknown>> {
  const route = name.slice(3);
  const body = route === 'save-key' ? { key: value }
    : route === 'save-base' ? { apiBase: value }
    : route === 'selection' ? { ids: value }
    // probe 必须带上 ids——漏传会让「检测选中」退化成全量检测（既有 bug，2026-12-29 复核发现）。
    : route === 'probe' ? { ids: value }
    : {};
  const key = (await fs.readFile(path.join(dataDir, 'api-key'), 'utf8')).trim();
  const response = await fetch(`http://127.0.0.1:${servicePort}/admin/sensenova/${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // 鉴权会把每个模型都真跑一遍，给足时间；其余是本地快操作。
    signal: AbortSignal.timeout(route === 'validate' || route === 'probe' ? 180000 : 20000),
  });
  const result = await response.json() as Record<string, unknown> & { error?: { message?: string } };
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  await readState();
  return result;
}

// Agnes 动作：统一转发到服务层的 /admin/agnes/*，与日日新同一套白名单与超时口径。
async function actionAgnes(name: string, value: unknown): Promise<Record<string, unknown>> {
  const route = name.slice(3);
  const body = route === 'save-key' ? { key: value }
    : route === 'save-base' ? { apiBase: value }
    : route === 'selection' ? { ids: value }
    : route === 'probe' ? { ids: value }
    : {};
  const key = (await fs.readFile(path.join(dataDir, 'api-key'), 'utf8')).trim();
  const response = await fetch(`http://127.0.0.1:${servicePort}/admin/agnes/${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(route === 'validate' || route === 'probe' ? 180000 : 20000),
  });
  const result = await response.json() as Record<string, unknown> & { error?: { message?: string } };
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  await readState();
  return result;
}

// AtomCode 动作：安装与登录可能跑几分钟，超时按动作区分，别用同一个数把安装误判成失败。
async function actionAtomcode(name: string, value: unknown): Promise<Record<string, unknown>> {
  const route = name.slice(3);
  const body = route === 'save-gateway' ? { gateway: value }
    : route === 'selection' || route === 'probe' ? { ids: value }
    : {};
  // probe 要对每个模型真发一轮检测，比快操作久；安装与登录可能跑几分钟，超时按动作区分。
  const limit = route === 'install' ? 320000 : route === 'login' ? 200000 : route === 'probe' ? 180000 : 60000;
  const key = (await fs.readFile(path.join(dataDir, 'api-key'), 'utf8')).trim();
  const response = await fetch(`http://127.0.0.1:${servicePort}/admin/atomcode/${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(limit),
  });
  const result = await response.json() as Record<string, unknown> & { error?: { message?: string } };
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  await readState();
  return result;
}

async function trayAction(name: string, value?: unknown) {
  try {
    const result = await action(name as ActionName, value)
    // 写入/切换的结果由页面用浮层通知呈现：模态框每次都要用户点一下，属于纯打断。
    // 只有「选文件」这类需要用户当场知道结果的动作还留对话框。
    if (['choose-config', 'find-config'].includes(name) && !(result as { canceled?: boolean }).canceled) {
      await dialog.showMessageBox({
        type: 'info', title: APP_NAME,
        message: (result as { changed?: boolean }).changed === false ? '配置已是最新' : '写入完成',
        detail: importMessage(result as { changed?: boolean, count?: number, target?: string }),
      })
    }
  } catch (e) {
    await dialog.showMessageBox({ type: 'error', title: APP_NAME, message: '操作失败', detail: (e as Error).message })
  }
}

function ensureWindow(): BrowserWindow {
  if (window && !window.isDestroyed()) return window
  // 按屏幕工作区自适应，让模型清单尽量铺满内容。
  // 用户反馈窗口偏窄：左右余量从 120 收到 60，上限从 1360 提到 1560。
  const workArea = screen.getPrimaryDisplay().workArea
  const width = Math.min(1560, Math.max(1200, workArea.width - 60))
  const height = Math.min(940, Math.max(780, workArea.height - 80))
  // 窗口/任务栏(运行态)图标:打包版从 resources 读(build.icon.png 经 extraResources
  // 落在 resources/icon.png);开发模式用仓库里的原图。exe 本体的图标(桌面快捷方式/
  // 文件管理器显示的那个)是另一回事——由 rcedit 嵌入,见 build-win.mjs 的说明。
  const windowIcon = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(__dirname, '../../build/icon.png')
  window = new BrowserWindow({
    width, height, minWidth: 1000, minHeight: 680, title: APP_NAME,
    ...(existsSync(windowIcon) ? { icon: windowIcon } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7',
    // 标题栏并入应用第一行（接入行）：原生最小化/最大化/关闭画在右上角，
    // 省掉一整条只放三个按钮的系统标题栏。高度与渲染层 .app-header 对齐。
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...titleBarColors(nativeTheme.shouldUseDarkColors), height: 52 },
    webPreferences: { preload: path.join(__dirname, '../preload/index.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  window.setMenu(null)
  // 临时诊断：把渲染进程的报错转发到主进程终端（dev 排白屏用，定位后可移除）。
  window.webContents.on('console-message', (_event, level, message, lineNumber, sourceId) => {
    if (level >= 2) console.log(`[renderer:${level === 3 ? 'error' : 'warn'}] ${message} @ ${sourceId.split(/[\\/]/).pop()}:${lineNumber}`)
  })
  // 不承载远端内容：不在 Electron 里开新窗口；但官网链接（管理页/文档）
  // 需要能唤起系统浏览器，白名单内的 https 交给 shell.openExternal，其余一律拒绝。
  window.webContents.setWindowOpenHandler(({ url }) => {
    const allowed = isAllowedExternal(url)
    if (allowed) shell.openExternal(allowed)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.on('close', event => {
    if (mayQuit) return
    // 关窗口 = 退出软件。先 preventDefault 再走正常退出流程：
    // 让服务有时间收摊（停本地端口、结束运行时），而不是留下一个占内存的孤儿进程。
    event.preventDefault()
    app.quit()
  })
  window.on('blur', () => window?.webContents.send('dismiss-details'))
  if (process.env['ELECTRON_RENDERER_URL']) window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else window.loadFile(path.join(__dirname, '../renderer/index.html'))
  return window
}

function showWindow() {
  const current = ensureWindow()
  current.show(); current.focus()
}

// 托盘 / 快捷键要求打开设置：窗口可能是刚建出来的，等它加载完再发，
// 否则消息会早于渲染层的监听注册，点一下等于没点。
function openSettings() {
  const fresh = !window || window.isDestroyed()
  showWindow()
  const send = () => window?.webContents.send('open-settings')
  if (fresh) window?.webContents.once('did-finish-load', send)
  else send()
}

async function startService() {
  await fs.mkdir(dataDir, { recursive: true })
  log = createWriteStream(path.join(dataDir, 'app.log'), { flags: 'a' })
  // 用 Electron 自带的 Node 跑后台服务：最终用户不需要另装 Node。
  service = fork(path.join(__dirname, '../service/main.mjs'), [], {
    execPath: process.execPath, execArgv: [],
    // 端口按设置算好后传下去：服务只认环境变量，不必自己再解析一遍设置。
    env: {
      ...process.env, ELECTRON_RUN_AS_NODE: '1', MOBRIDGE_DATA_DIR: dataDir,
      // 主进程总会传数据目录；只有用户未覆盖默认目录时才允许登记真实家族 registry。
      // 隔离/测试数据目录不得覆盖真实 registry 分片。
      MOBRIDGE_REGISTRY: process.env.MOBRIDGE_DATA_DIR ? '0' : (process.env.MOBRIDGE_REGISTRY ?? '1'),
      MOBRIDGE_PORT: String(servicePort), MOBRIDGE_ATOMCODE_PORT: String(atomcodePort),
      MOBRIDGE_CHANGELOG: app.isPackaged ? path.join(process.resourcesPath, 'changelog.md') : path.join(app.getAppPath(), 'CHANGELOG.md'),
      // 版本号单一真源是 package.json（app.getVersion 读它）：服务层状态里显示的
      // 应用版本从环境变量拿，不再自己写死一份——发版只改 package.json 一处。
      MOBRIDGE_VERSION: app.getVersion(),
    },
    cwd: dataDir, windowsHide: true, silent: true,
  })
  service.stdout?.pipe(log, { end: false })
  service.stderr?.pipe(log, { end: false })
  service.on('error', error => { state = { ...state, phase: 'error', message: error.message }; publish() })
  service.on('exit', code => {
    if (!quitting) { state = { ...state, phase: 'error', message: `服务已退出（${code}），请退出后重新启动应用` }; publish() }
  })
  timer = setInterval(readState, 500)
}

async function restartService() {
  await stopService()
  state = { phase: 'starting', message: '正在启动隔离模型服务', models: [], modelResults: {} }
  publish()
  await startService()
}

async function stopService() {
  clearInterval(timer)
  if (service && service.exitCode === null && service.signalCode === null) {
    const child = service
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    // 走 IPC 让服务自己收摊：停本地端口、结束运行时、把状态与缓存落盘。
    if (child.connected) child.send('shutdown')
    // 8 秒足够它把该写的写完。关窗口的人不该为一次退出干等——等不到就直接收掉，
    // 反正客户端配置在退出时已经不再被改动（见服务层 shutdown 的说明）。
    const finished = await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 8000))])
    if (!finished) {
      if (process.platform === 'win32') await new Promise<void>(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve()))
      else child.kill('SIGKILL')
    }
  }
  log?.end()
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', showWindow)
  app.on('activate', showWindow)
  // 关窗即退出：真正推下去的是 before-quit 里的收摊流程，
  // 这里留空是为了不让 Electron 的默认行为抢先退一半。
  app.on('window-all-closed', () => {})
  // 退出三段状态机：none → confirming（页面弹确认框）→ running（收摊）。
  // 为什么每次退出都要确认：转发口一关，客户端里指向它的模型立刻全部失联
  // ——用户没被告知这件事，回头只会以为"客户端坏了"。确认框由渲染层用
  // Naive UI 组件呈现（系统对话框样式突兀），带"同时移除墨桥写入的模型"勾选。
  let quitStage: 'none' | 'confirming' | 'running' = 'none'
  // 当前目标里走本机转发口的条目数（OpenCode / AtomCode 两线；日日新直连不受影响）。
  function bridgeDependentCount(): number {
    if (state.phase !== 'ready') return 0
    const sources = state.targets?.[state.target || 'workbuddy']?.sources
    return (sources?.opencode?.count ?? 0) + (sources?.atomcode?.count ?? 0)
  }
  // 摘掉走转发口的两条线（OpenCode / AtomCode）。日日新直连的条目刻意保留——
  // 它们退出后依然可用，摘了反而是损失。失败不拦退出：条目留着下次清理。
  async function removeBridgeEntries() {
    try { await callService('remove') } catch { /* 服务可能已停，条目留给下次清理 */ }
    try { await callService('atomcode/remove') } catch { /* 同上 */ }
  }
  app.on('before-quit', event => {
    if (mayQuit) return
    event.preventDefault()
    // 确认框开着或收摊已在跑：拦住重复的 quit 请求，等流程自己走完。
    if (quitStage !== 'none') return
    quitStage = 'confirming'
    void (async () => {
      // 交给渲染层弹 Naive UI 确认框；页面不在（托盘退出且从未开窗）就直接退。
      let decision: { remove: boolean, cancelled?: boolean } | null = null
      const bridgeCount = bridgeDependentCount()
      if (window && !window.isDestroyed()) {
        const decided = await new Promise<{ remove: boolean, cancelled?: boolean } | null>(resolve => {
          quitResolver = resolve
          window!.webContents.send('quit-request', { bridgeCount, target: state.target || 'workbuddy' })
          // 页面 15 秒不答（卡死/后台节流）按"直接退出"走，别让用户被锁死。
          setTimeout(() => { if (quitResolver === resolve) { quitResolver = null; resolve(null) } }, 15000)
        })
        quitResolver = null
        if (decided?.cancelled) {
          // 用户点了取消：留在应用。quitStage 归位，下次关闭重新走确认。
          quitStage = 'none'
          return
        }
        decision = decided ?? { remove: false }
      } else {
        decision = { remove: false }
      }
      // 先亮"正在退出"遮罩再动配置/服务：摘条目 + 停端口可能好几秒，
      // 期间窗口必须明确说"在收摊"，而不是看起来像卡死。
      quitting = true
      state = { ...state, message: '正在退出：停止后台服务、释放本机端口…' }
      publish()
      const overlayShownAt = Date.now()
      if (decision.remove) await removeBridgeEntries()
      await stopService().catch(() => {})
      // 收摊太快用户感知不到：遮罩至少亮 3 秒，让"退出发生了"这件事被看见。
      const remaining = 3000 - (Date.now() - overlayShownAt)
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining))
      quitStage = 'running'
      // 兜底闸：不管服务卡在哪一步，20 秒后一律退出。
      const watchdog = setTimeout(() => { mayQuit = true; app.exit(0) }, 20000 - (Date.now() - overlayShownAt))
      mayQuit = true
      app.quit()
      void watchdog
    })()
  })
  app.whenReady().then(async () => {
    // 数据目录默认 MoBridge：无缝继承已保存的 API Key、
    // 勾选记录与写入状态；如需隔离可用 MOBRIDGE_DATA_DIR 覆盖。
    dataDir = process.env.MOBRIDGE_DATA_DIR || dataDirectory()
    await loadAppSettings()
    // 端口要在 fork 之前算好：服务只认环境变量，不会自己去读设置。
    await loadServicePorts()
    // 只在用户选过"开机自启"时回写注册表：关着的时候回写等于替用户重新注册，
    // 用户若在任务管理器里手工关过，这里不该把它偷偷打开。
    if (appSettings.autoLaunch) applyAutoLaunch(true)
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: APP_NAME, submenu: [{ label: `退出 ${APP_NAME}`, role: 'quit' }] },
      { label: '编辑', submenu: [{ label: '复制', role: 'copy' }, { label: '全选', role: 'selectAll' }] },
    ]))
    app.setPath('userData', dataDir)

    ipcMain.handle('action', async (event, name: string, value: unknown) => {
      // 只接受控制面板主框架发来的请求：iframe 或别处的脚本一律拒绝。
      if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('拒绝未知来源')
      if (!ACTIONS.includes(name as ActionName)) return { ok: false, error: '未知操作' }
      try {
        const result = await action(name as ActionName, value)
        return { ok: true, result }
      } catch (error) {
        return { ok: false, error: (error as Error).message }
      }
    })
    // 应用行为设置：读一次拿全量（含系统真实状态），写只发改动项。
    ipcMain.handle('app-settings', (event) => {
      if (event.sender !== window?.webContents) throw new Error('拒绝未知来源')
      return appSettingsInfo()
    })
    ipcMain.handle('set-app-settings', async (event, patch: unknown) => {
      if (event.sender !== window?.webContents) throw new Error('拒绝未知来源')
      const info = await applyAppSettings(patch)
      publish()
      return info
    })
    // 官网链接：页面按钮显式走这个通道（window.open 已被 deny，双保险）。
    ipcMain.handle('open-external', (_event, url: string) => {
      const allowed = isAllowedExternal(url)
      if (allowed) shell.openExternal(allowed)
      return { ok: !!allowed }
    })
    // 主题三态：渲染层主导 UI 主题，主进程同步 nativeTheme 让窗口标题栏跟随。
    ipcMain.handle('set-theme-source', (_event, choice: string) => {
      if (['system', 'dark', 'light'].includes(choice)) nativeTheme.themeSource = choice as 'system' | 'dark' | 'light'
      return { ok: true, dark: nativeTheme.shouldUseDarkColors }
    })
    nativeTheme.on('updated', () => {
      if (window && !window.isDestroyed()) window.webContents.send('native-theme-changed', nativeTheme.shouldUseDarkColors)
      // 标题栏按钮随主题换色：窗口底色变化时 overlay 若还停在旧色，会留一圈突兀的色块。
      try {
        if (process.platform === 'win32' && window && !window.isDestroyed()) {
          window.setTitleBarOverlay(titleBarColors(nativeTheme.shouldUseDarkColors))
        }
      } catch { /* 旧版系统不支持动态改色，保持初始色即可 */ }
    })

    tray = createTray(showWindow, (name, value) => trayAction(name, value))
    ensureWindow()
    publish()
    // 跟着开机一起起来的（或带 --hidden 的）不抢屏幕：窗口照建，但先不显示，
    // 渲染层照样收状态，用户从托盘点开就是实时画面。
    const openedAtLogin = (() => { try { return app.getLoginItemSettings().wasOpenedAtLogin === true } catch { return false } })()
    const quiet = (process.argv.includes('--hidden') || openedAtLogin) && appSettings.startHidden
    if (!quiet) showWindow()
    await startService()
  }).catch(error => { dialog.showErrorBox('启动失败', error.message); app.quit() })
}
