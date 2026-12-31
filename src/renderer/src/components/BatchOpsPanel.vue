<template>
  <NModal :show="show" :mask-closable="!busy" :close-on-esc="!busy" @update:show="(v: boolean) => emit('close')">
    <div class="bo-panel glass" role="dialog" :aria-label="mode === 'probe' ? '检测所有接入模型' : '写入所有接出方'">
      <header class="bo-head">
        <div>
          <h3>{{ mode === 'probe' ? '检测所有接入模型' : '写入所有接出方' }}</h3>
          <p class="bo-sub">
            {{ mode === 'probe'
              ? 'OpenCode / AtomCode / 日日新 / Agnes 四条线并行重新获取模型列表并逐个检测可用性。'
              : '把当前勾选的模型写入 WorkBuddy / DSH / 墨坊 / Qoder，只替换墨桥写入的条目（Trae 为引导式接入）。' }}
          </p>
        </div>
        <NButton size="tiny" quaternary :disabled="busy" @click="emit('close')">关闭</NButton>
      </header>

      <div class="bo-body">
        <!-- 检测模式：三渠道实时进度 -->
        <template v-if="mode === 'probe'">
          <div v-for="row in probeRows" :key="row.key" class="bo-row" :class="{ done: row.done }">
            <div class="bo-row-head">
              <span class="bo-row-name">{{ row.label }}</span>
              <span class="bo-badge" :class="row.state">{{ row.stateText }}</span>
            </div>
            <div v-if="row.total" class="bo-progress">
              <div class="bo-bar"><i :style="{ width: row.pct + '%' }" /></div>
              <span class="bo-count">{{ row.done }}/{{ row.total }}<template v-if="row.current"> · {{ row.current }}</template></span>
            </div>
            <p v-else class="bo-muted">{{ row.hint || '等待检测' }}</p>
          </div>
        </template>

        <!-- 写入模式：四目标逐项状态 -->
        <template v-else>
          <div v-for="row in writeRows" :key="row.target" class="bo-row" :class="{ done: row.finished }">
            <div class="bo-row-head">
              <span class="bo-row-name">{{ TARGET_LABELS[row.target] }}</span>
              <span class="bo-badge" :class="row.state">{{ row.stateText }}</span>
            </div>
            <!-- 文件路径 -->
            <p class="bo-file" v-if="filePathOf(row.target)">{{ filePathOf(row.target) }}</p>
            <!-- 已有条目提示 -->
            <p v-if="!row.finished && existingCount(row.target) > 0" class="bo-existing">
              已有 {{ existingCount(row.target) }} 条墨桥条目，写入后将替换
            </p>
            <div v-if="row.channels.length" class="bo-channels">
              <span v-for="ch in row.channels" :key="ch.key" class="bo-channel" :class="ch.state">
                {{ CHANNEL_LABELS[ch.key] }}：{{ ch.text }}
              </span>
            </div>
          </div>
        </template>
      </div>

      <footer class="bo-foot">
        <span class="bo-note">{{ busy ? '执行中，完成前不能关闭' : (mode === 'write' && writeResult ? '写入完成，3 秒后自动关闭' : '检测完成后自动关闭；逐组回报失败项。') }}</span>
        <NButton v-if="mode === 'write' && !busy && !writeResult" size="small" type="primary" @click="emit('run')">
          {{ hasExisting ? '确认写入（将替换已有条目）' : '确认写入' }}
        </NButton>
        <NButton v-if="mode === 'probe' && !busy" size="small" type="error" ghost @click="emit('stop')">停止检测</NButton>
        <NButton v-if="!busy" size="small" quaternary @click="emit('close')">关闭</NButton>
        <NButton v-else size="small" quaternary disabled>执行中…</NButton>
      </footer>
    </div>
  </NModal>
</template>

<script setup lang="ts">
// 批量操作统一弹窗：检测全部（三渠道实时进度）/ 写入全部（四目标逐项状态）。
// 与「移除全部」同款交互——批量操作的进度不该挤在底部单条进度条里，
// 逐项状态一目了然，完成前可看、失败可辨。
import { computed } from 'vue'
import { NButton, NModal } from 'naive-ui'

