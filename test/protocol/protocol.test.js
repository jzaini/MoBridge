import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepare, decode, completion, sendSSE, BridgeError } from '../../src/service/domain/protocol.ts';

const model = (extra = {}) => ({ id: 'opencode/big-pickle', name: 'Big Pickle', images: false, toolcall: true, reasoning: true, variants: {}, ...extra });
const readTool = { type: 'function', function: { name: 'Read', description: 'read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } };
const ask = (patch = {}) => ({ model: 'OC · Big Pickle', messages: [{ role: 'user', content: 'hi' }], ...patch });

test('请求校验：消息、模型、n、角色、工具、tool_choice 各有明确错误', async () => {
  assert.rejects(async () => await prepare({}, [model()]), /messages must be a nonempty array/);
  assert.rejects(async () => await prepare(ask({ model: 'nope' }), [model()]), /Select an available free model/);
  assert.rejects(async () => await prepare(ask({ n: 2 }), [model()]), /Only n=1 is supported/);
  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'robot', content: 'x' }] }), [model()]), /Unknown message role/);
  assert.rejects(async () => await prepare(ask({ tools: [{ type: 'web_search' }] }), [model()]), /Only function tools are supported/);
  assert.rejects(async () => await prepare(ask({ tools: [readTool, readTool] }), [model()]), /Duplicate tool names/);
  assert.rejects(async () => await prepare(ask({ tool_choice: 'sometimes' }), [model()]), /Invalid tool_choice/);
  assert.rejects(async () => await prepare(ask({ tool_choice: { type: 'function', function: { name: 'Write' } }, tools: [readTool] }), [model()]), /Requested tool is unavailable/);
  assert.rejects(async () => await prepare(ask({ tool_choice: 'required' }), [model()]), /Requested tool is unavailable/);
});

test('模型可以用上游 id 或客户端可见 id 指定', async () => {
  assert.equal((await prepare(ask(), [model()])).model.id, 'opencode/big-pickle');
  assert.equal((await prepare(ask({ model: 'opencode/big-pickle' }), [model()])).model.id, 'opencode/big-pickle');
  // 两个模型映射到同一个可见 id 时按未找到处理，绝不猜。
  assert.rejects(async () => await prepare(ask(), [model(), model({ id: 'opencode/other', name: 'Big Pickle' })]), /Select an available free model/);
});

test('推理档位：可映射就用 variant，不认识的档位报 400，无 variants 的模型宽容放行', async () => {
  const withVariants = model({ variants: { fast: { reasoningEffort: 'low' } } });
  assert.equal((await prepare(ask({ reasoning_effort: 'low' }), [withVariants])).variant, 'fast');
  assert.rejects(async () => await prepare(ask({ reasoning_effort: 'high' }), [withVariants]), /Requested reasoning effort is not available/);
  // WorkBuddy 对"支持推理但没有档位"的模型也会带上默认档位：照收，走默认模式。
  assert.equal((await prepare(ask({ reasoning_effort: 'high' }), [model()])).variant, undefined);
  // 模型明确不支持推理时，带档位属于请求错了，不是可以宽容的情形。
  assert.rejects(async () => await prepare(ask({ reasoning: { effort: 'medium' } }), [model({ reasoning: false })]), /Requested reasoning effort is not available/);
});

test('图片归一化：纯 base64、mime 不规范、带空白都能收；URL 与非图片数据拒绝', async () => {
  const pngData = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
  const jpegData = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)]);
  const png = 'data:image/png;base64,' + pngData.toString('base64');
  const request = await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: png } }] }] }), [model({ images: true })]);
  assert.equal(request.images.length, 1);
  assert.equal(request.images[0].filename, 'message-1-image-2.png');
  assert.equal(request.images[0].mime, 'image/png');
  assert.match(JSON.parse(request.text)[0].content, /\[Attached image: message-1-image-2\.png\]/);
  assert.match(request.system, /Images are attached separately/);

  // Qoder 形态①：纯 base64 无 dataURL 前缀——按魔数认出类型
  const rawB64 = await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: jpegData.toString('base64') } }] }] }), [model({ images: true })]);
  assert.equal(rawB64.images[0].mime, 'image/jpeg');
  assert.match(rawB64.images[0].url, /^data:image\/jpeg;base64,/);
  // Qoder 形态②：mime 自报不规范(image/jpg)——按魔数修正
  const lying = await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpg;base64,' + jpegData.toString('base64') } }] }] }), [model({ images: true })]);
  assert.equal(lying.images[0].mime, 'image/jpeg');
  // Qoder 形态③：base64 带空白/换行(MIME 每 76 字符换行的老习惯)
  const wrapped = 'data:image/png;base64,' + pngData.toString('base64').replace(/(.{10})/g, '$1\n');
  const spaced = await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: wrapped } }] }] }), [model({ images: true })]);
  assert.equal(spaced.images[0].mime, 'image/png');

  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: png } }] }] }), [model({ images: false })]), /does not declare image input/);
  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }), [model({ images: true })]), /base64 data URLs/);
  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,!!!!' } }] }] }), [model({ images: true })]), /base64 data URLs/);
  // 魔数不对的 base64(文本字节)同样拒绝——嗅探是安全边界，不放宽到"任意字节"
  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: Buffer.from('definitely not an image').toString('base64') } }] }] }), [model({ images: true })]), /base64 data URLs/);
  assert.rejects(async () => await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'audio', data: 'x' }] }] }), [model({ images: true })]), /Unsupported message content type/);
});

