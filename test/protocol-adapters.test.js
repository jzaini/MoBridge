import { test } from 'node:test';
import assert from 'node:assert';
import {
  detectFormat,
  normalizeRequest,
  convertResponse,
  convertStreamChunk,
} from '../src/service/domain/protocol-adapters.ts';

// ─── 格式检测 ───────────────────────────────────────────────────────────

test('detectFormat：三种路由各自识别', () => {
  assert.equal(detectFormat('/v1/chat/completions'), 'chat');
  assert.equal(detectFormat('/v1/responses'), 'responses');
  assert.equal(detectFormat('/v1/messages'), 'anthropic');
  assert.equal(detectFormat('/v1/unknown'), 'chat'); // 默认 chat
});

// ─── Responses → Chat Completions 归一化 ────────────────────────────────

test('Responses：字符串 input 转成 user 消息', async () => {
  const result = await normalizeRequest({ model: 'test', input: 'Hello' }, 'responses');
  assert.deepEqual(result.messages, [{ role: 'user', content: 'Hello' }]);
  assert.equal(result.input, undefined);
});

test('Responses：item 数组 message 转成消息', async () => {
  const result = await normalizeRequest({
    model: 'test',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
  }, 'responses');
  assert.deepEqual(result.messages, [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]);
});

test('Responses：function_call + function_call_output 转成 tool 消息', async () => {
  const result = await normalizeRequest({
    model: 'test',
    input: [
      { type: 'message', role: 'user', content: 'weather?' },
      { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"SF"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"temp":70}' },
    ],
  }, 'responses');
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[0].role, 'user');
  assert.equal(result.messages[1].role, 'assistant');
  assert.equal(result.messages[1].tool_calls[0].function.name, 'get_weather');
  assert.equal(result.messages[2].role, 'tool');
  assert.equal(result.messages[2].tool_call_id, 'call_1');
});

// ─── Anthropic → Chat Completions 归一化 ───────────────────────────────

test('Anthropic：system 字段转成 system 消息', async () => {
  const result = await normalizeRequest({
    model: 'test',
    system: 'You are helpful.',
    messages: [{ role: 'user', content: 'Hi' }],
  }, 'anthropic');
  assert.equal(result.messages[0].role, 'system');
  assert.equal(result.messages[0].content, 'You are helpful.');
  assert.equal(result.messages[1].role, 'user');
});

test('Anthropic：tool_use block 转成 tool_calls', async () => {
  const result = await normalizeRequest({
    model: 'test',
    messages: [{
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'tu_1', name: 'search', input: { q: 'test' } },
      ],
    }],
  }, 'anthropic');
  assert.equal(result.messages[0].role, 'assistant');
  assert.equal(result.messages[0].content[0].type, 'text');
  assert.equal(result.messages[0].tool_calls[0].function.name, 'search');
  assert.equal(result.messages[0].tool_calls[0].id, 'tu_1');
});

test('Anthropic：tool_result block 转成 tool 消息', async () => {
  const result = await normalizeRequest({
    model: 'test',
    messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'get_weather', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '70F' }] },
    ],
  }, 'anthropic');
  assert.equal(result.messages[2].role, 'tool');
  assert.equal(result.messages[2].tool_call_id, 'tu_1');
  assert.equal(result.messages[2].content, '70F');
});

test('Anthropic：tools 格式转换 input_schema → parameters', async () => {
  const result = await normalizeRequest({
    model: 'test',
    tools: [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'Hi' }],
  }, 'anthropic');
  assert.equal(result.tools[0].type, 'function');
  assert.equal(result.tools[0].function.name, 'get_weather');
  assert.deepEqual(result.tools[0].function.parameters, { type: 'object' });
});

// ─── Chat Completions → Responses 响应转换 ──────────────────────────────

