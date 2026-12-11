// LLM 协议适配层：把三种客户端格式（OpenAI Chat Completions v1、OpenAI Responses v2、
// Anthropic Messages）统一归一到内部 Chat Completions 表示，响应再转回原格式。
//
// 设计原则：
//   - 所有上游（OpenCode / AtomCode 网关 / 日日新）只说 Chat Completions，
//     所以内部表示就是 Chat Completions，适配层只做"入口转换 + 出口转换"。
//   - 图片归一化统一走 protocol.ts 的 normalizeImageContent，两种格式（Anthropic / OpenAI）
//     的图片写法都收。
//   - 流式响应按原格式发 SSE 事件，非流式按原格式发 JSON。

import { BridgeError } from './protocol.ts';

export type WireFormat = 'chat' | 'responses' | 'anthropic';

/** 根据路由判断客户端用的是哪种 LLM 协议格式。 */
export function detectFormat(route: string): WireFormat {
  if (route === '/v1/responses') return 'responses';
  if (route === '/v1/messages') return 'anthropic';
  return 'chat'; // /v1/chat/completions 及默认
}

// ─── 请求归一化：任意格式 → Chat Completions ───────────────────────────────

/**
 * 把 Responses API 请求归一到 Chat Completions。
 * Responses 的 input 是字符串或 item 数组；Chat Completions 的 messages 是消息数组。
 */
function normalizeResponsesToChat(body: Record<string, unknown>): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const type = String(item.type ?? '');
      if (type === 'message') {
        const role = String(item.role ?? 'user');
        const content = item.content;
        if (typeof content === 'string') {
          messages.push({ role, content });
        } else if (Array.isArray(content)) {
          // content 是 block 数组：text / image / function_call 等
          const parts: Array<Record<string, unknown>> = [];
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const blockType = String(block.type ?? '');
            if (blockType === 'input_text' || blockType === 'output_text' || blockType === 'text') {
              parts.push({ type: 'text', text: String(block.text ?? '') });
            } else if (blockType === 'input_image' || blockType === 'image_url') {
              // Responses 的图片在 input_image block 里
              const img = block.image_url ?? block;
              if (img && typeof img === 'object') {
                parts.push({ type: 'image_url', image_url: { url: String(img.url ?? '') } });
              }
            }
          }
          messages.push({ role, content: parts.length ? parts : [{ type: 'text', text: '' }] });
        } else {
          messages.push({ role, content: '' });
        }
      } else if (type === 'function_call') {
        // function_call item → assistant 消息里的 tool_calls
        const existing = messages.findLast(m => m.role === 'assistant');
        if (existing) {
          const calls = (existing.tool_calls ?? []) as Array<Record<string, unknown>>;
          calls.push({
            id: String(item.call_id ?? item.id ?? ''),
            type: 'function',
            function: { name: String(item.name ?? ''), arguments: String(item.arguments ?? '{}') },
          });
          existing.tool_calls = calls;
        } else {
          messages.push({
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: String(item.call_id ?? item.id ?? ''),
              type: 'function',
              function: { name: String(item.name ?? ''), arguments: String(item.arguments ?? '{}') },
            }],
          });
        }
      } else if (type === 'function_call_output') {
        // function_call_output → tool 消息
        messages.push({
          role: 'tool',
          tool_call_id: String(item.call_id ?? ''),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        });
      }
      // 其他 item 类型（reasoning 等）跳过
    }
  }
  // Responses 的 tools 格式与 Chat Completions 一致，原样保留
  return { ...body, messages, input: undefined };
}

/**
 * 把 Anthropic Messages 请求归一到 Chat Completions。
 * Anthropic 的 system 是独立字段；content 是 block 数组（text / image / tool_use / tool_result）。
 */
