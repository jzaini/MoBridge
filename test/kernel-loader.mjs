// 未执行 npm install 的工作区测试解析器：优先使用已安装依赖，否则指向真实 kernel 构建产物。
// 不创建 node_modules、不复制包、不提供任何替身实现。
import { registerHooks } from 'node:module';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
let kernel;
try { kernel = require.resolve('@mofamily/kernel'); }
catch { kernel = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../15_mofamily/mokernel/dist/index.js'); }

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@mofamily/kernel') return { url: pathToFileURL(kernel).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
