<template>
  <section class="glass write-card" aria-label="写入配置">
    <!-- Trae 引导式接入：Trae 加密 API Key，墨桥直写 DB 条目界面不可见，改为引导手动添加 -->
    <template v-if="guide">
      <header class="wc-head">
        <span class="wc-title">Trae · 引导式接入</span>
        <span class="wc-count">{{ guide.models.length }} 个模型</span>
      </header>
      <p class="wc-lead">Trae 用自有加密保存 API Key，墨桥直写 DB 的条目界面看不到。请在 Trae 里手动添加一次，长期有效。</p>
      <NButton class="wc-btn" type="primary" size="small" block @click="guideOpen = true">查看配置引导</NButton>
      <NButton v-if="!removeDisabled" class="wc-btn" size="small" block ghost type="error" @click="emit('remove')">
        清理墨桥残留条目
      </NButton>
      <NModal v-model:show="guideOpen" preset="card" title="Trae 配置引导" class="guide-modal" :style="{ maxWidth: '560px' }">
        <p class="wc-lead">在 Trae「设置 → 模型 → 添加模型 → 自定义模型」里按下表填写，添加一次长期有效。</p>

        <!-- 连接信息卡片 -->
        <div class="guide-section">
          <div class="guide-section-title">连接信息</div>
          <div class="guide-row">
            <span class="guide-label">API 格式</span>
            <span class="guide-value">OpenAI Chat Completions</span>
          </div>
          <div class="guide-row">
            <span class="guide-label">请求地址</span>
            <span class="guide-value mono">{{ guide.address }}</span>
          </div>
          <div class="guide-row guide-actions-row">
            <NButton size="small" @click="copyAddress">{{ copied === 'address' ? '已复制' : '复制地址' }}</NButton>
            <NButton size="small" @click="copyKey">{{ copied === 'key' ? '已复制到剪贴板' : '复制 API Key' }}</NButton>
          </div>
          <div class="guide-row">
            <span class="guide-label">API Key</span>
            <span class="guide-value guide-muted">点上方按钮复制（不在页面显示）</span>
          </div>
        </div>

        <!-- 模型选择卡片 -->
        <div class="guide-section">
          <div class="guide-section-title">模型 ID（在 Trae 里逐个添加）</div>
          <NSelect v-model:value="selectedModel" size="small" :options="modelOptions" placeholder="选择要添加的模型" />
          <div class="guide-row guide-actions-row" style="margin-top: 8px">
            <NButton size="small" type="primary" :disabled="!selectedModel" @click="copySelected">{{ copied === 'model' ? '已复制' : '复制模型 ID' }}</NButton>
          </div>
        </div>

        <!-- 能力建议卡片 -->
        <div v-if="selectedMeta" class="guide-section guide-cap">
          <div class="guide-section-title">高级配置建议</div>
          <div class="guide-row">
            <span class="guide-label">上下文窗口</span>
            <span class="guide-value">{{ selectedMeta.context ? selectedMeta.context.toLocaleString() + ' tokens' : '未公开，留空用默认' }}</span>
          </div>
          <div class="guide-row">
            <span class="guide-label">视觉 / 图片</span>
            <span class="guide-value">{{ selectedMeta.images ? '支持 → 打开「支持图片输入」开关' : '不支持 → 开关保持关闭' }}</span>
          </div>
          <div class="guide-row">
            <span class="guide-label">思考模式</span>
            <span class="guide-value">{{ selectedMeta.levels.length ? '支持 → 参数名 reasoning_effort，可选：' + selectedMeta.levels.join(' / ') : '不支持 → 保持关闭' }}</span>
          </div>
        </div>
      </NModal>
    </template>
    <template v-else>
    <header class="wc-head">
      <span class="wc-title">写入配置</span>
      <span class="wc-count">{{ count }} 个模型</span>
    </header>

    <p class="wc-lead">写进 <b>{{ targetName }}</b>：只替换墨桥写入的条目，其它工具与你手写的配置原样保留。</p>

    <NButton class="wc-btn" type="primary" size="small" block :disabled="writeDisabled" @click="emit('write')">
      {{ writeLabel }}
    </NButton>
    <p v-if="writeHint" class="wc-reason warn">{{ writeHint }}</p>

    <!-- 移除是危险操作，但不用粉红实心：和主按钮并排时两种填色会互相打架。
         ghost 描边保留红色语义，同时跟整排「描边次按钮」是同一种气质。 -->
    <NButton class="wc-btn" size="small" block ghost type="error" :disabled="removeDisabled" @click="emit('remove')">
      移除配置
    </NButton>
    <p v-if="removeHint" class="wc-reason">{{ removeHint }}</p>

    <details v-if="previewList.length" class="wc-preview">
      <summary>写入后客户端里会看到</summary>
      <div class="wc-chips">
        <span v-for="name in previewList" :key="name" class="wc-chip">{{ name }}</span>
        <span v-if="(preview || []).length > previewList.length" class="wc-more">…等 {{ (preview || []).length }} 个</span>
      </div>
    </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NModal, NSelect } from 'naive-ui'
