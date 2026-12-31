<template>
  <div class="plan" :class="{ 'rail-collapsed': railCollapsed }">
    <div class="plan-rail">
      <StepRail v-model:active="active" :steps="rail" :collapsed="railCollapsed" @toggle="toggleRail">
        <template #foot>
          Key 只存本机；检测和写入都用你自己的额度（免费用户每分钟 20 次请求）。
        </template>
      </StepRail>
    </div>

    <div class="plan-main">
      <header v-if="active === 'key'" class="stage-head">
        <div class="stage-title">
          <h2>填写并验证 API Key</h2>
          <p class="stage-sub">用你的 API Key 直连 Agnes AI</p>
        </div>
      </header>

      <!-- 第 1 步：Key + 验证 -->
      <section v-if="active === 'key'" class="pane" aria-label="填写并验证 API Key">
        <div class="pane-head">
          <h3>API Key</h3>
          <p>在 Agnes 控制台创建 API Key，粘贴到这里即可。Key 只保存在本机，保存后会自动验证。</p>
        </div>
        <div class="pane-body">
          <div class="field-row">
            <NInput v-model:value="keyInput" :type="showKey ? 'text' : 'password'" size="small" clearable
              placeholder="粘贴 platform.agnes-ai.cn 创建的 API Key" :disabled="busy" @keyup.enter="saveKey" />
            <NButton size="small" type="primary" :disabled="busy || (!keyInput.trim() && !keyPresent)"
              :title="keyInput.trim() ? '保存新 Key 并验证有效性，随后逐个检测模型可用性' : '用已保存的 Key 重新验证，并逐个检测模型可用性'"
              @click="keyInput.trim() ? saveKey() : validate()">
              {{ keyInput.trim() ? '保存并验证' : '重新验证' }}
            </NButton>
            <NButton size="small" :disabled="busy" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</NButton>
            <NButton size="small" :disabled="busy || !keyPresent" @click="clearKey">清除</NButton>
          </div>

          <dl class="kv key-kv">
            <div><dt>当前 Key</dt><dd :class="keyPresent ? 'ok' : 'na'">{{ keyPresent ? ag.keyMask : '未配置' }}</dd></div>
            <div>
              <dt>Key 验证</dt>
              <dd :class="validated ? 'ok' : (validation?.ok === false ? 'error' : 'na')">
                {{ validated ? '有效' : (validation?.ok === false ? '无效' : '未验证') }}
              </dd>
            </div>
            <div><dt>接口地址</dt><dd class="mono">{{ ag.apiBase }}</dd></div>
          </dl>

          <p v-if="validation && validation.ok === false" class="inline-error">Key 验证失败：{{ validation.error || '未知原因' }}</p>
          <p v-else-if="validated && availableCount" class="inline-ok">
            Key 有效，{{ availableCount }} / {{ chatModels.length }} 个模型可用，已进入下一步。
          </p>

          <div class="field-row">
            <NButton size="tiny" text class="link-btn" @click="openDoc(ag.keysUrl as string)">打开 Agnes 控制台 ↗</NButton>
            <NButton size="tiny" text class="link-btn" @click="openDoc(ag.docsUrl as string)">官方文档 ↗</NButton>
            <NButton size="tiny" text class="link-btn" @click="showBase = !showBase">
              {{ showBase ? '收起接口地址' : '改接口地址' }}
            </NButton>
          </div>
          <div v-if="showBase" class="field-row">
            <NInput v-model:value="baseInput" size="small" placeholder="https://api.agnes-ai.cn/v1" :disabled="busy" />
            <NButton size="small" :disabled="busy" @click="saveBase">保存</NButton>
            <NButton size="small" :disabled="busy || !ag.apiBaseCustom" @click="resetBase">恢复默认</NButton>
            <span class="field-hint">国际站填 https://apihub.agnes-ai.com/v1；走自己的代理时才需要改。</span>
          </div>

          <h4 class="sec-title">怎么拿到 Key</h4>
          <ol class="review-list guide">
            <li>点上方的「打开 Agnes 控制台」，用你的账号登录（国内站需身份认证；国际站邮箱注册即可，账号共用）。</li>
            <li>在控制台里新建一个 API Key，复制出来。</li>
            <li>粘贴到本页输入框，点「保存并验证」——保存后会自动验证 Key 并逐个检测模型，有效就进第 2 步挑模型。</li>
          </ol>
        </div>
      </section>

      <!-- 第 2 步：检测结果 + 挑选 -->
      <section v-else class="pane table-pane" aria-label="检测并挑选模型">
        <div class="pane-head with-stats">
          <div>
            <h3>检测并挑选模型</h3>
            <p>用你的 API Key 直连 <span class="desc-tag">Agnes</span>，写入 <span class="desc-tag">{{ targetName }}</span>。<br>「可用」= 实测通过；<span class="warn-inline">橙色「收费」= Pro 系按量预扣，默认不可勾</span>。</p>
          </div>
          <div class="stat-strip" role="group" aria-label="模型统计">
            <div class="stat"><span class="stat-v">{{ models.length }}</span><span class="stat-k">模型</span></div>
            <div class="stat" title="探测通过的模型数（文本 / 图像 / 视频 / 系统一一视同仁）"><span class="stat-v" :class="chatAvailableCount ? 'ok' : 'na'">{{ chatAvailableCount }}</span><span class="stat-k">可用</span></div>
            <div class="stat"><span class="stat-v warn-inline">{{ paidCount }}</span><span class="stat-k">收费</span></div>
            <div class="stat"><span class="stat-v">{{ nonChatModels.length }}</span><span class="stat-k">非文本</span></div>
          </div>
        </div>
        <TableToolbar :checked="agAllChecked" :indeterminate="agAllIndeterminate"
          :check-all-disabled="busy || !checkable.length"
          :usable-count="checkable.length" :usable-disabled="busy || !checkable.length"
          :image-usable-count="agImageUsable.length"
          :cancel-disabled="busy || !selection.length"
          v-model:only-usable="showUsable"
          :selected-count="selection.length"
          @check-all="onAgCheckAll" @select-usable="bulk('available')" @select-image="bulk('image')" @select-none="bulk('none')">
          <template #actions>
            <NButton size="tiny" :type="allowPaid ? 'warning' : 'default'" :disabled="busy || !paidCount"
              :title="allowPaid ? '收费模型已允许勾选，点此恢复默认禁勾' : 'Pro 系按量计费，账户余额不足会 403；点此临时允许勾选收费模型'"
              @click="toggleAllowPaid">{{ allowPaid ? '✓ 已允许收费' : '允许勾选收费' }}</NButton>
            <NButton size="tiny" :disabled="!keyPresent || busy" title="重新验证 Key 并逐个测试模型" @click="validate">刷新 AG 目录</NButton>
            <NButton size="tiny" :disabled="!keyPresent || busy" title="逐个测试模型可用性" @click="probe()">检测 AG 全部</NButton>
            <NButton size="tiny" :disabled="!keyPresent || busy || !selection.length" title="只检测勾选的模型" @click="probeSelected">检测 AG 选中</NButton>
          </template>
        </TableToolbar>
        <div v-if="paidSelected.length" class="paid-alert" role="alert">
          <span>当前勾选含 <b>{{ paidSelected.length }} 个收费模型</b>（{{ paidSelected.join('、') }}），余额不足会报 403 insufficient_user_quota。</span>
          <NButton size="tiny" type="warning" ghost :disabled="opBusy" @click="keepFreeOnly">仅保留免费勾选</NButton>
        </div>
        <div class="table-scroll" tabindex="0" role="region" aria-label="Agnes 模型清单">
          <ModelTable :models="agRows" source-prefix="AG · " aria-label="Agnes 模型清单"
            :model-results="{}" :available-models="[]" :excluded-models="[]" :probe="{}" :activity="[]"
            :busy="opBusy" :empty-text="models.length ? '没有符合当前筛选的模型' : '验证 Key 后会自动读取模型清单。'"
            :status-map="agStatusMap" :checked-ids="selection" :latency-text="agLatency"
            :disabled-ids="disabledIds"
            :billing-map="billingMap"
            :kind-map="kindMap"
            :checking-ids="retesting ? [retesting] : []"
            @select="onAgSelect" @probe-one="onAgRetest" @detail="onAgDetail" />
        </div>
        <p class="legend">「图像 / 视频 / 系统一」= 独立协议端点（点「详情」看具体接口），按各自协议真实探测；探测通过即可勾选写入（模型类型不限制）。橙色「收费」= Pro 系按量计费（余额不足报 403），默认禁勾；「—」= 官方未公开。勾选 = 要写入。</p>
      </section>

      <footer class="page-foot">
        <span>Key 只存本机 · 耗时为完整请求用时</span>
      </footer>
    </div>

    <div class="plan-aside">
      <ConfigCard route="agnes" :rows="infoRows" :inspection="inspection" :available-count="availableCount" />

      <TargetCard :target="state.target || 'workbuddy'" :path="targetPath"
        :summary="summary" :inspection="inspection" :busy="busy"
        @switch="switchTarget" @recheck="recheck">
        <template #extra>
          <dl class="kv aside-kv">
            <div><dt>API Key</dt><dd :class="keyPresent ? 'ok' : 'na'">{{ keyPresent ? ag.keyMask : '未配置' }}</dd></div>
            <div><dt>可用模型</dt><dd :class="availableCount ? 'ok' : 'na'">{{ availableCount }} / {{ chatModels.length }}</dd></div>
          </dl>
        </template>
      </TargetCard>

      <WriteCard v-if="active === 'select' || state.target === 'trae'" :target-name="targetName" :write-label="writeLabel" :count="selection.length"
        :write-disabled="busy || !canWrite" :write-reason="writeReason"
        :remove-disabled="busy || !canRemove" :remove-reason="removeReason" :preview="previewNames"
        :guide="state.target === 'trae' ? { address: (ag.apiBase || '') + '/chat/completions', keyAction: 'copy-agnes-key', models: (ag.models || []).map((m: any) => m.id) } : null"
        :meta="Object.fromEntries((ag.models || []).map((m: any) => [m.upstream, { context: m.context ?? null, images: m.images === true, levels: m.levels || [] }]))"
        @write="writeConfirm = true" @remove="removeConfirm = true" />
    </div>

    <ConfirmModal :show="writeConfirm" title="确认写入配置" ok-text="确认写入" @close="writeConfirm = false" @ok="doWrite">
      <section class="confirm-sec">
        <h4>写入内容</h4>
        <dl class="confirm-grid">
          <dt>写入目标</dt><dd>{{ targetName }}</dd>
          <dt>目标文件</dt><dd class="mono">{{ targetPath }}</dd>
          <dt>将写入模型</dt><dd>{{ selection.length }} 个（已勾选）</dd>
          <dt>写入方式</dt><dd>只替换墨桥写入的条目</dd>
        </dl>
        <p v-if="!selection.length" class="confirm-note">没有勾选任何模型；确认后会清空墨桥在 {{ targetName }} 的条目。</p>
      </section>
    </ConfirmModal>

    <ConfirmModal :show="removeConfirm" title="确认移除配置" ok-text="确认移除" danger
      @close="removeConfirm = false" @ok="doRemove">
      <section class="confirm-sec">
        <h4>移除内容</h4>
        <dl class="confirm-grid">
          <dt>写入目标</dt><dd>{{ targetName }}</dd>
          <dt>目标文件</dt><dd class="mono">{{ targetPath }}</dd>
          <dt>将移除条目</dt><dd>只移除墨桥写入的条目，你的配置不受影响</dd>
        </dl>
      </section>
    </ConfirmModal>

    <NModal :show="!!detail" @update:show="(v: boolean) => { if (!v) detail = null }">
      <div v-if="detail" class="ag-detail" role="dialog" aria-modal="true" aria-label="模型详情">
        <header class="ag-detail-head">
          <div>
            <h3>{{ detail.name }}</h3>
            <p class="mono">{{ detail.upstream }}</p>
          </div>
          <NButton size="tiny" quaternary circle class="ag-detail-x" aria-label="关闭" @click="detail = null">×</NButton>
        </header>
        <dl class="ag-detail-grid">
          <dt>类型 / 协议</dt><dd class="mono">{{ KIND_LABEL[detail.kind] || '文本' }} · {{ KIND_ENDPOINT[detail.kind] || '/chat/completions' }}</dd>
          <dt>计费</dt><dd :class="billingMap[detail.upstream] === 'paid' ? 'warn-inline' : 'ok-inline'">{{ billingMap[detail.upstream] === 'paid' ? '收费 · Pro 系按量预扣，需账户余额' : '免费 · 官方 Flash 系' }}</dd>
          <dt>能力</dt><dd>{{ detail.caps.join('、') || '—' }}</dd>
          <dt>上下文</dt><dd>{{ detail.context ? contextText(detail.context) + '（' + detail.context + ' tokens）' : '—' }}</dd>
          <dt>图像能力</dt><dd>{{ imgCell(detail).label }}</dd>
          <dt>写入客户端名</dt><dd class="mono">{{ detail.id }}</dd>
          <dt>检测状态</dt><dd>{{ statusOf(detail).label }}<template v-if="resultOf(detail)?.latencyMs != null"> · {{ resultOf(detail)?.latencyMs }} ms</template></dd>
          <dt>说明</dt><dd>{{ detail.note }}</dd>
          <template v-if="resultOf(detail)?.error">
            <dt>失败原因</dt><dd class="ag-detail-error">{{ resultOf(detail)?.error }}</dd>
          </template>
        </dl>
        <p class="ag-detail-foot">发给上游的模型名是 <code>{{ detail.upstream }}</code>；写入客户端后展示为 <code>{{ detail.id }}</code>。</p>
      </div>
    </NModal>
  </div>
