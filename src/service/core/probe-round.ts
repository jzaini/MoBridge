export interface ProbeRound {
  started: true;
  reused: number;
  probing: number;
  /** 非枚举字段：启动流程可 await，面板的立即 JSON 响应不泄露 Promise。 */
  completion: Promise<void>;
}

/** 探测交互保持“已开始”的即时响应，同时给启动页一个可等待的整轮完成信号。 */
export function probeRound(summary: { reused: number, probing: number }, completion: Promise<void>): ProbeRound {
  const result = { started: true as const, ...summary };
  return Object.defineProperty(result, 'completion', { value: completion, enumerable: false }) as ProbeRound;
}