test('仅对话模型：带工具直接拒绝，系统提示换成纯文本版', async () => {
  assert.rejects(async () => await prepare(ask({ tools: [readTool] }), [model({ chatOnly: true })]), /仅支持普通对话/);
  const request = await prepare(ask(), [model({ chatOnly: true })]);
  assert.equal(request.chatOnly, true);
  assert.equal(request.choice, 'none');
  assert.match(request.system, /You have no tools/);
});

test('系统提示带上外部工具表与 tool_choice 的约束', async () => {
  const request = await prepare(ask({ tools: [readTool], tool_choice: 'none' }), [model()]);
  assert.match(request.system, /calls MUST be empty\./);
  assert.equal(request.tools.length, 1);

  const forced = await prepare(ask({ tools: [readTool], tool_choice: { type: 'function', function: { name: 'Read' } } }), [model()]);
  assert.match(forced.system, /Call ONLY "Read" at least once\./);
  assert.equal(forced.forced, 'Read');

  const noParallel = await prepare(ask({ tools: [readTool], parallel_tool_calls: false }), [model()]);
  assert.match(noParallel.system, /Return at most one tool call\./);
  assert.equal(noParallel.parallel, false);
});

test('解码：容忍三种等价表达，但拒绝含糊与伪造的调用', async () => {
  const request = await prepare(ask({ tools: [readTool] }), [model()]);
  // 1) content 为 null 的纯调用
  const a = decode('{"content":null,"calls":[{"name":"Read","arguments":{"file_path":"/a"}}]}', request);
  assert.equal(a.content, null);
  assert.equal(a.tool_calls[0].function.name, 'Read');
  assert.equal(a.tool_calls[0].function.arguments, '{"file_path":"/a"}');
  // 2) OpenAI 风格的 tool_calls 字段
  const b = decode('{"content":"","tool_calls":[{"type":"function","function":{"name":"Read","arguments":"{\\"file_path\\":\\"/b\\"}"}}]}', request);
  assert.equal(b.tool_calls[0].function.name, 'Read');
  // 3) calls 被二次 JSON 编码
  const c = decode('{"content":"ok","calls":"[{\\"name\\":\\"Read\\",\\"arguments\\":{\\"file_path\\":\\"/c\\"}}]"}', request);
  assert.equal(c.tool_calls[0].function.name, 'Read');
  // 4) 代码围栏
  const d = decode('```json\n{"content":"hi","calls":[]}\n```', request);
  assert.equal(d.content, 'hi');
  // 两个字段同时出现 → 含糊
  assert.throws(() => decode('{"content":"x","calls":[],"tool_calls":[]}', request), /Ambiguous tool call fields/);
  // 把调用摊平到信封上 → 不能当成纯文本收下
  assert.throws(() => decode('{"name":"Read","arguments":{}}', request), /Invalid model response envelope/);
  // 参数不是合法 JSON
  assert.throws(() => decode('{"content":"","calls":[{"name":"Read","arguments":"{oops"}]}', request), /not valid JSON/);
});

test('解码：按 tool_choice 复核调用数，并落实消息里的 id', async () => {
  const required = await prepare(ask({ tools: [readTool], tool_choice: 'required' }), [model()]);
  assert.throws(() => decode('{"content":"不用工具了","calls":[]}', required), /Model omitted required tool/);

  const none = await prepare(ask({ tool_choice: 'none' }), [model()]);
  assert.throws(() => decode('{"content":"","calls":[{"name":"Read","arguments":{}}]}', none), /Model violated tool_choice:none/);

  const serial = await prepare(ask({ tools: [readTool], parallel_tool_calls: false }), [model()]);
  assert.throws(() => decode('{"content":"","calls":[{"name":"Read","arguments":{"file_path":"/a"}},{"name":"Read","arguments":{"file_path":"/b"}}]}', serial), /multiple tools when disabled/);

  const request = await prepare(ask({ tools: [readTool] }), [model()]);
  assert.throws(() => decode('{"content":"","calls":[{"name":"Bash","arguments":{"command":"ls"}}]}', request), /Invalid or unlisted tool call/);
  const message = decode('{"content":"","calls":[{"name":"Read","arguments":{"file_path":"/a"}}]}', request);
  assert.match(message.tool_calls[0].id, /^call_[0-9a-f]{32}$/);
});