</template>

<script setup lang="ts">
// Agnes AI 接入：Key 管理与真实可用性检测 + 勾选写入（第四条接入线）。
// 与日日新同构：OpenAI 兼容 + 上游 /v1/models 动态目录 + 客户端直连上游，无本机转发口。
// 差异：图像 / 视频 / SystemOne 走独立端点，按各自协议真实探测并标类别；
// 写入门禁统一为「必须探测通过」（模型类型不限制，文本/图像/视频一视同仁）；
// 免费用户 RPM=20，探测失败分类里已注明。
import { ref, computed, onMounted, watch } from 'vue'
import { NButton, NInput, NModal } from 'naive-ui'
import {
  useService, note as baseNote, run, callAction, pushBusy, operationBusy, controlsBusy, inspectTargets,
} from '../composables/useService'
import StepRail from '../components/StepRail.vue'
import type { RailStep } from '../utils/steps'
import { railCollapsed, toggleRail } from '../composables/useRail'
import TargetCard from '../components/TargetCard.vue'
import ConfigCard, { type InfoRow } from '../components/ConfigCard.vue'
import WriteCard from '../components/WriteCard.vue'
import ConfirmModal from '../components/ConfirmModal.vue'
import { targetLabel, targetPathOf, writeLabelOf, inspectionOf, sourceSliceOf } from '../utils/target'
import { clientName } from '../utils/naming'
import { notifyFailure } from '../utils/errors'

