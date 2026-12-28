import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin, { createHandlers } from '../dist/index.js';
import { parseConfig } from '../dist/config.js';
import { alertStore, createBalanceAlert, nextLevel, readBalance, sendDirect, startLoop } from '../dist/balance-alert.js';

const boss = { channel: 'telegram', to: '1001' }, ops = { channel: 'feishu', to: 'user:ou_1', accountId: 'main' };
const snap = (available, extra = {}) => ({ provider: 'p', keyFingerprint: 'x', queriedAt: '2026-10-09T01:30:00.000Z', cached: false, stale: false,
  display: { unit: 'CNY', quotaPerUnit: 500000, rate: 7 }, account: { available, used: 100, approximate: true },
  token: { name: '', usedQuota: 0, unlimited: true, expiresAt: 0 }, issues: [], ...extra });

function setup({ agents = { main: 'sk-a' }, recipients = [boss], alert = {}, store } = {}) {
  const f = { balance: {}, sent: [], outcome: () => 'sent', warnings: [], queries: 0, time: 1_000_000, saved: undefined };
  const config = { platforms: { 'https://a.example/v1': { billingScope: 'account' } }, balanceAlert: { enabled: true, recipients, ...alert } };
  f.raw = config;
  let state = {};
  f.alert = createBalanceAlert({
    config: () => ({}), settings: () => parseConfig(config), agents: () => Object.keys(agents),
    credential: async (_c, id) => { if (agents[id] instanceof Error) throw agents[id];
      return { provider: 'p', baseUrl: 'https://a.example/v1', apiKey: agents[id], accountBilling: true }; },
    query: async c => { f.queries++; const v = f.balance[c.apiKey] ?? f.balance.all; if (v instanceof Error) throw v;
      return typeof v === 'number' ? snap(v) : v; },
    send: async (_c, r, text) => { f.sent.push({ to: r.to, text }); return f.outcome(r); },
    load: store?.load ?? (async () => state), save: store?.save ?? (async s => { state = structuredClone(s); }),
    warn: m => f.warnings.push(m), now: () => f.time,
  });
  f.check = async value => { if (value !== undefined) f.balance.all = value; f.sent.length = 0;
    await f.alert.check(new AbortController().signal); return f.sent.map(s => s.text); };
  return f;
}

