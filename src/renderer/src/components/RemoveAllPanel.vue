<template>
  <NModal :show="show" @update:show="(v: boolean) => emit('close')">
    <div class="ra-panel glass" role="dialog" aria-label="全部移除确认">
      <header class="ra-head">
        <div>
          <h3>全部移除墨桥写入的配置</h3>
          <p class="ra-sub">按「渠道 × 客户端」逐组摘除墨桥写入的条目；你手写的配置不受影响。</p>
        </div>
        <NButton size="tiny" quaternary @click="emit('close')">关闭</NButton>
      </header>

      <div class="ra-body">
        <!-- 第一步：体检清单——移除前先看清"现在写了哪些、写在哪儿" -->
        <section class="ra-sec">
          <div class="ra-sec-head">
            <h4>当前写入状态</h4>
            <NButton size="tiny" quaternary :loading="loading" @click="load">刷新</NButton>
          </div>
          <p v-if="loadError" class="ra-error">{{ loadError }}</p>
          <p v-else-if="!report" class="ra-muted">正在读取当前写入状态…</p>
          <div v-else class="ra-targets">
            <div v-for="(label, key) in TARGET_LABELS" :key="key" class="ra-target" :class="{ off: !report[key]?.available }">
              <div class="ra-target-head">
                <span class="ra-target-name">{{ label }}</span>
                <span class="ra-badge" :class="report[key]?.available ? 'on' : 'off'">{{ report[key]?.available ? '已接入' : '未接入' }}</span>
              </div>
              <p v-if="report[key]?.ids?.length" class="ra-ids">{{ report[key].ids.join(' · ') }}</p>
              <p v-else class="ra-muted">没有墨桥条目</p>
              <p v-if="report[key]?.file" class="ra-file">{{ report[key].file }}</p>
            </div>
          </div>
        </section>

        <!-- 第二步：执行结果——逐组回报 -->
        <section v-if="summary" class="ra-sec">
          <div class="ra-sec-head"><h4>移除结果</h4></div>
          <div class="ra-summary">
            <p v-for="(row, i) in summary" :key="i" class="ra-row" :class="{ skip: row.skipped, ok: row.changed, noop: !row.changed && !row.skipped }">
              <span class="ra-row-name">{{ CHANNEL_LABELS[row.channel] || row.channel }} × {{ TARGET_LABELS[row.target] || row.target }}</span>
              <span v-if="row.skipped" class="ra-row-state">跳过：{{ row.skipped }}</span>
              <span v-else-if="row.changed" class="ra-row-state">已移除 {{ row.count ?? 0 }} 条</span>
              <span v-else class="ra-row-state">本来就没有条目，未改动</span>
            </p>
          </div>
        </section>
      </div>

      <footer class="ra-foot">
        <span class="ra-note">{{ busy ? '执行中，完成前不能关闭' : (summary ? '已移除全部条目，无需重复操作' : '执行后不可恢复；执行中会逐组跳过失败项并在上方回报。') }}</span>
        <NButton v-if="!summary" size="small" type="error" :loading="busy" :disabled="!!loadError || !report"
          @click="confirm ? run() : arm()">
          {{ confirm ? '确认移除全部？' : '移除全部' }}
        </NButton>
        <NButton v-else size="small" quaternary disabled>已全部移除</NButton>
      </footer>
    </div>
  </NModal>
</template>

<script setup lang="ts">
import { ref, watch, onUnmounted } from 'vue'
import { NButton, NModal } from 'naive-ui'
import { callAction } from '../composables/useService'
import { notifyFailure } from '../utils/errors'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ close: [] }>()

const TARGET_LABELS: Record<string, string> = { workbuddy: 'WorkBuddy', dsh: 'DSH', mofang: '墨坊', qoder: 'Qoder', trae: 'Trae' }
const CHANNEL_LABELS: Record<string, string> = { opencode: 'OpenCode 线', atomcode: 'AtomCode 线', sensenova: '日日新线', agnes: 'Agnes 线' }