import { callAction } from '../composables/useService'

const props = defineProps<{
  targetName: string
  writeLabel: string
  count: number
  writeDisabled: boolean
  writeReason: string
  removeDisabled: boolean
  removeReason: string
  /** 写入后客户端里会看到的模型名（前几个足够说明问题）。 */
  preview?: string[]
  /** Trae 引导模式：地址 + 复制密钥的动作名 + 逐个要填的模型 ID。 */
  guide?: { address: string, keyAction: string, models: string[] } | null
  /** 模型能力表（键 = 模型 ID）：选中后在弹窗里展示，指导 Trae 高级配置怎么填。 */
  meta?: Record<string, { context: number | null, images: boolean, levels: string[] }> | null
}>()
const emit = defineEmits<{ (e: 'write'): void, (e: 'remove'): void }>()

// 引导弹窗
const guideOpen = ref(false)
const selectedModel = ref('')
const modelOptions = computed(() => (props.guide?.models || []).map(name => ({ label: name, value: name })))
const copied = ref('')
async function copyText(text: string, tag = 'text') {
  try { await navigator.clipboard.writeText(text); copied.value = tag } catch { copied.value = '' }
}
function copyAddress() { if (props.guide) void copyText(props.guide.address, 'address') }
async function copyKey() { if (props.guide) { await callAction(props.guide.keyAction, undefined, 15000); copied.value = 'key' } }
function copySelected() { if (selectedModel.value) void copyText(selectedModel.value, 'model') }
const selectedMeta = computed(() => (selectedModel.value ? props.meta?.[selectedModel.value] ?? null : null))
watch(guideOpen, open => { if (open && !selectedModel.value) selectedModel.value = props.guide?.models?.[0] ?? '' })

// 说明只在"不能点"时出现；能点的时候不占版面。
const writeHint = computed(() => (props.writeDisabled ? props.writeReason : ''))
const removeHint = computed(() => (props.removeDisabled ? props.removeReason : ''))
const previewList = computed(() => (props.preview || []).slice(0, 6))
</script>

<style scoped>
.write-card { display: flex; flex-direction: column; gap: 8px; padding: 13px 14px 14px; min-width: 0; }
.wc-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.wc-title { font-size: 11px; font-weight: 650; letter-spacing: .04em; color: var(--muted); text-transform: uppercase; }
.wc-count { font-size: 11px; color: var(--accent-text); font-weight: 650; }
.wc-lead { margin: 0; font-size: 11.5px; line-height: 1.6; color: var(--muted); }
.wc-lead b { color: var(--text); font-weight: 650; }
.wc-btn { margin-top: 2px; }
.wc-reason { margin: 0; font-size: 10.5px; line-height: 1.55; color: var(--disabled-text); }
.wc-reason.warn { color: var(--warning-text); }

.wc-preview { margin-top: 2px; font-size: 11px; color: var(--muted); }
.wc-preview summary { cursor: pointer; color: var(--accent-text); }
.wc-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.wc-chip {
  max-width: 100%; padding: 1px 8px; border-radius: 999px; font-size: 10.5px;
  border: 1px solid var(--subtle-line); background: var(--detail-background); color: var(--text);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.wc-more { font-size: 10.5px; color: var(--disabled-text); }
.wc-kv { display: flex; flex-direction: column; gap: 2px; font-size: 11.5px; color: var(--muted); }
.wc-kv b { color: var(--text); font-weight: 600; font-size: 11px; overflow-wrap: anywhere; }
.wc-kv b.mono { font-family: var(--mono, ui-monospace, Consolas, monospace); }
.wc-actions { display: flex; gap: 6px; }
.wc-cap { display: flex; flex-direction: column; gap: 5px; margin-top: 6px; padding: 10px 12px; border-radius: 10px; background: var(--hover, rgba(0, 0, 0, .04)); }
.wc-cap-title { font-size: 11px; font-weight: 650; color: var(--accent-text); }

/* 引导弹窗表单卡片 */
.guide-section { margin-top: 12px; padding: 12px 14px; border-radius: 10px; background: var(--hover, rgba(0, 0, 0, .04)); }
.guide-section-title { font-size: 12px; font-weight: 650; color: var(--accent-text); margin-bottom: 8px; }
.guide-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 4px 0; }
.guide-label { font-size: 11.5px; color: var(--muted); flex-shrink: 0; }
.guide-value { font-size: 12px; color: var(--text); font-weight: 500; text-align: right; overflow-wrap: anywhere; }
.guide-value.mono { font-family: var(--mono, ui-monospace, Consolas, monospace); font-size: 11px; }
.guide-value.guide-muted { color: var(--disabled-text); font-weight: 400; }
.guide-actions-row { justify-content: flex-start; padding-top: 8px; }
.guide-cap { border-left: 2px solid var(--accent); }
</style>