type AgModel = { id: string, upstream: string, name: string, kind: string, billing?: 'free' | 'paid', context: number | null, images: boolean, caps: string[], note: string, chatProbe?: boolean }
type AgResult = { model: string, ok: boolean, latencyMs: number | null, status: number | null, error: string | null, code: string | null, time: string }

function agNote(text: string, kind: '' | 'ok' | 'error' = '', opts: { stream?: string, detail?: string } = {}) {
  baseNote(text, kind, { ...opts, source: 'Agnes' })
}
function agFailure(raw: unknown, opts: { fallback?: string, prefix?: string } = {}) {
  notifyFailure(raw, { ...opts, source: 'Agnes' })
}

const { state } = useService()
const ag = computed(() => (state.value.agnes || {}) as Record<string, any>)

const models = computed<AgModel[]>(() => (ag.value.models || []) as AgModel[])
const probeResults = computed<Record<string, AgResult>>(() => (ag.value.probeResults || {}) as Record<string, AgResult>)
const selection = computed<string[]>(() => (ag.value.selection || []) as string[])
const validation = computed(() => (ag.value.validation || null) as (AgResult & { preferred?: string }) | null)
const keyPresent = computed(() => ag.value.keyPresent === true)
const validated = computed(() => ag.value.validated === true)