function normalizeAnthropicToChat(body: Record<string, unknown>): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  // system → 第一条 system 消息
  if (typeof body.system === 'string' && body.system) {
    messages.push({ role: 'system', content: body.system });
  }
  const rawMessages = body.messages;
  if (Array.isArray(rawMessages)) {
    for (const msg of rawMessages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role ?? 'user');
      const content = msg.content;
      if (typeof content === 'string') {
        messages.push({ role, content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      // content 是 block 数组
      const parts: Array<Record<string, unknown>> = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const blockType = String(block.type ?? '');
        if (blockType === 'text') {
          parts.push({ type: 'text', text: String(block.text ?? '') });
        } else if (blockType === 'image') {
          // Anthropic 图片：{ type: 'image', source: { type: 'base64', media_type, data } }
          parts.push({ type: 'image', source: block.source });
        } else if (blockType === 'tool_use') {
          // tool_use → tool_calls
          toolCalls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: { name: String(block.name ?? ''), arguments: JSON.stringify(block.input ?? {}) },
          });
        } else if (blockType === 'tool_result') {
          // tool_result → tool 消息（content 可能是 string 或 block 数组）
          const resultContent = block.content;
          let text = '';
          if (typeof resultContent === 'string') text = resultContent;
          else if (Array.isArray(resultContent)) {
            text = resultContent.map((c: any) => String(c.text ?? '')).join('');
          }
          messages.push({ role: 'tool', tool_call_id: String(block.tool_use_id ?? ''), content: text });
        }
      }
      if (toolCalls.length) {
        messages.push({ role: 'assistant', content: parts.length ? parts : '', tool_calls: toolCalls });
      } else {
        messages.push({ role, content: parts.length ? parts : [{ type: 'text', text: '' }] });
      }
    }
  }
  // Anthropic 的 tools 格式不同：{ name, description, input_schema }
  // Chat Completions 的 tools 格式：{ type: 'function', function: { name, description, parameters } }
  const tools = body.tools;
  if (Array.isArray(tools)) {
    body.tools = tools.map((t: any) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema ?? t.parameters },
    }));
  }
  return { ...body, messages };
}

/**
 * 统一入口：检测格式并归一到 Chat Completions。
 * 图片归一化（Anthropic / OpenAI 两种写法都收）由 protocol.ts 的 normalizeImageContent 负责。
 */
export async function normalizeRequest(
  body: Record<string, unknown>,
  format: WireFormat,
): Promise<Record<string, unknown>> {
  let normalized: Record<string, unknown>;
  if (format === 'responses') {
    normalized = normalizeResponsesToChat(body);
  } else if (format === 'anthropic') {
    normalized = normalizeAnthropicToChat(body);
  } else {
    normalized = body; // chat 已经是目标格式
  }
  // 统一归一图片（两种格式都走这里）
  if (Array.isArray(normalized.messages)) {
    normalized.messages = (await normalizeImageContent(normalized.messages)) as Array<Record<string, unknown>>;
  }
  return normalized;
}

// ─── 响应转换：Chat Completions → 任意格式 ───────────────────────────────

/**
 * 非流式响应转换：Chat Completions result → 目标格式。
 * result 是 protocol.ts 后端返回的 Chat Completions 形状。
 */
export function convertResponse(
  result: Record<string, unknown>,
  format: WireFormat,
  originalModel: string,
): Record<string, unknown> {
  if (format === 'responses') {
    return convertChatToResponses(result, originalModel);
  }
  if (format === 'anthropic') {
    return convertChatToAnthropic(result, originalModel);
  }
  // chat：原样返回，只补 model 字段
  result.model = originalModel;
  return result;
}