const props = defineProps<{
  show: boolean
  mode: 'probe' | 'write'
  busy: boolean
  /** 检测模式：state.probe / atomcode.probeProgress / sensenova.probeProgress 的快照 */
  state: Record<string, any>
  /** 写入模式：batchWrite 进度快照（执行中） */
  batchWrite: { running: boolean, done: number, total: number, summary: Array<Record<string, any>> } | null
  /** 写入模式：完成后保存的结果（后端 batchWrite 会清空，弹窗靠这个展示明细） */
  writeResult: Array<Record<string, any>> | null
}>()
const emit = defineEmits<{ close: [], run: [], stop: [] }>()

const TARGET_LABELS: Record<string, string> = { workbuddy: 'WorkBuddy', dsh: 'DSH', mofang: '墨坊', qoder: 'Qoder', trae: 'Trae' }
const CHANNEL_LABELS: Record<string, string> = { opencode: 'OC 线', atomcode: 'AC 线', sensenova: 'SN 线', agnes: 'AG 线' }

const probeRows = computed(() => {
  const s = props.state
  const probe = (s.probe || {}) as { running?: boolean, current?: string, total?: number, done?: number }
  const ac = (s.atomcode || {}) as { probeProgress?: { done: number, total: number } | null, loggedIn?: boolean, models?: any[] }
  const sn = (s.sensenova || {}) as { probeProgress?: { done: number, total: number } | null, keyPresent?: boolean, validated?: boolean }
  const ag = (s.agnes || {}) as { probeProgress?: { done: number, total: number } | null, keyPresent?: boolean, validated?: boolean }
  const rows = [
    {
      key: 'opencode', label: 'OpenCode 线',
      total: Number(probe.total) || 0, done: Number(probe.done) || 0,
      current: String(probe.current || '').replace(/^opencode\//, ''),
      state: probe.running ? 'run' : probe.total ? 'ok' : 'na',
      stateText: probe.running ? '检测中' : probe.total ? '完成' : '未接入',
      hint: '未安装 OpenCode 运行时',
      pct: 0,
    },
    {
      key: 'atomcode', label: 'AtomCode 线',
      total: ac.probeProgress?.total || 0, done: ac.probeProgress?.done || 0,
      current: '',
      state: ac.probeProgress ? (ac.probeProgress.done >= ac.probeProgress.total ? 'ok' : 'run') : (ac.loggedIn ? 'wait' : 'na'),
      stateText: ac.probeProgress ? (ac.probeProgress.done >= ac.probeProgress.total ? '完成' : '检测中') : (ac.loggedIn ? '待检测' : '未接入'),
      hint: ac.loggedIn ? undefined : '未安装或未登录 AtomCode',
      pct: 0,
    },
    {
      key: 'sensenova', label: '日日新线',
      total: sn.probeProgress?.total || 0, done: sn.probeProgress?.done || 0,
      current: '',
      state: sn.probeProgress ? (sn.probeProgress.done >= sn.probeProgress.total ? 'ok' : 'run') : (sn.keyPresent ? 'wait' : 'na'),
      stateText: sn.probeProgress ? (sn.probeProgress.done >= sn.probeProgress.total ? '完成' : '检测中') : (sn.keyPresent ? '待检测' : '未接入'),
      hint: sn.keyPresent ? undefined : '尚未配置 API Key',
      pct: 0,
    },
    {
      key: 'agnes', label: 'Agnes 线',
      total: ag.probeProgress?.total || 0, done: ag.probeProgress?.done || 0,
      current: '',
      state: ag.probeProgress ? (ag.probeProgress.done >= ag.probeProgress.total ? 'ok' : 'run') : (ag.keyPresent ? 'wait' : 'na'),
      stateText: ag.probeProgress ? (ag.probeProgress.done >= ag.probeProgress.total ? '完成' : '检测中') : (ag.keyPresent ? '待检测' : '未接入'),
      hint: ag.keyPresent ? undefined : '尚未配置 API Key',
      pct: 0,
    },
  ]
  for (const row of rows) row.pct = row.total ? Math.round((row.done / row.total) * 100) : 0
  return rows
})

const writeRows = computed(() => {
  const targets = ['workbuddy', 'dsh', 'mofang', 'qoder', 'trae'] as const
  // 执行中用 batchWrite，完成后用 writeResult（后端会清空 batchWrite）
  const summary = props.batchWrite?.summary || props.writeResult || []
  return targets.map(target => {
    // Trae 是引导式接入，不参与写入全部
    if (target === 'trae') {
      return { target, channels: [] as Array<{ key: string, state: string, text: string }>, finished: true, state: 'na', stateText: '引导式接入' }
    }
    const row = summary.find(r => r.target === target)
    const channels: Array<{ key: string, state: string, text: string }> = []
    for (const key of ['opencode', 'atomcode', 'sensenova', 'agnes'] as const) {
      const hit = row?.[key] as Record<string, unknown> | undefined
      if (!hit) continue
      if ('error' in hit) channels.push({ key, state: 'err', text: '失败：' + String(hit.error).slice(0, 20) })
      else channels.push({ key, state: 'ok', text: `写入 ${hit.count ?? 0} 条` })
    }
    const finished = !!row
    return {
      target, channels,
      finished,
      state: finished ? 'ok' : props.batchWrite?.running ? 'run' : 'wait',
      stateText: finished ? '完成' : props.batchWrite?.running ? `写入中 ${props.batchWrite.done}/${props.batchWrite.total}` : '待写入',
    }
  })
})

// 文件路径（写入前展示）
function filePathOf(target: string): string {
  const tp = (props.state as any).targetPaths?.[target] as { resolved?: string, exists?: boolean } | undefined
  return tp?.resolved || ''
}
// 已有条目数（写入前展示"将替换"提示）
function existingCount(target: string): number {
  const t = (props.state as any).targets?.[target] as { owned?: number } | undefined
  return t?.owned || 0
}
// 是否有目标已有条目（确认按钮文案）
const hasExisting = computed(() =>
  ['workbuddy', 'dsh', 'mofang', 'qoder'].some(t => existingCount(t) > 0)
)
</script>

<style scoped>
.bo-panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(560px, calc(100vw - 48px)); display: flex; flex-direction: column; border-radius: 12px; padding: 16px 18px; max-height: calc(100vh - 96px); }
.bo-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.bo-head h3 { margin: 0; font-size: 15px; }
.bo-sub { margin: 4px 0 0; font-size: 11.5px; color: var(--muted); line-height: 1.5; }
.bo-body { flex: 1 1 auto; overflow-y: auto; margin: 12px 0; display: flex; flex-direction: column; gap: 8px; }
.bo-row { border: 1px solid var(--subtle-line); border-radius: 8px; padding: 8px 10px; }
.bo-row.done { opacity: .75; }
.bo-row-head { display: flex; align-items: center; justify-content: space-between; }
.bo-row-name { font-size: 12.5px; font-weight: 600; }
.bo-badge { font-size: 10.5px; border-radius: 999px; padding: 1px 8px; }
.bo-badge.run { color: var(--accent-text); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.bo-badge.ok { color: var(--success-text); background: color-mix(in srgb, var(--success-dot) 12%, transparent); }
.bo-badge.na, .bo-badge.wait { color: var(--disabled-text); background: var(--surface-2, var(--surface)); }
.bo-badge.err { color: var(--error-text); background: color-mix(in srgb, var(--error-dot) 12%, transparent); }
.bo-progress { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
.bo-bar { flex: 1 1 auto; height: 4px; border-radius: 2px; background: var(--table-heading); overflow: hidden; }
.bo-bar i { display: block; height: 100%; background: var(--accent); border-radius: 2px; transition: width .3s; }
.bo-count { font-size: 11px; color: var(--muted); white-space: nowrap; }
.bo-muted { margin: 4px 0 0; font-size: 11px; color: var(--disabled-text); }
.bo-file { margin: 4px 0 0; font-size: 10.5px; color: var(--disabled-text); word-break: break-all; }
.bo-existing { margin: 3px 0 0; font-size: 11px; color: var(--warning-text); }
.bo-channels { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 5px; }
.bo-channel { font-size: 11px; color: var(--muted); }
.bo-channel.ok { color: var(--success-text); }
.bo-channel.err { color: var(--error-text); }
.bo-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; border-top: 1px solid var(--subtle-line); padding-top: 12px; }
.bo-note { font-size: 11px; color: var(--muted); }
</style>
