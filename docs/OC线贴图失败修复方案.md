# OC 线贴图失败修复方案（Qoder `file://` 路径支持）

> 状态：待评审
> 日期：2026-12-07
> 关联问题：Qoder 贴图报 `Images must be PNG, JPEG, WebP or GIF base64 data URLs`

---

## 一、问题回顾

### 1.1 现象
Qoder 里给 OC 线（`opencode/*` 模型）贴图，转发口返回 HTTP 400：
```
Images must be PNG, JPEG, WebP or GIF base64 data URLs
```
sn（日日新）、at（AtomCode）线贴图正常，只有 oc 线挂。

### 1.2 根因（已实测确认）
扒 Qoder 客户端 SDK（`qoder-worker-runtime.obf.mjs`）的图片构造逻辑：

```js
static toUrl(A){
  return "base64"===A.type
    ? `data:${A.mediaType};base64,${A.data}`   // base64 → 标准 dataURL
    : A.url                                      // url 类型 → 原样透传 URL
}
static resolveSource(e){
  ...
  return t ? A.resolveBase64(...)      // data: 前缀 → base64
    : {type:"url", url:e.url}          // ← file:// 或 http:// 原样透传
}
```

**Qoder 上传本地文件时，发的是 `file:///D:/截图.png` 这种本地路径 URL，不是 base64。**

墨桥 `protocol.ts:75` 的图片校验只处理 base64/dataURL，遇到含 `:` 的 URL，字符集校验失败 → 抛错。

### 1.3 上游链路已验证通畅
启动原生 OpenCode 服务，用墨桥完全相同的格式实测：
- 真实尺寸 PNG（100×100）+ `{type:'file', mime, url:'data:image/png;base64,...', filename}` → **HTTP 200，模型正常识别图片**
- 之前看到的 `BadRequest` 是测试用的 1×1 极小 PNG 解码失败导致，**不是墨桥 bug**

**结论：只需修 `file://` 支持，上游无需改动。**

---

## 二、影响范围

### 2.1 走 OC 线（31280）的客户端
DSH、墨坊、Qoder、Trae、WorkBuddy **全部走同一个转发口 31280，共用 `protocol.ts` 同一套图片校验**。

### 2.2 各客户端图片形态差异
| 客户端 | 图片形态 | 0.2.3 现状 |
|--------|---------|-----------|
| **Qoder** | `file://` 本地路径（实测确认） | **挂，需修** |
| DSH / 墨坊 / Trae / WorkBuddy | 标准 dataURL / base64 | 已能处理 |

0.2.3 的归一化修复对 base64/dataURL 形态**有效**（实测纯 base64 能过校验到达上游）。问题只出在 Qoder 特有的 `file://` 路径形态。

---

## 三、修复方案

### 3.1 核心改动：`protocol.ts` 图片处理支持 `file://`

**当前逻辑**（`protocol.ts:64-78`）：
```js
const url = p.image_url?.url;
const raw = typeof url === 'string' ? url.trim() : '';
const comma = raw.indexOf(',');
const candidate = comma >= 0 && /^data:/i.test(raw.slice(0, comma)) ? raw.slice(comma + 1) : raw;
const b64 = candidate.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
const decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null;
const mime = decoded && decoded.length > 12 ? sniffImageMime(decoded) : null;
if (!mime) throw new BridgeError('Images must be PNG, JPEG, WebP or GIF base64 data URLs', 400, 'unsupported_content');
```

**改造后逻辑**（伪代码）：
```js
const url = p.image_url?.url;
const raw = typeof url === 'string' ? url.trim() : '';

let decoded, mime;

if (/^file:\/\//i.test(raw)) {
  // 分支 A：file:// 本地路径 → 读文件
  ({ decoded, mime } = await readLocalImage(raw));
} else {
  // 分支 B：base64 / dataURL（现有逻辑不变）
  const comma = raw.indexOf(',');
  const candidate = comma >= 0 && /^data:/i.test(raw.slice(0, comma)) ? raw.slice(comma + 1) : raw;
  const b64 = candidate.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  decoded = /^[A-Za-z0-9+/]+={0,2}$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  mime = decoded && decoded.length > 12 ? sniffImageMime(decoded) : null;
}

if (!mime) throw new BridgeError('Images must be PNG, JPEG, WebP or GIF base64 data URLs', 400, 'unsupported_content');
```

### 3.2 新增函数：`readLocalImage(fileUrl)`

```js
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

// 允许的图片扩展名（白名单，防任意文件读取）
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
// 单图大小上限：10 MB
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

async function readLocalImage(fileUrl) {
  // 1. 解析 file:// → 本地路径
  let filePath;
  try {
    filePath = fileURLToPath(fileUrl);
  } catch {
    return { decoded: null, mime: null };  // URL 格式非法
  }

  // 2. 扩展名白名单校验（防读 .exe/.txt 等非图片）
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXT.has(ext)) {
    return { decoded: null, mime: null };
  }

  // 3. 读文件（限制大小）
  let buf;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new BridgeError(`Image file too large (max ${MAX_IMAGE_BYTES / 1024 / 1024} MB)`, 400, 'image_too_large');
    }
    buf = await fs.readFile(filePath);
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    return { decoded: null, mime: null };  // 文件不存在/无权限
  }

  // 4. 按魔数嗅探真实 mime（复用现有 sniffImageMime）
  const mime = buf.length > 12 ? sniffImageMime(buf) : null;
  return { decoded: buf, mime };
}
```