function convertChatToResponses(
  result: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const choice = (result.choices?.[0] ?? {}) as Record<string, any>;
  const message = choice.message ?? {};
  const content = String(message.content ?? '');
  const output: Array<Record<string, unknown>> = [];
  if (content) {
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] });
  }
  // tool_calls → function_call items
  const toolCalls = message.tool_calls as Array<Record<string, any>> | undefined;
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      output.push({
        type: 'function_call',
        call_id: tc.id ?? '',
        name: tc.function?.name ?? '',
        arguments: tc.function?.arguments ?? '{}',
      });
    }
  }
  return {
    id: String(result.id ?? `resp_${Date.now()}`),
    object: 'response',
    created_at: result.created ?? Math.floor(Date.now() / 1000),
    model,
    output,
    output_text: content,
    status: 'completed',
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

function convertChatToAnthropic(
  result: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  const choice = (result.choices?.[0] ?? {}) as Record<string, any>;
  const message = choice.message ?? {};
  const content = String(message.content ?? '');
  const blocks: Array<Record<string, unknown>> = [];
  if (content) {
    blocks.push({ type: 'text', text: content });
  }
  // tool_calls → tool_use blocks
  const toolCalls = message.tool_calls as Array<Record<string, any>> | undefined;
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      let input: Record<string, unknown> = {};
      try { input = JSON.parse(tc.function?.arguments ?? '{}'); } catch { /* 保留空 */ }
      blocks.push({
        type: 'tool_use',
        id: tc.id ?? '',
        name: tc.function?.name ?? '',
        input,
      });
    }
  }
  return {
    id: String(result.id ?? `msg_${Date.now()}`),
    type: 'message',
    role: 'assistant',
    model,
    content: blocks,
    stop_reason: choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn',
    ...(result.usage ? {
      usage: {
        input_tokens: Number((result.usage as any)?.prompt_tokens ?? 0),
        output_tokens: Number((result.usage as any)?.completion_tokens ?? 0),
      },
    } : {}),
  };
}

// ─── 流式响应转换 ─────────────────────────────────────────────────────────

/**
 * 流式 SSE 事件转换：Chat Completions chunk → 目标格式的 SSE 事件。
 * 返回 null 表示这个 chunk 不需要转发（跳过心跳等）。
 */
export function convertStreamChunk(
  chunk: Record<string, unknown>,
  format: WireFormat,
  isFirst: boolean,
): string | null {
  if (format === 'responses') {
    return convertChatChunkToResponsesStream(chunk, isFirst);
  }
  if (format === 'anthropic') {
    return convertChatChunkToAnthropicStream(chunk, isFirst);
  }
  // chat：原样 SSE
  return null; // chat 格式由 server.ts 的 sendSSE 直接处理
}

function convertChatChunkToResponsesStream(chunk: Record<string, unknown>, isFirst: boolean): string | null {
  const choice = (chunk.choices?.[0] ?? {}) as Record<string, any>;
  if (!choice) return null;
  const delta = choice.delta ?? {};
  const events: string[] = [];
  // 初始化事件
  if (isFirst) {
    const id = String(chunk.id ?? `resp_${Date.now()}`);
    events.push(`data: ${JSON.stringify({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', model: chunk.model ?? '' } })}\n\n`);
  }
  // 文本增量
  const text = String(delta.content ?? '');
  if (text) {
    events.push(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
  }
  // 推理增量
  const reasoning = String(delta.reasoning_content ?? '');
  if (reasoning) {
    events.push(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: reasoning })}\n\n`);
  }
  // tool_calls 增量
  const toolCalls = delta.tool_calls as Array<Record<string, any>> | undefined;
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      events.push(`data: ${JSON.stringify({ type: 'response.function_call_arguments.delta', delta: tc.function?.arguments ?? '', call_id: tc.id ?? '', name: tc.function?.name ?? '' })}\n\n`);
    }
  }
  // finish
  if (choice.finish_reason) {
    const output: Array<Record<string, unknown>> = [];
    if (text) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        output.push({ type: 'function_call', call_id: tc.id ?? '', name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '{}' });
      }
    }
    events.push(`data: ${JSON.stringify({ type: 'response.completed', response: { id: chunk.id ?? '', object: 'response', status: 'completed', output, model: chunk.model ?? '' } })}\n\n`);
  }
  return events.length ? events.join('') : null;
}

function convertChatChunkToAnthropicStream(chunk: Record<string, unknown>, isFirst: boolean): string | null {
  const choice = (chunk.choices?.[0] ?? {}) as Record<string, any>;
  if (!choice) return null;
  const delta = choice.delta ?? {};
  const events: string[] = [];
  // message_start
  if (isFirst) {
    events.push(`data: ${JSON.stringify({ type: 'message_start', message: { id: String(chunk.id ?? `msg_${Date.now()}`), type: 'message', role: 'assistant', content: [], model: chunk.model ?? '' } })}\n\n`);
  }
  // content_block_delta
  const text = String(delta.content ?? '');
  if (text) {
    events.push(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`);
  }
  // reasoning
  const reasoning = String(delta.reasoning_content ?? '');
  if (reasoning) {
    events.push(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: reasoning } })}\n\n`);
  }
  // tool_calls → tool_use blocks
  const toolCalls = delta.tool_calls as Array<Record<string, any>> | undefined;
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      events.push(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: tc.id ?? '', name: tc.function?.name ?? '' } })}\n\n`);
      events.push(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: tc.function?.arguments ?? '{}' } })}\n\n`);
    }
  }
  // message_delta (finish)
  if (choice.finish_reason) {
    const stopReason = choice.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn';
    events.push(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason } })}\n\n`);
    events.push('data: {"type":"message_stop"}\n\n');
  }
  return events.length ? events.join('') : null;
}