// 全部模型如实展示（含图像 / 视频 / SystemOne），用类别徽章标清协议，不再按 chatProbe 过滤。
const chatModels = computed(() => models.value)
/** 可用数：文本 / 图像 / 视频 / 系统一一视同仁，只看探测是否通过（模型类型不限制）。 */
const chatAvailableCount = computed(() => models.value.filter(m => probeResults.value[m.upstream]?.ok === true).length)
const availableCount = computed(() => Object.values(probeResults.value).filter(item => item?.ok === true).length)
// 计费口径：上游 /v1/models 不给价格，元数据由 config/agnes.ts 静态清单维护（免费 Flash 系 / 收费 Pro 系）。
const billingMap = computed<Record<string, 'free' | 'paid'>>(() => {
  const map: Record<string, 'free' | 'paid'> = {}
  for (const m of models.value) if (m.billing) map[m.upstream] = m.billing
  return map
})
const kindMap = computed<Record<string, 'chat' | 'image' | 'video' | 'systemone'>>(() => {
  const map: Record<string, 'chat' | 'image' | 'video' | 'systemone'> = {}
  for (const m of models.value) map[m.upstream] = (m.kind || 'chat') as 'chat' | 'image' | 'video' | 'systemone'
  return map
})
const nonChatModels = computed(() => models.value.filter(m => m.kind && m.kind !== 'chat'))
const paidCount = computed(() => models.value.filter(m => billingMap.value[m.upstream] === 'paid').length)
/** 收费模型默认禁勾：2026-12-30 实测 Pro 系余额不足会 403 insufficient_user_quota。
 *  显式点「允许勾选收费」才解锁，避免批量勾选误带收费模型。 */
const allowPaid = ref(false)
function toggleAllowPaid() {
  allowPaid.value = !allowPaid.value
  agNote(allowPaid.value
    ? '已允许勾选收费模型：Pro 系按量预扣，请确认 Agnes 账户余额充足。'
    : '已恢复默认：收费模型不可勾选。', allowPaid.value ? 'error' : 'ok')
}
/** 禁勾集合：只有收费模型（未解锁时）。模型类型不再限制——检测通过即可勾选写入。 */
const disabledIds = computed(() => models.value
  .filter(m => !allowPaid.value && billingMap.value[m.upstream] === 'paid')
  .map(m => m.upstream))
/** 已勾选里的收费模型（历史勾选或解锁后勾的）：常显警示，支持一键清理。 */
const paidSelected = computed(() => selection.value.filter(id => billingMap.value[id] === 'paid'))
async function keepFreeOnly() {
  if (opBusy.value) return
  const ids = selection.value.filter(id => billingMap.value[id] !== 'paid')
  pushBusy('ag-selection')
  try {
    const envelope = await callAction('ag-selection', ids, 20000)
    if (!envelope.ok) throw new Error(envelope.error || '勾选更新失败')
    agNote(`已移除 ${paidSelected.value.length} 个收费模型的勾选，仅保留 ${ids.length} 个免费模型。`, 'ok')
  } catch (error) { agFailure(error) } finally { pushBusy(null) }
}

