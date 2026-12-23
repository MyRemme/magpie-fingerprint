// magpie-fingerprint 修复后复核用例。在项目根目录用 Node.js 22+ 运行。
// 每项断言表达建议行为。适配新版前端导出的纯函数，03–11 的行为断言保留。
import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(process.argv[2] || '.');
const local = (file) => import(pathToFileURL(join(root, file)).href);
const {parseBatchExternalKeys:parseBatch,externalCredentials}=await local('ui/workbench-helpers.js');
const { createJobManager } = await local('lib/jobs.mjs');
const { createScheduler } = await local('lib/schedule.mjs');
const { createLoopbackServer } = await local('lib/server.mjs');
const { stripSecrets } = await local('lib/secrets.mjs');
const { notifyIfAnomaly } = await local('lib/notify.mjs');
const { withCleanStreamDrain } = await local('lib/stream-drain.mjs');
const { getDetector, resetDetectorCache, evaluateVerdict, probeProtocol } = await local('lib/detect.mjs');
const sdk = await local('node_modules/lmfpd-sdk/index.js');

// 屏蔽真实网络和本机参考库。服务端接口直接调用 handle，不监听端口。
const offline = async () => { throw Error('No network in review checks'); };
globalThis.fetch = offline;
process.env.XDG_CACHE_HOME = join(root, 'review-missing-cache-56c4');
const baseUrl = 'https://example.invalid';
const mockKey = 'DEMO-only';
const target = {
  id: 't1', enabled: true, alias: 'demo', sourceMode: 'magpie', auth: {type: 'magpie'},
  providerId: 'demo', magpieModelId: 'demo/model-a', model: 'model-a', claimedDisplayName: 'Model A',
  api: 'chat_completions', sampleStrategy: 'standard_3'
};
const scored = {
  decision: 'scored', probability: 0.98, prediction: 'model-a', family_prediction: 'a',
  results: [{model: 'model-a', family: 'a'}, {model: 'model-b', family: 'b'}]
};
const result = {
  sourceMode: 'magpie', claimedModel: 'model-a', analysis: scored, verdict: {code: 'match'},
  samples: [{state: 'complete', parsedText: '1 2 3'}]
};
function fixture(overrides = {}) {
  const log = {rows: [], runs: [], anomalies: []};
  const store = {
    listTargets: () => [target],
    getState: () => ({schedulerEnabled: true, toastEnabled: false}),
    appendResult(r) { log.rows.push(stripSecrets(r)); return r; },
    recordTargetRun(...args) { log.runs.push(args); }
  };
  const jobs = createJobManager({store, notifyImpl: () => ({sent: false}), webhookImpl: offline});
  jobs.recordAnomalyIfNeeded = r => log.anomalies.push(r.verdict.code);
  const scheduler = createScheduler({store, jobs, runDetectionImpl: async () => result, ...overrides});
  return {store, jobs, scheduler, log};
}
test('01 批量模式的协议探测不携带隐藏的旧单密钥', () => {
  const fields = {
    'e-apikey': {value: 'FAKE-old-A'}, 'e-model': {value: 'demo'},
    'e-baseurl': {value: 'https://b.invalid'}, 'e-apikeys-batch': {value: 'FAKE-b1\nFAKE-b2'},
    'e-use-labels': {checked:false}, 'e-probe-key': {value:""}
  };
  const probe=()=>externalCredentials('batch',id=>fields[id],true);
  assert.throws(probe, /chooseProbeKey/);
  fields['e-probe-key'].value='1';
  assert.deepEqual(probe(),{apiKey:'FAKE-b2'});
});

test('02 带等号的裸密钥正文不得写入历史标签', async () => {
  const keys = parseBatch('dGVzdA==\nYWJjZA=\nother-demo-key');
  const {store, log} = fixture();
  const jobs = createJobManager({store, runDetectionImpl: async () => {throw Error('mock failure');}});
  jobs.startManualBatchJob({sourceMode: 'external', model: 'demo', baseUrl, keys, _batchJitterMs: 0});
  for (let i = 0; i < 100 && jobs.snapshot().manualJob?.status === 'running'; i++) await delay(5);
  assert.ok(log.rows.length, '未生成模拟记录');
  assert.ok(!JSON.stringify(log.rows).includes('dGVzdA'), '密钥正文进入了失败记录');
  assert.deepEqual(Array.from(keys, k => k.apiKey), ['dGVzdA==', 'YWJjZA=', 'other-demo-key']);
});

test('03 目标改为外部模型 B 后，预测为不同家族 A 应提示不匹配', async () => {
  let saved;
  const store = {getTarget: () => target, upsertTarget: t => (saved = t)};
  const server = createLoopbackServer({store, token: 'fixture-only'});
  const res = await server.handle(new Request('http://127.0.0.1:43881/api/targets/t1', {
    method: 'PUT', headers: {host: '127.0.0.1:43881', 'x-fp-token': 'fixture-only'},
    body: JSON.stringify({sourceMode: 'external', baseUrl, model: 'model-b', auth: {type: 'env', envVar: 'FP_FAKE_REVIEW_56C4'}})
  }));
  assert.equal(res.status, 200);
  assert.equal(evaluateVerdict(saved.model, scored, [], {claimedDisplayName: saved.claimedDisplayName}).code, 'mismatch');
});