### 3.3 异步改造：`prepare()` 改为 `async`

**影响面**：
- `prepare()` 当前是同步函数，需改为 `async function prepare(...)`
- 调用方 3 处，全部已在 async 上下文里，加 `await` 即可：
  - `server.ts:115`：`const request = await prepare(body, getModels());`（handler 是 `async (req, res)`）
  - `main.ts:652`：`prepare(probeBody(...))` → `await prepare(...)`（在 `async () =>` worker 里）
  - `main.ts:671`：`prepare({...})` → `await prepare(...)`（在 async 探测流程里）

**风险**：低。三处调用方都已在 async 函数里，加 `await` 不改变控制流。

### 3.4 安全限制（必须）

| 限制 | 目的 | 实现 |
|------|------|------|
| **扩展名白名单** | 防读 `.exe`/`.txt` 等非图片 | `IMAGE_EXT.has(ext)` |
| **大小上限 10MB** | 防读超大文件拖垮服务 | `stat.size > MAX_IMAGE_BYTES` |
| **拒绝 `http(s)://`** | 防 SSRF（不代理远程地址） | 只处理 `file://`，其他 URL 走 base64 分支自然失败 |
| **魔数嗅探** | 防伪造扩展名（`.png` 实际是 `.exe`） | `sniffImageMime(buf)` 按真实字节判定 |

**SSRF 防护说明**：`http(s)://` URL 不读、不代理，直接走 base64 分支 → 字符集校验失败 → 抛 `Images must be...`。这与现有行为一致，不引入新风险。

---

## 四、测试计划

### 4.1 单元测试（`test/protocol/protocol.test.js`）

新增用例：
1. **file:// 合法 PNG** → 解析成功，`images[0].mime === 'image/png'`
2. **file:// 非图片扩展名**（`.txt`/`.exe`）→ 抛 `unsupported_content`
3. **file:// 文件不存在** → 抛 `unsupported_content`
4. **file:// 超大文件**（>10MB）→ 抛 `image_too_large`
5. **http:// URL** → 抛 `unsupported_content`（防 SSRF）
6. **file:// 伪造扩展名**（`.png` 实际是文本）→ 抛 `unsupported_content`（魔数嗅探失败）
7. **base64/dataURL 回归** → 现有用例全部通过（确保没改坏）

### 4.2 集成测试（手动）
1. 启动墨桥服务
2. 用 curl 发 `file://` 路径图片请求 → 期望 200
3. 用 curl 发 `http://` 远程图片请求 → 期望 400 `unsupported_content`
4. Qoder 里贴图 → 期望正常识别

---

## 五、风险点

| 风险 | 等级 | 缓解 |
|------|------|------|
| `prepare()` 改 async 引入回归 | 低 | 三处调用方都已在 async 里，加 `await` 即可；跑全量单测 |
| 文件读取阻塞事件循环 | 低 | `fs.readFile` 是异步非阻塞；10MB 上限防超大文件 |
| 路径遍历攻击（`file:///etc/passwd`） | 中 | 扩展名白名单挡住非图片；魔数嗅探挡住伪造扩展名 |
| SSRF（`http://` 远程地址） | 中 | 只处理 `file://`，`http(s)://` 走 base64 分支自然失败 |
| Qoder 发的 `file://` 路径带中文/空格 | 低 | `fileURLToPath` 自动解码 URL 编码；测试覆盖中文路径 |

---

## 六、改动文件清单

| 文件 | 改动 |
|------|------|
| `src/service/domain/protocol.ts` | `prepare()` 改 async；新增 `readLocalImage()`；图片处理加 `file://` 分支 |
| `src/service/core/server.ts` | line 115 加 `await` |
| `src/service/core/main.ts` | line 652、671 加 `await` |
| `test/protocol/protocol.test.js` | 新增 7 个 `file://` 相关用例 |

---

## 七、验证步骤（改完后）

1. `npm run typecheck` → 类型检查通过
2. `npm test` → 全量单测通过（含新增 7 个用例）
3. `npm run build:service` → 构建成功
4. 手动测试：
   - curl 发 `file:///C:/test.png` → 200
   - curl 发 `http://example.com/a.png` → 400 `unsupported_content`
   - Qoder 贴图 → 正常识别

---

## 八、待确认

1. **大小上限 10MB 是否合适？**（Qoder 截图通常 < 5MB，但高清图可能更大）
2. **是否需要支持 `http(s)://` 远程图片？**（当前方案拒绝，防 SSRF；如需支持要加代理逻辑，风险高）
3. **`prepare()` 改 async 是否影响其他调用方？**（已确认只有 3 处，都在 async 里）