// ─── 图片归一化（共享） ───────────────────────────────────────────────────
// 图片归一化逻辑统一放在这里，OC 和 AC 两个桥都调用。
// 依赖 protocol.ts 的 sniffImageMime / readLocalImage。

import { sniffImageMime, readLocalImage } from './protocol.ts';

/**
 * 把所有图片格式统一成干净的 OpenAI image_url data URL。
 * 兼容：Anthropic base64、OpenAI data URL、纯 base64、file:// 本地路径。
 * 认不出的图片原样保留（下游按无图处理）。
 */
export async function normalizeImageContent(messages: unknown): Promise<unknown> {
  if (!Array.isArray(messages)) return messages;
  return Promise.all(messages.map(async (msg: any) => {
    const content = msg?.content;
    if (!Array.isArray(content)) return msg;
    const parts = await Promise.all(content.map(async (part: any) => {
      // Anthropic 形状：type=image + source.base64
      if (part?.type === 'image' && part?.source?.type === 'base64') {
        const normalized = await normalizeImageBlock(part.source.data);
        return normalized ?? part; // 认不出就原样保留
      }
      // OpenAI 形状：type=image_url
      if (part?.type === 'image_url') {
        const raw = typeof part.image_url?.url === 'string' ? part.image_url.url.trim() : '';
        if (!raw) return part;
        if (/^file:\/\//i.test(raw)) {
          const { decoded, mime } = await readLocalImage(raw);
          if (!mime) return part;
          return { type: 'image_url', image_url: { url: `data:${mime};base64,${decoded!.toString('base64')}` } };
        }
        // data URL 或纯 base64
        const comma = raw.indexOf(',');
        const candidate = comma >= 0 && /^data:/i.test(raw.slice(0, comma)) ? raw.slice(comma + 1) : raw;
        const normalized = await normalizeImageBlock(candidate);
        return normalized ?? part; // 认不出就原样保留
      }
      return part;
    }));
    return { ...msg, content: parts };
  }));
}

/** 解码 base64 → 魔数嗅探 → 重建干净 data URL。认不出返回原 part。 */
async function normalizeImageBlock(b64OrUrl: string): Promise<Record<string, unknown> | null> {
  // 如果传入的是 data URL，先截前缀
  const comma = b64OrUrl.indexOf(',');
  const candidate = comma >= 0 && /^data:/i.test(b64OrUrl.slice(0, comma)) ? b64OrUrl.slice(comma + 1) : b64OrUrl;
  const b64 = candidate.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const decoded = Buffer.from(b64, 'base64');
  const mime = decoded.length > 12 ? sniffImageMime(decoded) : null;
  if (!mime) return null;
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${decoded.toString('base64')}` } };
}