const busy = computed(() => controlsBusy())
const opBusy = computed(() => operationBusy())
const targetName = computed(() => targetLabel(state.value.target))
const targetPath = computed(() => targetPathOf(state.value))
const writeLabel = computed(() => writeLabelOf(state.value))

const inspection = computed(() => inspectionOf(state.value))
const slice = computed(() => sourceSliceOf(inspection.value, 'agnes'))
const owned = computed(() => slice.value.count)

const infoRows = computed<InfoRow[]>(() => {
  const cur = ag.value as Record<string, any>
  const keyMask = String(cur.keyMask || '')
  return [
    { label: 'API Key', value: keyPresent.value ? (keyMask || '已保存') : '未配置', mono: true, kind: keyPresent.value ? 'ok' : 'na', title: keyPresent.value ? '只显示首尾，完整 Key 只留在本机数据目录' : undefined },
    { label: '接口地址', value: String(cur.apiBase || '—'), mono: true, title: cur.apiBaseCustom ? '已改成自定义地址' : '使用官方默认地址（国内站）' },
    { label: 'Key 验证', value: validated.value ? '有效' : '未验证', kind: validated.value ? 'ok' : 'na' },
    { label: '模型清单', value: models.value.length ? models.value.length + ' 个 · 当前可用 ' + availableCount.value : '尚未读取', kind: models.value.length ? undefined : 'na' },
  ]
})
/** 勾选中检测通过的数量：写入门禁只看勾选的，不是全量。 */
const selectedUsable = computed(() => selection.value.filter(id => probeResults.value[id]?.ok === true).length)
const canWrite = computed(() => keyPresent.value && selection.value.length > 0 && inspection.value?.available !== false && !controlsBusy() && selectedUsable.value > 0)
const canRemove = computed(() => owned.value > 0 && !controlsBusy())
const writeReason = computed(() => {
  if (controlsBusy()) return '有操作正在进行，请稍候（进度见窗口底部）。'
  if (!keyPresent.value) return '还没有保存 API Key，先在第 1 步填一个。'
  if (inspection.value?.available === false) return '尚未定位写入目标的配置文件；' + (inspection.value?.note || '请先启动一次对应客户端。')
  if (selection.value.length > 0 && selectedUsable.value === 0) return '勾选的模型尚未检测或检测未通过，请先检测后再写入。'
  return '还没有勾选任何模型：先在第 2 步勾选可用模型。'
})
const removeReason = computed(() => (controlsBusy() ? '有操作正在进行，请稍候（进度见窗口底部）。' : '本页还没有在这个目标里写入过条目，无需移除。'))
const summary = computed(() => (!keyPresent.value ? '' : selection.value.length ? selection.value.length + ' 个已勾选模型' : '暂无勾选'))
const previewNames = computed(() => selection.value.map(upstream => {
  const model = models.value.find(item => item.upstream === upstream)
  return clientName('AG · ', model?.id || upstream)
}))

const currentStep = computed<string>(() => (keyPresent.value && validated.value ? 'select' : 'key'))
const rail = computed<RailStep[]>(() => [
  {
    key: 'key',
    label: '填写并验证 Key',
    hint: keyPresent.value
      ? (validated.value ? 'Key 有效' : (validation.value?.ok === false ? 'Key 无效' : '已保存，等待验证'))
      : '未配置',
    state: validated.value ? 'done' : 'current',
  },
  {
    key: 'select',
    label: '检测并挑选模型',
    hint: availableCount.value ? availableCount.value + ' / ' + chatModels.value.length + ' 个可用' : '逐个发真实请求量可用性',
    state: availableCount.value ? 'done' : (keyPresent.value && validated.value) ? 'current' : 'todo',
  },
])
const active = ref<string>(currentStep.value)
watch(currentStep, (next, prev) => { if (active.value === prev) active.value = next })

