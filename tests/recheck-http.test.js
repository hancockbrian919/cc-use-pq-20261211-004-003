import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateway } from '../station/gateway.js';
import { fixture } from './workflow.js';

async function service(context) {
  const assets = await mkdtemp(join(tmpdir(), 'recheck-gateway-'));
  const data = fixture();
  const server = gateway(data.ledger, assets);
  context.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    data.ledger.close();
    await rm(assets, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const send = (path, options) => fetch(origin + path, options);
  const post = value => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  });
  return { ...data, send, post };
}

test('HTTP recheck hold blocks stale and current handoff and records evidence in the receipt', async context => {
  const serviceData = await service(context);
  const { ledger, send, post, command } = serviceData;
  const ops = serviceData;
  // 受限箱 3000g 预留 ZX-610（受限额度 5000）。
  const data = {
    seal: 'SEAL-A',
    items: [{ id: 'LIST-C1', label: '受限样本', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }]
  };
  ops.box('BOX-A', data);
  ops.scan('BOX-A', 3000);
  ops.decide('BOX-A', 'LIST-C1');
  ops.inspect('BOX-A', 'manual');
  ops.reserve('BOX-A', 'ZX-610');
  const reservedVersion = ledger.detail('BOX-A').version;

  const start = command('BOX-A', 'recheck', { holdMinutes: 30, reason: '反光' },
    { role: 'security', request: 'HTTP-RC-START' });
  const startResponse = await send('/api/commands', post(start));
  assert.equal(startResponse.status, 201);
  const started = await startResponse.json();
  assert.equal(started.parcel.waiting, 'recheck');
  assert.equal(started.parcel.recheckDeadline, '2026-12-11T00:45:30.000Z');

  // 旧装载页持预留后旧版本提交交接：版本冲突并带当前版本，前端据此提示刷新。
  const staleDispatch = command('BOX-A', 'dispatch', {
    seal: 'SEAL-A', flight: 'ZX-610', receipt: 'RCPT-OLD'
  }, { role: 'ramp', version: reservedVersion, request: 'HTTP-RC-OLD-DISPATCH' });
  const staleResponse = await send('/api/commands', post(staleDispatch));
  assert.equal(staleResponse.status, 409);
  const staleBody = await staleResponse.json();
  assert.equal(staleBody.code, 'STALE_VERSION');
  assert.deepEqual(staleBody.facts, { currentVersion: reservedVersion + 1 });

  // 即便终端已刷新到当前版本，复核保位期内交接仍被专用错误拒绝。
  const currentDispatch = command('BOX-A', 'dispatch', {
    seal: 'SEAL-A', flight: 'ZX-610', receipt: 'RCPT-CUR'
  }, { role: 'ramp', request: 'HTTP-RC-CUR-DISPATCH' });
  const blockedResponse = await send('/api/commands', post(currentDispatch));
  assert.equal(blockedResponse.status, 409);
  const blockedBody = await blockedResponse.json();
  assert.equal(blockedBody.code, 'RECHECK_IN_PROGRESS');
  assert.equal(blockedBody.facts.deadline, '2026-12-11T00:45:30.000Z');

  // 竞争受限箱在保位期无法占用仅剩额度。
  const other = {
    seal: 'SEAL-B',
    items: [{ id: 'LIST-C1', label: '受限乙', units: 1, grams: 2100, regime: 'standard', handling: 'controlled' }]
  };
  ops.box('BOX-B', other);
  ops.scan('BOX-B', 2100);
  ops.decide('BOX-B', 'LIST-C1');
  ops.inspect('BOX-B', 'manual');
  const compete = command('BOX-B', 'allocate', { flight: 'ZX-610' },
    { role: 'ramp', request: 'HTTP-RC-COMPETE' });
  const competeResponse = await send('/api/commands', post(compete));
  assert.equal(competeResponse.status, 409);
  assert.equal((await competeResponse.json()).code, 'OVER_CONTROLLED_CAPACITY');

  // 安检及时复核通过。
  const finish = command('BOX-A', 'recheckResolve', {
    outcome: 'pass', sealVerdict: 'intact', basis: '封签完好，编号一致'
  }, { role: 'security', request: 'HTTP-RC-FINISH' });
  const finishResponse = await send('/api/commands', post(finish));
  assert.equal(finishResponse.status, 201);
  const finished = await finishResponse.json();
  assert.equal(finished.parcel.waiting, 'allocated');

  // 交接并回查冻结回执中的复核记录。
  const handoff = command('BOX-A', 'dispatch', {
    seal: 'SEAL-A', flight: 'ZX-610', receipt: 'RCPT-RC-HTTP'
  }, { role: 'ramp', request: 'HTTP-RC-HANDOFF' });
  assert.equal((await send('/api/commands', post(handoff))).status, 201);
  const receiptResponse = await send('/api/receipts/RCPT-RC-HTTP');
  assert.equal(receiptResponse.status, 200);
  const receipt = await receiptResponse.json();
  assert.equal(receipt.sealRechecks.length, 1);
  assert.equal(receipt.sealRechecks[0].outcome, 'pass');
  assert.match(receipt.sealRechecks[0].basis, /封签完好/);

  const flights = await (await send('/api/flights')).json();
  const zx610 = flights.find(flight => flight.id === 'ZX-610');
  assert.equal(zx610.controlledGrams, 3000);
  assert.equal(zx610.handedOver, 1);
  assert.equal(zx610.rechecking, 0);
});