test('below 5 alerts once, running out alerts once more, a top-up arms both again', async () => {
  const f = setup();
  assert.deepEqual(await f.check(5), []);
  const [low] = await f.check(4.2);
  assert.match(low, /余额不足.*低于 ¥5\.00/); assert.match(low, /当前剩余：¥4\.20/); assert.match(low, /main/); assert.match(low, /2026-10-09 09:30:00/);
  assert.deepEqual(await f.check(3), []);
  assert.match((await f.check(0))[0], /余额已用完/);
  assert.deepEqual(await f.check(-0.3), []);
  assert.deepEqual(await f.check(100), []);
  assert.match((await f.check(4))[0], /余额不足/);
  assert.match((await f.check(0))[0], /已用完/);
});
test('small movements around a limit do not repeat alerts', async () => {
  const f = setup();
  assert.equal((await f.check(4.9)).length, 1);
  assert.deepEqual(await f.check(5.1), []);
  assert.deepEqual(await f.check(4.9), []);
  assert.equal((await f.check(0)).length, 1);
  assert.deepEqual(await f.check(0.2), []);
  assert.deepEqual(await f.check(0), []);
  // Topped up a little: no "low" (they know), but running out again is news.
  assert.deepEqual(await f.check(3), []);
  assert.match((await f.check(0))[0], /已用完/);
  assert.equal(nextLevel(5.1, 5), undefined);
});
test('threshold is configurable', async () => {
  const f = setup({ alert: { threshold: 20 } });
  assert.match((await f.check(19))[0], /低于 ¥20\.00/);
});
test('failed, stale or unprovable queries never alert and never reset', async () => {
  const f = setup();
  await f.check(4);
  for (const bad of [new Error('HTTP sk-secret'), snap(0, { stale: true }), snap(0, { display: undefined }), snap(0, { account: undefined })]) {
    assert.deepEqual(await f.check(bad), []);
  }
  assert.deepEqual(await f.check(4), []);
  assert.doesNotMatch(f.warnings.join(), /sk-/);
  const count = f.warnings.length; await f.check(new Error('x')); await f.check(new Error('x'));
  assert.equal(f.warnings.length, count + 1);
});
test('a limited Key below the account balance is what counts', () => {
  const token = { name: '', usedQuota: 0, unlimited: false, availableQuota: 500000, expiresAt: 0 };
  assert.deepEqual(readBalance(snap(50, { token })), { available: 7, unit: 'CNY', scope: 'key' });
  assert.equal(readBalance(snap(3, { token })).scope, 'account');
  assert.equal(readBalance(snap(0, { account: undefined, token })).available, 7);
});
test('agents sharing a Key or an account cause one message naming them all', async () => {
  const f = setup({ agents: { a: 'sk-1', b: 'sk-1', c: 'sk-2', d: new Error('no key') } });
  const texts = await f.check(2);
  assert.equal(texts.length, 1); assert.match(texts[0], /a、b、c/); assert.equal(f.queries, 2);
  assert.match(f.warnings[0], /未覆盖助手 d/);
  assert.deepEqual(await f.check(1.5), []);
});
test('one Key of an account crossing later does not repeat the alert', async () => {
  const f = setup({ agents: { a: 'sk-1', b: 'sk-2' } });
  f.balance = { 'sk-1': 4.99, 'sk-2': 5.01 }; assert.equal((await f.check()).length, 1);
  f.balance = {}; assert.deepEqual(await f.check(4.9), []);
});
test('separate accounts alert separately', async () => {
  const f = setup({ agents: { a: 'sk-1', b: 'sk-2' } });
  f.balance = { 'sk-1': 1, 'sk-2': 2 };
  assert.equal((await f.check()).length, 2);
});
test('only the person who was not reached is tried again', async () => {
  const f = setup({ recipients: [boss, ops] });
  f.outcome = r => r === undefined || r.to === boss.to ? 'sent' : 'retry';
  await f.check(4); assert.equal(f.sent.length, 2);
  f.outcome = () => 'sent';
  await f.check(4); assert.deepEqual(f.sent.map(s => s.to), [ops.to]);
  await f.check(4); assert.equal(f.sent.length, 0);
});
test('a message the host may still deliver waits an hour before a repeat', async () => {
  const f = setup(); f.outcome = () => 'queued';
  assert.equal((await f.check(4)).length, 1);
  f.time += 50 * 60_000; assert.equal((await f.check(4)).length, 0);
  f.time += 11 * 60_000; assert.equal((await f.check(4)).length, 1);
});
test('state survives a restart, holds no key or address, and tolerates a broken file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'balance-alert-'));
  try {
    assert.equal((await setup({ store: alertStore(dir) }).check(4)).length, 1);
    assert.equal((await setup({ store: alertStore(dir) }).check(4)).length, 0);
    const file = join(dir, 'openclaw-newapi-balance', 'balance-alert.json'), text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /sk-|1001|telegram/);
    const { writeFile } = await import('node:fs/promises'); await writeFile(file, '{broken');
    assert.equal((await setup({ store: alertStore(dir) }).check(4)).length, 1);
  } finally { await rm(dir, { recursive: true }); }
});
test('configuration is off by default and refuses unsafe recipients', () => {
  assert.deepEqual(parseConfig({}).balanceAlert, { enabled: false, threshold: 5, checkMinutes: 10, recipients: [] });
  const bad = alert => assert.throws(() => parseConfig({ balanceAlert: alert }), { code: 'CONFIG' });
  bad({ enabled: true });
  for (const to of ['*', '', '-100123', 'telegram:-100123', 'group:1', 'chat:oc_1', 'oc_1', 'channel:C1', 'telegram:group:1', '1@g.us', '1@chatroom']) bad({ recipients: [{ channel: 'x', to }] });
  for (const threshold of [0, -1, NaN, '5']) bad({ threshold });
  for (const checkMinutes of [1, 5.5, 9999]) bad({ checkMinutes });
  assert.equal(parseConfig({ balanceAlert: { enabled: true, recipients: [boss, boss, ops] } }).balanceAlert.recipients.length, 2);
});
test('sending maps host results without a model call', async () => {
  const via = (result, queue) => sendDirect({}, ops, 'hi', undefined, async p => {
    assert.deepEqual([p.channel, p.to, p.accountId, p.payloads], ['feishu', 'user:ou_1', 'main', [{ text: 'hi' }]]);
    if (queue) p.onDeliveryIntent({}); if (result instanceof Error) throw result; return result; });
  assert.equal(await via({ status: 'sent' }, true), 'sent');
  assert.equal(await via({ status: 'suppressed', reason: 'adapter_returned_no_identity' }), 'sent');
  assert.equal(await via({ status: 'suppressed', reason: 'cancelled' }), 'retry');
  assert.equal(await via({ status: 'failed', error: 1 }, true), 'queued');
  assert.equal(await via(new Error('x')), 'retry');
});
test('the loop keeps going after a failure, never overlaps and stops', async () => {
  let runs = 0, active = 0, most = 0;
  const stop = startLoop(async () => { runs++; most = Math.max(most, ++active); await new Promise(r => setTimeout(r, 5)); active--; throw new Error('x'); }, () => 0.0001, () => {}, 1);
  await new Promise(r => setTimeout(r, 120)); await stop();
  const after = runs; await new Promise(r => setTimeout(r, 40));
  assert.ok(after > 1); assert.equal(runs, after); assert.equal(most, 1);
});
test('the service is registered only when enabled', () => {
  const services = [], api = c => ({ pluginConfig: c, registerCommand() {}, registerTool() {}, registerService: s => services.push(s.id) });
  plugin.register(api({})); assert.deepEqual(services, []);
  plugin.register(api({ balanceAlert: { enabled: true, recipients: [boss] } })); assert.deepEqual(services, ['balance-alert']);
});
test('test-alert needs the same permission as a balance query', async () => {
  const sent = [], pluginConfig = { allowedSenders: [{ channel: 'telegram', senderId: '1' }], balanceAlert: { enabled: true, recipients: [ops] } };
  const h = createHandlers({ pluginConfig, config: {} }, async () => { throw new Error('no network'); },
    { getSessionEntry: () => ({ chatType: 'direct' }) }, async (_c, r, text) => { sent.push([r.to, text]); return 'sent'; });
  const ask = senderId => h.command({ args: 'test-alert', config: {}, agentId: 'main', channel: 'telegram', senderId, sessionKey: 'agent:main:telegram:direct:1' });
  assert.match((await ask('2')).text, /仅所有者/); assert.equal(sent.length, 0);
  assert.match((await ask('1')).text, /已发送/); assert.match(sent[0][1], /测试/);
});