test('convertResponse：Chat → Responses 文本响应', () => {
  const result = convertResponse({
    id: 'chatcmpl-123',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
  }, 'responses', 'test-model');
  assert.equal(result.object, 'response');
  assert.equal(result.output[0].type, 'message');
  assert.equal(result.output_text, 'Hello!');
  assert.equal(result.model, 'test-model');
});

test('convertResponse：Chat → Responses tool_calls 转 function_call', () => {
  const result = convertResponse({
    id: 'chatcmpl-456',
    choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }] }, finish_reason: 'tool_calls' }],
  }, 'responses', 'test-model');
  assert.equal(result.output[0].type, 'function_call');
  assert.equal(result.output[0].call_id, 'call_1');
  assert.equal(result.output[0].name, 'get_weather');
});

// ─── Chat Completions → Anthropic 响应转换 ─────────────────────────────

test('convertResponse：Chat → Anthropic 文本响应', () => {
  const result = convertResponse({
    id: 'chatcmpl-789',
    choices: [{ index: 0, message: { role: 'assistant', content: 'Hi there' }, finish_reason: 'stop' }],
  }, 'anthropic', 'test-model');
  assert.equal(result.type, 'message');
  assert.equal(result.role, 'assistant');
  assert.equal(result.content[0].type, 'text');
  assert.equal(result.content[0].text, 'Hi there');
  assert.equal(result.stop_reason, 'end_turn');
});

test('convertResponse：Chat → Anthropic tool_calls 转 tool_use', () => {
  const result = convertResponse({
    id: 'chatcmpl-abc',
    choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'search', arguments: '{"q":"test"}' } }] }, finish_reason: 'tool_calls' }],
  }, 'anthropic', 'test-model');
  assert.equal(result.content[0].type, 'tool_use');
  assert.equal(result.content[0].id, 'tu_1');
  assert.equal(result.content[0].name, 'search');
  assert.equal(result.stop_reason, 'tool_use');
});

// ─── 流式 SSE 转换 ─────────────────────────────────────────────────────

test('convertStreamChunk：Responses 流式事件', () => {
  const chunk = {
    id: 'chatcmpl-stream',
    model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }],
  };
  const result = convertStreamChunk(chunk, 'responses', true);
  assert.ok(result.includes('response.created'));
  assert.ok(result.includes('response.output_text.delta'));
  assert.ok(result.includes('"delta":"Hello"'));
});

test('convertStreamChunk：Anthropic 流式事件', () => {
  const chunk = {
    id: 'chatcmpl-stream',
    model: 'test',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }],
  };
  const result = convertStreamChunk(chunk, 'anthropic', true);
  assert.ok(result.includes('message_start'));
  assert.ok(result.includes('content_block_delta'));
  assert.ok(result.includes('"text":"Hi"'));
});

test('convertStreamChunk：chat 格式返回 null（由 sendSSE 处理）', () => {
  const chunk = { choices: [{ delta: { content: 'test' } }] };
  assert.equal(convertStreamChunk(chunk, 'chat', true), null);
});

// ─── 图片归一化（共享） ─────────────────────────────────────────────────

test('normalizeRequest：Anthropic 图片归一到 data URL', async () => {
  // 用真实 PNG 头（>12 字节才能通过魔数嗅探）
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const result = await normalizeRequest({
    model: 'test',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngHeader.toString('base64') } },
      ],
    }],
  }, 'anthropic');
  const imgPart = result.messages[0].content[1];
  assert.equal(imgPart.type, 'image_url');
  assert.ok(imgPart.image_url.url.startsWith('data:image/png;base64,'));
});

test('normalizeRequest：OpenAI data URL 图片归一', async () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const result = await normalizeRequest({
    model: 'test',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + pngHeader.toString('base64') } },
      ],
    }],
  }, 'chat');
  const imgPart = result.messages[0].content[1];
  assert.equal(imgPart.type, 'image_url');
  assert.ok(imgPart.image_url.url.startsWith('data:image/png;base64,'));
});