async function switchTarget(value: 'workbuddy' | 'dsh' | 'mofang' | 'qoder' | 'trae') {
  if (value === state.value.target) return
  pushBusy('target')
  try {
    const envelope = await run('target', value)
    if (!envelope.ok) throw new Error(envelope.error || '切换失败')
    agNote(`已切换到 ${targetLabel(value)}。`, 'ok')
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}
async function recheck() {
  const envelope = await inspectTargets()
  if (envelope.ok) agNote(`已重新体检 ${targetName.value} 里的墨桥条目。`, 'ok')
  else agFailure(envelope.error, { fallback: '体检失败', prefix: '体检失败：' })
}

// ── 勾选 ───────────────────────────────────────────────────────────────
const checked = computed(() => new Set(selection.value))
// 批量勾选只取「可用 + 允许勾选」的模型：不把收费 Pro 系批量带进去；模型类型不限制。
const checkable = computed(() => chatModels.value
  .filter(model => probeResults.value[model.upstream]?.ok === true)
  .filter(model => allowPaid.value || billingMap.value[model.upstream] !== 'paid')
  .map(model => model.upstream))

async function toggle(model: AgModel, next: boolean) {
  if (opBusy.value) return
  if (next && !allowPaid.value && billingMap.value[model.upstream] === 'paid') {
    agNote(`${model.name} 是收费模型（按量预扣），如需勾选请先点「允许勾选收费」。`, 'error')
    return
  }
  const ids = new Set(selection.value)
  if (next) ids.add(model.upstream); else ids.delete(model.upstream)
  pushBusy('ag-selection')
  try {
    const envelope = await callAction('ag-selection', Array.from(ids), 20000, { keepNote: true })
    if (!envelope.ok) agFailure(envelope.error, { fallback: '勾选更新失败' })
  } finally { pushBusy(null) }
}
const showUsable = ref(false)
const tableModels = computed(() => (showUsable.value ? chatModels.value.filter(model => probeResults.value[model.upstream]?.ok === true) : chatModels.value))
const agImageUsable = computed(() => checkable.value.filter(id => chatModels.value.find(m => m.upstream === id)?.images === true))
async function bulk(mode: 'available' | 'image' | 'none') {
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  const ids = mode === 'available' ? checkable.value : mode === 'image' ? agImageUsable.value : []
  pushBusy('ag-selection')
  try {
    const envelope = await callAction('ag-selection', ids, 20000)
    if (!envelope.ok) throw new Error(envelope.error || '勾选更新失败')
    agNote(mode === 'available'
      ? `已勾选 ${ids.length} 个可用${allowPaid.value ? '' : '免费'}模型。`
      : mode === 'image' ? `已勾选 ${ids.length} 个支持识图的可用模型。` : '已取消全部勾选。', 'ok')
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}

const agCheckableVisible = computed(() => tableModels.value
  .filter(m => !disabledIds.value.includes(m.upstream))
  .map(m => m.upstream))
const agCheckedVisible = computed(() => agCheckableVisible.value.filter(id => selection.value.includes(id)).length)
const agAllChecked = computed(() => agCheckableVisible.value.length > 0 && agCheckedVisible.value === agCheckableVisible.value.length)
const agAllIndeterminate = computed(() => agCheckedVisible.value > 0 && agCheckedVisible.value < agCheckableVisible.value.length)
async function onAgCheckAll(next: boolean) {
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  const ids = new Set(selection.value)
  if (next) agCheckableVisible.value.forEach(id => ids.add(id))
  else agCheckableVisible.value.forEach(id => ids.delete(id))
  pushBusy('ag-selection')
  try {
    const envelope = await callAction('ag-selection', Array.from(ids), 20000, { keepNote: true })
    if (!envelope.ok) agFailure(envelope.error, { fallback: '勾选更新失败' })
  } finally { pushBusy(null) }
}

const retesting = ref<string | null>('')
async function retest(model: AgModel) {
  if (opBusy.value) { agNote('有操作正在进行，请稍候。', 'error'); return }
  retesting.value = model.upstream
  pushBusy('ag-probe')
  try {
    const envelope = await callAction('ag-probe', [model.upstream], 60000)
    if (!envelope.ok) throw new Error(envelope.error || '重测失败')
    const r = probeResults.value[model.upstream]
    agNote(r?.ok
      ? `${model.id} 重测通过（${r.latencyMs != null ? (r.latencyMs < 1000 ? r.latencyMs + ' ms' : (r.latencyMs / 1000).toFixed(1) + ' 秒') : '耗时未知'}）。`
      : `${model.id} 重测失败：${r?.error || '原因未知'}`, r?.ok ? 'ok' : 'error')
  } catch (error) { agFailure(error) } finally { retesting.value = null; pushBusy(null) }
}

// ── 统一表格适配 ────────────────────────────────────────────────────────
import ModelTable from '../components/ModelTable.vue'
import TableToolbar from '../components/TableToolbar.vue'
const agRows = computed(() => tableModels.value.map(m => ({
  id: m.upstream,
  name: m.id.replace(/^AG · /, ''),
  contextText: contextText(m.context),
  imagesText: imgCell(m).label,
  caps: m.caps,
})))
const agStatusMap = computed(() => {
  const map: Record<string, { label: string, kind: 'ok' | 'error' | 'checking' | 'na', reason?: string | null }> = {}
  for (const m of tableModels.value) {
    const r = probeResults.value[m.upstream]
    if (retesting.value === m.upstream) { map[m.upstream] = { label: '检测中', kind: 'checking' }; continue }
    if (r?.ok === true) map[m.upstream] = { label: '可用', kind: 'ok' }
    else if (r?.ok === false) map[m.upstream] = { label: '不可用', kind: 'error', reason: r.error || '请求失败' }
    else map[m.upstream] = { label: '未检测', kind: 'na' }
  }
  return map
})
const agLatency = computed(() => {
  const map: Record<string, string> = {}
  for (const m of tableModels.value) {
    const ms = probeResults.value[m.upstream]?.latencyMs
    if (ms != null) map[m.upstream] = ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' 秒'
  }
  return map
})
function onAgSelect(id: string, checked: boolean) {
  const model = tableModels.value.find(x => x.upstream === id)
  if (model) void toggle(model, checked)
}
function onAgRetest(id: string) {
  const model = tableModels.value.find(x => x.upstream === id)
  if (model) void retest(model)
}
function onAgDetail(row: { id: string }) {
  const model = tableModels.value.find(x => x.upstream === row.id)
  if (model) detail.value = model
}

// ── Key 与接口地址 ──────────────────────────────────────────────────────
const keyInput = ref('')
const showKey = ref(false)
const showBase = ref(false)
const baseInput = ref('')
let autoValidated = false

async function saveKey() {
  const value = keyInput.value.trim()
  if (!value) { agNote('请先填入 API Key。', 'error'); return }
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  pushBusy('ag-save-key')
  try {
    const envelope = await callAction('ag-save-key', value)
    if (!envelope.ok) throw new Error(envelope.error || '保存失败')
    keyInput.value = ''
    agNote('Key 已保存到本机（0600），正在自动验证…', 'ok', { stream: 'ag-save-key' })
  } catch (error) {
    agFailure(error)
    return
  } finally { pushBusy(null) }
  autoValidated = true
  await validate()
}
async function clearKey() {
  const envelope = await callAction('ag-clear-key')
  if (envelope.ok) agNote('已清除本机保存的 API Key。', 'ok')
  else agFailure(envelope.error, { fallback: '清除失败', prefix: '清除失败：' })
}
async function saveBase() {
  const envelope = await callAction('ag-save-base', baseInput.value.trim())
  if (!envelope.ok) { agFailure(envelope.error, { fallback: '保存失败' }); return }
  agNote('接口地址已保存；这次改动会让已有验证结果失效。', 'ok')
}
async function resetBase() {
  const envelope = await callAction('ag-reset-base')
  if (envelope.ok) { baseInput.value = String(ag.value.apiBaseDefault || ''); agNote('已恢复官方默认接口地址。', 'ok') }
  else agFailure(envelope.error, { fallback: '恢复失败' })
}

// ── 验证 / 探测 ─────────────────────────────────────────────────────────
async function validate() {
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  if (!keyPresent.value) { agNote('请先保存 API Key。', 'error'); return }
  pushBusy('ag-validate')
  agNote('正在向 Agnes 发真实请求，确认 Key 与逐模型可用性…', 'ok', { stream: 'ag-validate' })
  try {
    const envelope = await run('ag-validate', undefined, 180000)
    if (!envelope.ok) throw new Error(envelope.error || '验证失败')
    const result = (envelope.result || {}) as { ok?: boolean, model?: string, latencyMs?: number, available?: number, error?: string }
    agNote(result.ok
      ? `Key 有效（${result.model}，${result.latencyMs ?? '—'} ms）；逐模型检测完成，${result.available ?? 0} 个可用。`
      : `验证失败：${result.error || '未知原因'}`, result.ok ? 'ok' : 'error')
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}
async function probe(ids?: string[]) {
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  if (ids && !ids.length) { agNote('没有可检测的已勾选模型。', 'error'); return }
  pushBusy('ag-probe')
  agNote(ids ? `正在重新检测 ${ids.length} 个模型…` : '正在逐个检测全部对话模型…', 'ok', { stream: 'ag-probe' })
  try {
    const envelope = await run('ag-probe', ids, 180000)
    if (!envelope.ok) throw new Error(envelope.error || '检测失败')
    agNote('检测完成，结果已更新。', 'ok')
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}
function probeSelected() {
  void probe(selection.value.slice())
}

// ── 写入 / 移除 ─────────────────────────────────────────────────────────
const writeConfirm = ref(false)
const removeConfirm = ref(false)
async function doWrite() {
  writeConfirm.value = false
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  pushBusy('ag-import')
  agNote(`正在把 ${selection.value.length} 个模型写入 ${targetName.value}…`, 'ok', { stream: 'ag-import' })
  try {
    const envelope = await run('ag-import', undefined, 150000)
    if (!envelope.ok) throw new Error(envelope.error || '写入失败')
    const result = (envelope.result || {}) as { changed?: boolean, count?: number, blocked?: number, message?: string }
    // 门禁拦下（blocked）必须如实报失败，不能当「配置已是最新」——失败可解释。
    if (result.blocked) {
      agNote(result.message || `勾选的 ${result.blocked} 个模型检测均未通过，请重新检测后再写入。`, 'error', { stream: 'ag-import' })
      return
    }
    agNote(result.changed === false
      ? `${targetName.value} 配置已是最新，共 ${result.count ?? 0} 个 Agnes 模型。`
      : `写入完成：${result.count ?? 0} 个模型已写入 ${targetName.value}。`, 'ok')
    if (targetName.value === 'Qoder') agNote('Qoder 会稍后加载新配置：若模型未立即显示，请重启 Qoder 后查看。', 'ok', { stream: 'ag-import' })
    await inspectTargets()
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}
async function doRemove() {
  removeConfirm.value = false
  if (opBusy.value) { agNote('有操作正在进行，请稍候（进度见窗口底部）。', 'error'); return }
  pushBusy('ag-remove')
  try {
    const envelope = await run('ag-remove')
    if (!envelope.ok) throw new Error(envelope.error || '移除失败')
    const result = (envelope.result || {}) as { changed?: boolean }
    agNote(result.changed === false
      ? `没有找到墨桥写入 ${targetName.value} 的 Agnes 条目，配置未改动。`
      : `已移除墨桥写入的 Agnes 条目，${targetName.value} 里其它配置原样保留。`, 'ok')
    await inspectTargets()
  } catch (error) {
    agFailure(error)
  } finally { pushBusy(null) }
}

// ── 详情 ───────────────────────────────────────────────────────────────
const detail = ref<AgModel | null>(null)
function resultOf(model: AgModel) { return probeResults.value[model.upstream] || null }
const KIND_LABEL: Record<string, string> = { chat: '文本', image: '图像', video: '视频', systemone: '系统一' }
const KIND_ENDPOINT: Record<string, string> = {
  chat: '/chat/completions', image: '/images/generations', video: '/videos', systemone: '/systemone',
}
function statusOf(model: AgModel) {
  const result = resultOf(model)
  if (!result) return { label: '未检测', kind: 'na' as const }
  if (result.ok) return { label: '可用', kind: 'ok' as const }
  return { label: '不可用', kind: 'error' as const }
}

function imgCell(model: AgModel) {
  if (model.kind === 'image') return { label: '生图', title: '图像生成走 /images/generations；按协议真实探测，当前写入目标仅支持 Chat Completions' }
  if (model.kind === 'video') return { label: '视频', title: '视频生成走 /videos（mode=text）；按协议真实探测，当前写入目标仅支持 Chat Completions' }
  if (model.kind === 'systemone') return { label: '系统', title: 'System One 走 /systemone（questions 对象 + state）；按协议真实探测' }
  if (model.images) return { label: '识图', title: '多模态对话：可以把图片发给它' }
  return { label: '—', title: '官方未标注支持图片，按纯文本接入更稳' }
}
function contextText(value: number | null) {
  if (!value || value <= 0) return '—'
  return value >= 1024 ? Math.round(value / 1024) + 'K' : String(value)
}
function openDoc(url?: string) { if (url) void window.bridge.openExternal(url) }

onMounted(() => {
  baseInput.value = String(ag.value.apiBase || '')
  if (keyPresent.value && !validated.value && !autoValidated) {
    autoValidated = true
    void validate()
  }
})
</script>

<style scoped>
.key-kv { margin-top: 12px; max-width: 460px; }
.aside-kv { gap: 4px; }
.aside-kv > div { font-size: 11.5px; }

.ag-detail { width: min(560px, 92vw); background: var(--surface); border-radius: 12px; padding: 16px 18px;
  border: 1px solid var(--subtle-line); box-shadow: 0 18px 48px rgba(0, 0, 0, .28); }
.ag-detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.ag-detail-head h3 { margin: 0; font-size: 15px; }
.ag-detail-head p { margin: 4px 0 0; font-size: 11px; color: var(--muted); }
.ag-detail-x { color: var(--muted); font-size: 15px; }
.ag-detail-grid { display: grid; grid-template-columns: 84px 1fr; gap: 8px 12px; margin: 14px 0 0; font-size: 12px; }
.ag-detail-grid dt { color: var(--muted); }
.ag-detail-grid dd { margin: 0; }
.ag-detail-error { color: var(--error-text); }
.ag-detail-foot { margin: 14px 0 0; font-size: 11px; color: var(--disabled-text); }
.ag-detail-foot code { font-family: var(--mono); }
.warn-inline { color: var(--warning-text); font-weight: 600; }
.ok-inline { color: var(--success-text); }
.paid-alert {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  margin: 8px 0; padding: 8px 12px; border-radius: 8px;
  background: var(--warning-background); border: 1px solid var(--warning-text);
  color: var(--warning-text); font-size: 11.5px; line-height: 1.5;
}
</style>
