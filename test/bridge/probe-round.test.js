import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeRound } from '../../src/service/core/probe-round.ts';

test('启动探测可等待整轮完成，面板响应仍只含即时摘要', async () => {
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  const round = probeRound({ reused: 2, probing: 3 }, completion);
  assert.deepEqual(JSON.parse(JSON.stringify(round)), { started: true, reused: 2, probing: 3 });
  let waited = false;
  const waiting = round.completion.then(() => { waited = true; });
  await Promise.resolve();
  assert.equal(waited, false, 'worker 未完成时启动等待不能提前放行');
  finish();
  await waiting;
  assert.equal(waited, true);
});