const report = ref<Record<string, any> | null>(null)
const loadError = ref('')
const loading = ref(false)
const busy = ref(false)
const confirm = ref(false)
const summary = ref<Array<Record<string, any>> | null>(null)
let confirmTimer: number | null = null

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const envelope = await callAction('inspect-targets')
    if (!envelope.ok) throw new Error(envelope.error || '体检失败')
    report.value = (envelope.result || {}) as Record<string, any>
  } catch (e) {
    loadError.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

function arm() {
  confirm.value = true
  confirmTimer = window.setTimeout(() => { confirm.value = false }, 5000)
}

async function run() {
  if (confirmTimer) { window.clearTimeout(confirmTimer); confirmTimer = null }
  confirm.value = false
  busy.value = true
  try {
    const envelope = await callAction('remove-all', undefined, 60000)
    if (!envelope.ok) throw new Error(envelope.error || '移除失败')
    const result = (envelope.result || {}) as { ok?: boolean, summary?: Array<Record<string, any>> }
    summary.value = result.summary || []
    await load()
    if (result.ok === false) throw new Error(`有 ${result.summary?.filter(row => row.skipped).length || 0} 组移除失败，请查看逐组结果`)
  } catch (e) {
    notifyFailure(e)
  } finally {
    busy.value = false
  }
}

watch(() => props.show, open => {
  if (open) { summary.value = null; confirm.value = false; load() }
})

onUnmounted(() => { if (confirmTimer) window.clearTimeout(confirmTimer) })
</script>

<style scoped>
.ra-panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); width: min(720px, calc(100vw - 48px)); display: flex; flex-direction: column; border-radius: 12px; padding: 16px 18px; max-height: calc(100vh - 96px); }
.ra-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.ra-head h3 { margin: 0; font-size: 15px; }
.ra-sub { margin: 4px 0 0; font-size: 11.5px; color: var(--muted); }
.ra-body { flex: 1 1 auto; overflow-y: auto; margin: 12px 0; display: flex; flex-direction: column; gap: 14px; }
.ra-sec-head { display: flex; align-items: center; justify-content: space-between; }
.ra-sec-head h4 { margin: 0 0 6px; font-size: 12.5px; }
.ra-targets { display: flex; flex-direction: column; gap: 8px; }
.ra-target { border: 1px solid var(--subtle-line); border-radius: 8px; padding: 8px 10px; }
.ra-target.off { opacity: .55; }
.ra-target-head { display: flex; align-items: center; justify-content: space-between; }
.ra-target-name { font-size: 12.5px; font-weight: 600; }
.ra-badge { font-size: 10.5px; border-radius: 999px; padding: 1px 8px; }
.ra-badge.on { color: var(--success-text); background: color-mix(in srgb, var(--success-dot) 12%, transparent); }
.ra-badge.off { color: var(--disabled-text); background: var(--surface-2, var(--surface)); }
.ra-ids { margin: 4px 0 0; font-size: 11.5px; line-height: 1.5; }
.ra-file { margin: 3px 0 0; font-size: 10.5px; color: var(--disabled-text); word-break: break-all; }
.ra-muted { margin: 4px 0 0; font-size: 11.5px; color: var(--muted); }
.ra-error { margin: 4px 0 0; font-size: 12px; color: var(--error-text); }
.ra-summary { display: flex; flex-direction: column; gap: 4px; border: 1px solid var(--subtle-line); border-radius: 8px; padding: 8px 10px; }
.ra-row { display: flex; align-items: center; justify-content: space-between; margin: 0; font-size: 11.5px; }
.ra-row.ok .ra-row-state { color: var(--success-text); }
.ra-row.skip .ra-row-state { color: var(--warning-text); }
.ra-row.noop .ra-row-state { color: var(--muted); }
.ra-row-name { font-weight: 500; }
.ra-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; border-top: 1px solid var(--subtle-line); padding-top: 12px; }
.ra-note { font-size: 11px; color: var(--muted); }
</style>