test('04 三个样本返回 A/B/B 时应提示上游报告的模型名有差异', () => {
  const samples = ['model-a', 'model-b', 'model-b'].map(response_model => ({response_model}));
  const v = evaluateVerdict('model-a', scored, samples);
  assert.ok(v.responseModelMismatch || v.mixedResponseModels, '部分样本不一致，但没有提示');
});

test('05 自适应复核中取消后不应告警或推进下次执行时间', async () => {
  const f = fixture({
    runDetectionImpl: async () => ({...result, analysis: {decision: 'not_model', results: []}, verdict: {code: 'not_model'}}),
    runSingleSampleImpl: async () => {f.jobs.cancelAutoJob(); throw Error('cancelled');}
  });
  await f.scheduler.runBatch([{...target, sampleStrategy: 'adaptive_1_to_3'}]);
  const batch = f.jobs.snapshot().autoJob;
  assert.deepEqual([batch.status, batch.items[0].status, f.log.anomalies.length, f.log.runs.length],
                   ['cancelled', 'cancelled', 0, 0]);
});

test('06 503 响应体停顿后取消应中断上游，释放任务', async () => {
  let upstream, close, done = false;
  const user = new AbortController();
  globalThis.fetch = async (_, init) => {
    upstream = init.signal;
    return new Response(new ReadableStream({start(c) {
      close = () => {try {c.close();} catch {}};
      upstream.addEventListener('abort', () => c.error(Error('cancelled')), {once: true});
    }}), {status: 503});
  };
  const task = withCleanStreamDrain({userSignal: user.signal, drainGraceMs: 0}, async () =>
    sdk.requestSample({baseUrl, apiKey: mockKey, model: 'demo', api: 'chat_completions', timeout: 1, stream: true},
      sdk.generateChallenges(1)[0])).finally(() => {done = true;});
  try {
    await delay(25);
    user.abort();
    await delay(1100);
    assert.ok(upstream?.aborted && done, '取消和 SDK 超时后仍等待 503 的响应体');
  } finally {
    close?.();
    await task.catch(() => {});
    globalThis.fetch = offline;
  }
});

test('07 历史写入失败后必须释放自动任务', async () => {
  const {store, scheduler, jobs} = fixture();
  store.appendResult = () => {throw Error('mock ENOSPC');};
  await scheduler.runBatch([target]).catch(() => {});
  assert.equal(jobs.isAutoRunning(), false);
});

test('08 无缓存且关闭在线检查时，不应请求在线参考库', async () => {
  const urls = [];
  resetDetectorCache();
  globalThis.fetch = async u => {urls.push(String(u)); throw Error('mock offline');};
  try {
    await getDetector({checkOnline: false}).catch(() => {});
    assert.deepEqual(urls, []);
  } finally {globalThis.fetch = offline; resetDetectorCache();}
});

test('09 协议探测应拒绝空响应、HTML 和 SSE 错误', async () => {
  const cases = [
    () => new Response(null, {status: 204}),
    () => new Response('<html>login</html>', {headers: {'content-type': 'text/html'}}),
    () => new Response('event: error\ndata: {"error":"failed"}\n\n', {headers: {'content-type': 'text/event-stream'}})
  ];
  const hits = [];
  for (const makeResponse of cases) {
    const ret = await probeProtocol({baseUrl, apiKey: mockKey, model: 'demo'}, {fetchImpl: async () => makeResponse()});
    hits.push(ret.detectedApi);
  }
  assert.deepEqual(hits, [null, null, null]);
});

test('10 Webhook 唯一通道返回失败时不应记为发送成功', async () => {
  const sent = {};
  const options = {
    toastEnabled: false, notifyImpl: () => ({sent: false}), webhookEnabled: true,
    webhookUrl: 'https://hook.invalid', webhookImpl: async () => ({sent: false, status: 503}),
    dedupEnabled: true, alertDedup: sent, onAlertSent: (k, v) => {sent[k] = v;}
  };
  const rec = {targetId: 'demo', verdict: {code: 'mismatch', topModel: 'model-b'}};
  const first = await notifyIfAnomaly(rec, options);
  const second = await notifyIfAnomaly(rec, options);
  assert.deepEqual([first.webhookSent, second.suppressed], [false, false]);
});

test('11 获取账号目录超时不应改用默认路由', async () => {
  const {store, scheduler} = fixture({fetchCatalogImpl: async () => {throw Error('timeout');}});
  store.listTargets = () => [{...target, accountMode: 'all_enabled'}];
  const items = await scheduler.dueRunItems();
  assert.ok(!items.some(i => !i.accountPin), '生成了未指定账号的待执行任务');
});