test('usage 换算成 OpenAI 口径：缓存与思考都算进总量', async () => {
  const result = completion('OC · Big Pickle', { role: 'assistant', content: 'hi' }, { input: 100, output: 20, reasoning: 7, cache: { read: 30, write: 5 } });
  assert.equal(result.usage.prompt_tokens, 135);
  assert.equal(result.usage.completion_tokens, 27);
  assert.equal(result.usage.total_tokens, 162);
  assert.equal(result.usage.prompt_tokens_details.cached_tokens, 30);
  assert.equal(result.usage.completion_tokens_details.reasoning_tokens, 7);
  assert.equal(result.choices[0].finish_reason, 'stop');
  // 上游没给用量时不编造 usage 字段
  assert.equal(completion('m', { role: 'assistant', content: 'x' }, undefined).usage, undefined);
  // 有工具调用时 finish_reason 是 tool_calls
  assert.equal(completion('m', { role: 'assistant', content: null, tool_calls: [{}] }, undefined).choices[0].finish_reason, 'tool_calls');
});

test('SSE：分片顺序稳定，usage 只在被要求时出现', async () => {
  const writes = [];
  const res = { write: chunk => writes.push(chunk), end: chunk => writes.push(chunk) };
  const result = completion('OC · Big Pickle', { role: 'assistant', content: 'hello', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{}' } }] }, { input: 3, output: 4 });
  sendSSE(res, result, false, false);
  const frames = writes.join('').split('\n\n').filter(Boolean);
  assert.match(frames[0], /"role":"assistant"/);
  assert.match(frames[1], /"content":"hello"/);
  assert.match(frames[2], /"tool_calls":\[\{"index":0/);
  assert.ok(!writes.join('').includes('"usage"'));
  assert.match(writes.at(-1), /data: \[DONE\]/);

  const withUsage = [];
  sendSSE({ write: c => withUsage.push(c), end: c => withUsage.push(c) }, result, true, true);
  assert.match(withUsage.join(''), /"usage":/);
  assert.ok(!withUsage.join('').includes('"role":"assistant"'));
});

test('BridgeError 带上状态码与错误码', async () => {
  const error = new BridgeError('nope', 502, 'invalid_tool_call');
  assert.equal(error.status, 502);
  assert.equal(error.code, 'invalid_tool_call');
  assert.equal(new BridgeError('x').status, 400);
});


// ---- file:// 本地图片(Qoder 上传本地文件的形态)----

// 造一张真实 PNG(魔数 + 足够字节)和一张伪装成 .png 的文本文件
const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mobridge-img-'));
const realPng = path.join(tmpDir, 'real.png');
const fakePng = path.join(tmpDir, 'fake.png');
const textTxt = path.join(tmpDir, 'note.txt');
fsSync.writeFileSync(realPng, pngBytes);
fsSync.writeFileSync(fakePng, Buffer.from('definitely not an image'));
fsSync.writeFileSync(textTxt, Buffer.from('plain text'));

test('file:// 本地 PNG 能收,按魔数认出类型', async () => {
  const r = await prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pathToFileURL(realPng).href } }] }] }), [model({ images: true })]);
  assert.equal(r.images.length, 1);
  assert.equal(r.images[0].mime, 'image/png');
  assert.match(r.images[0].url, /^data:image\/png;base64,/);
});

test('file:// 非图片扩展名拒绝(.txt)', async () => {
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pathToFileURL(textTxt).href } }] }] }), [model({ images: true })]), /base64 data URLs/);
});

test('file:// 伪造扩展名拒绝(.png 实际是文本,魔数嗅探失败)', async () => {
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pathToFileURL(fakePng).href } }] }] }), [model({ images: true })]), /base64 data URLs/);
});

test('file:// 文件不存在拒绝', async () => {
  const missing = pathToFileURL(path.join(tmpDir, 'nope.png')).href;
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: missing } }] }] }), [model({ images: true })]), /base64 data URLs/);
});

test('file:// 超大文件报 image_too_large', async () => {
  const big = path.join(tmpDir, 'big.png');
  fsSync.writeFileSync(big, Buffer.concat([pngBytes.subarray(0, 8), Buffer.alloc(21 * 1024 * 1024, 1)]));
  await assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pathToFileURL(big).href } }] }] }), [model({ images: true })]), /Image file too large/);
});

test('http(s):// 远程地址拒绝(防 SSRF,不代理远程图片)', async () => {
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }), [model({ images: true })]), /base64 data URLs/);
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://example.com/a.png' } }] }] }), [model({ images: true })]), /base64 data URLs/);
});

test('file:// 不支持的模型仍拒绝(does not declare image input)', async () => {
  assert.rejects(async () => prepare(ask({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: pathToFileURL(realPng).href } }] }] }), [model({ images: false })]), /does not declare image input/);
});
