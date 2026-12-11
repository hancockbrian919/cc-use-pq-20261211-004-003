import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ledger } from '../station/ledger.js';
import { operator, refuses } from './workflow.js';

const T0 = new Date('2026-12-11T04:00:00.000Z');

function clockLedger(context, start = T0) {
  const clock = { now: new Date(start) };
  const ledger = new Ledger(':memory:', () => clock.now);
  context.after(() => ledger.close());
  const ops = operator(ledger, 'RC');
  return {
    ledger, ops, clock,
    advance(ms) { clock.now = new Date(clock.now.getTime() + ms); },
    controlled(id, grams, seal = 'SEAL-' + id) {
      const data = {
        seal,
        items: [{ id: 'LIST-C1', label: '受限封签样本', units: 1, grams, regime: 'standard', handling: 'controlled' }]
      };
      ops.box(id, data);
      ops.scan(id, grams);
      ops.decide(id, 'LIST-C1');
      ops.inspect(id, 'manual');
    },
    flight(id = 'ZX-610') {
      return ledger.flights().find(row => row.id === id);
    }
  };
}

test('timely seal recheck pass restores the exact reservation and records evidence in the receipt', context => {
  const { ledger, ops, controlled, flight } = clockLedger(context);
  controlled('BOX-A', 3000, 'SEAL-A');
  ops.reserve('BOX-A', 'ZX-610');
  const started = ops.startRecheck('BOX-A', { holdMinutes: 30, reason: '监控照片反光，现场复核封签侧面' });
  assert.equal(started.parcel.waiting, 'recheck');
  assert.equal(started.parcel.recheckDeadline, '2026-12-11T04:30:00.000Z');
  assert.equal(flight().controlledGrams, 3000);
  assert.equal(flight().grams, 3000);
  assert.equal(flight().reserved, 1);
  assert.equal(flight().rechecking, 1);

  controlled('BOX-B', 2100, 'SEAL-B');
  refuses(() => ops.reserve('BOX-B', 'ZX-610'), 'OVER_CONTROLLED_CAPACITY',
    { available: 2000, required: 2100 });
  refuses(() => ops.handOver('BOX-A', 'RCPT-A'), 'RECHECK_IN_PROGRESS',
    { deadline: '2026-12-11T04:30:00.000Z' });
  refuses(() => ops.submit('BOX-A', 'release', { reason: '试图绕过复核' }), 'RECHECK_IN_PROGRESS');
  refuses(() => ops.startRecheck('BOX-A', { holdMinutes: 10, reason: '重复发起' }),
    'RECHECK_ALREADY_ACTIVE', { deadline: '2026-12-11T04:30:00.000Z' });

  const done = ops.resolveRecheck('BOX-A', {
    outcome: 'pass', sealVerdict: 'intact',
    basis: '现场不开箱复核：SEAL-A 封签侧面完好，编号与登记一致'
  });
  assert.equal(done.parcel.waiting, 'allocated');
  const parcel = ledger.detail('BOX-A');
  assert.equal(parcel.stage, 'allocated');
  assert.deepEqual(parcel.allocation, {
    flight: 'ZX-610', grams: 3000, handling: 'controlled', revision: 1, seal: 'SEAL-A'
  });
  assert.equal(parcel.inspection.outcome, 'pass');
  assert.equal(parcel.inspection.method, 'manual');
  assert.equal(parcel.decisions['LIST-C1'].outcome, 'pass');
  assert.equal(parcel.rechecks.length, 1);
  assert.deepEqual({
    state: parcel.rechecks[0].state, outcome: parcel.rechecks[0].outcome,
    sealVerdict: parcel.rechecks[0].sealVerdict, late: parcel.rechecks[0].late
  }, { state: 'passed', outcome: 'pass', sealVerdict: 'intact', late: false });

  ops.handOver('BOX-A', 'RCPT-A');
  const receipt = ledger.receipt('RCPT-A');
  assert.equal(receipt.sealRechecks.length, 1);
  assert.equal(receipt.sealRechecks[0].outcome, 'pass');
  assert.equal(receipt.sealRechecks[0].sealVerdict, 'intact');
  assert.match(receipt.sealRechecks[0].basis, /SEAL-A/);
  assert.equal(receipt.inspection.outcome, 'pass');
  const after = flight();
  assert.equal(after.grams, 3000);
  assert.equal(after.controlledGrams, 3000);
  assert.equal(after.handedOver, 1);
  assert.equal(after.reserved, 0);
  assert.equal(after.rechecking, 0);
  assert.deepEqual(ledger.history('BOX-A').events.map(event => event.action),
    ['dispatch', 'recheckResolve', 'recheck', 'allocate', 'inspect', 'decide', 'scan', 'register']);
});

test('failed seal recheck withdraws clearance and reservation immediately and returns the box to seal replacement', context => {
  const { ledger, ops, controlled, flight } = clockLedger(context);
  controlled('BOX-A', 3000, 'SEAL-A');
  ops.reserve('BOX-A', 'ZX-610');
  ops.startRecheck('BOX-A', { holdMinutes: 30 });
  controlled('BOX-B', 2100, 'SEAL-B');
  refuses(() => ops.reserve('BOX-B', 'ZX-610'), 'OVER_CONTROLLED_CAPACITY');

  ops.resolveRecheck('BOX-A', {
    outcome: 'fail', sealVerdict: 'damaged', basis: '封签带断裂，侧面编号无法辨认'
  });
  const broken = ledger.detail('BOX-A');
  assert.equal(broken.stage, 'open');
  assert.equal(broken.allocation, null);
  assert.equal(broken.inspection, null);
  assert.equal(broken.scan, null);
  assert.deepEqual(broken.decisions, {});
  assert.equal(broken.readiness.waiting, 'seal');
  assert.equal(broken.sealBreach.verdict, 'damaged');
  assert.equal(flight().grams, 0);
  assert.equal(flight().controlledGrams, 0);
  assert.equal(flight().reserved, 0);

  ops.reserve('BOX-B', 'ZX-610');
  assert.equal(flight().controlledGrams, 2100);
  assert.equal(flight().reserved, 1);
  refuses(() => ops.reserve('BOX-A', 'ZX-615'), 'NOT_CLEARED', { waiting: 'seal', pendingLines: 1 });

  // 换封更正 -> 重扫 -> 重新查验安检 -> 改订 ZX-615 -> 交接，旧复核结论随履历与新回执保留。
  ops.submit('BOX-A', 'revise', {
    seal: 'SEAL-A2',
    items: [{ id: 'LIST-C1', label: '受限封签样本', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }],
    reason: '封签破损，换新封签后重扫'
  });
  assert.equal(ledger.detail('BOX-A').sealBreach, null);
  ops.scan('BOX-A', 3000);
  ops.decide('BOX-A', 'LIST-C1');
  ops.inspect('BOX-A', 'manual');
  ops.reserve('BOX-A', 'ZX-615');
  ops.handOver('BOX-A', 'RCPT-A2', 'ZX-615');
  const receipt = ledger.receipt('RCPT-A2');
  assert.equal(receipt.flight, 'ZX-615');
  assert.equal(receipt.sealRechecks.length, 1);
  assert.equal(receipt.sealRechecks[0].outcome, 'fail');
  assert.equal(receipt.sealRechecks[0].sealVerdict, 'damaged');
  assert.equal(ledger.flights().find(row => row.id === 'ZX-615').controlledGrams, 3000);
});

test('expired hold releases quota lazily; late intact pass keeps qualification but never revives the old reservation', context => {
  const { ledger, ops, controlled, flight, advance } = clockLedger(context);
  controlled('BOX-A', 3000, 'SEAL-A');
  ops.reserve('BOX-A', 'ZX-610');
  ops.startRecheck('BOX-A', { holdMinutes: 1 });
  assert.equal(flight().controlledGrams, 3000);

  advance(2 * 60000);
  const expiredFlight = flight();
  assert.equal(expiredFlight.controlledGrams, 0);
  assert.equal(expiredFlight.grams, 0);
  assert.equal(expiredFlight.reserved, 0);
  assert.equal(expiredFlight.lapsed, 1);
  assert.equal(expiredFlight.rechecking, 0);

  const queued = ledger.page({ waiting: 'recheck', limit: 10 });
  assert.deepEqual(queued.records.map(row => row.id), ['BOX-A']);
  assert.equal(queued.records[0].waiting, 'recheck-expired');
  assert.equal(queued.records[0].recheckDeadline, '2026-12-11T04:01:00.000Z');

  controlled('BOX-B', 2100, 'SEAL-B');
  ops.reserve('BOX-B', 'ZX-610');
  assert.equal(flight().controlledGrams, 2100);

  refuses(() => ops.handOver('BOX-A', 'RCPT-EXPIRED'), 'RECHECK_EXPIRED',
    { deadline: '2026-12-11T04:01:00.000Z' });
  refuses(() => ops.startRecheck('BOX-A', { holdMinutes: 30 }), 'RECHECK_DEADLINE_EXPIRED',
    { deadline: '2026-12-11T04:01:00.000Z' });

  // 迟到但封签完好：合格资格保留，原预留不激活；ZX-610 已被 B 占用且余量不足。
  ops.resolveRecheck('BOX-A', {
    outcome: 'pass', sealVerdict: 'intact', basis: '补做复核时封签仍完好'
  });
  const late = ledger.detail('BOX-A');
  assert.equal(late.stage, 'open');
  assert.equal(late.allocation, null);
  assert.equal(late.readiness.ready, true);
  assert.equal(late.readiness.waiting, 'ramp');
  assert.equal(late.inspection.outcome, 'pass');
  assert.equal(late.rechecks[0].late, true);
  refuses(() => ops.reserve('BOX-A', 'ZX-610'), 'OVER_CONTROLLED_CAPACITY',
    { available: 2900, required: 3000 });

  ops.reserve('BOX-A', 'ZX-615');
  ops.handOver('BOX-A', 'RCPT-LATE', 'ZX-615');
  const receipt = ledger.receipt('RCPT-LATE');
  assert.equal(receipt.sealRechecks[0].late, true);
  assert.equal(receipt.sealRechecks[0].outcome, 'pass');
  ops.handOver('BOX-B', 'RCPT-B');
  assert.equal(flight().handedOver, 1);
  assert.equal(flight().controlledGrams, 2100);
  assert.equal(ledger.flights().find(row => row.id === 'ZX-615').handedOver, 1);
});

test('late failed conclusion after deadline still withdraws clearance and frees capacity', context => {
  const { ledger, ops, controlled, flight, advance } = clockLedger(context);
  controlled('BOX-A', 2500, 'SEAL-A');
  ops.reserve('BOX-A', 'ZX-610');
  ops.startRecheck('BOX-A', { holdMinutes: 1 });
  advance(60 * 1000);
  assert.equal(flight().controlledGrams, 0);
  ops.resolveRecheck('BOX-A', { outcome: 'fail', sealVerdict: 'mismatch', basis: '封签编号与登记不符' });
  const parcel = ledger.detail('BOX-A');
  assert.equal(parcel.stage, 'open');
  assert.equal(parcel.allocation, null);
  assert.equal(parcel.inspection, null);
  assert.equal(parcel.readiness.waiting, 'seal');
  assert.equal(parcel.rechecks[0].late, true);
  assert.equal(parcel.rechecks[0].sealVerdict, 'mismatch');
  assert.equal(flight().lapsed, 0);
  assert.equal(flight().grams, 0);
});

test('recheck input validation and request replay keep the ledger atomic', context => {
  const { ledger, ops, controlled } = clockLedger(context);
  controlled('BOX-A', 2100);
  ops.reserve('BOX-A');
  refuses(() => ops.startRecheck('BOX-A', { deadline: '2026-12-11T03:59:00.000Z', reason: '早于现在' }),
    'DEADLINE_PAST');
  refuses(() => ops.startRecheck('BOX-A', { deadline: 'not-a-time', reason: '坏时间' }),
    'INVALID_DEADLINE');
  refuses(() => ops.startRecheck('BOX-A', { holdMinutes: 0, reason: '零分钟' }), 'INVALID_NUMBER');
  refuses(() => ops.startRecheck('BOX-A', { holdMinutes: 30, reason: '含\u0000控制字符' }), 'INVALID_TEXT');
  refuses(() => ops.startRecheck('BOX-A', { reason: '缺少截止时点' }), 'INVALID_DEADLINE');
  assert.equal(ledger.epoch(), 5); // register + scan + decide + inspect + allocate
  const cmd = ops.command('BOX-A', 'recheck', { holdMinutes: 30, reason: '同一请求重放' });
  const first = ledger.execute(cmd);
  assert.equal(first.replayed, false);
  const replay = ledger.execute(cmd);
  assert.deepEqual(replay, { ...first, replayed: true });
  assert.equal(ledger.detail('BOX-A').rechecks.length, 1);
  refuses(() => ops.resolveRecheck('BOX-A', { outcome: 'pass', sealVerdict: 'damaged', basis: '矛盾结论' }),
    'SEAL_VERDICT_CONFLICT');
  const fresh = clockLedger(context);
  fresh.controlled('BOX-C', 1000);
  fresh.ops.reserve('BOX-C');
  refuses(() => fresh.ops.resolveRecheck('BOX-C', { outcome: 'pass', sealVerdict: 'intact', basis: '无复核' }),
    'RECHECK_NOT_ACTIVE');
});

test('alternative action names normalize to the same security transition and enforce the role', context => {
  const { ledger, ops, controlled } = clockLedger(context);
  controlled('BOX-A', 2100);
  ops.reserve('BOX-A');
  const start = ops.command('BOX-A', 'startRecheck', { holdMinutes: 10, reason: '别名发起' },
    { role: 'security' });
  const result = ledger.execute(start);
  assert.equal(result.parcel.waiting, 'recheck');
  const event = ledger.history('BOX-A').events[0];
  assert.equal(event.action, 'recheck');
  const wrongRole = ops.command('BOX-A', 'recheckResult',
    { outcome: 'pass', sealVerdict: 'intact', basis: '岗位错误' }, { role: 'ramp' });
  assert.throws(() => ledger.execute(wrongRole), error => error.code === 'WRONG_ROLE');
  const finish = ops.command('BOX-A', 'recheckResult',
    { outcome: 'pass', sealVerdict: 'intact', basis: '别名结论' }, { role: 'security' });
  ledger.execute(finish);
  assert.equal(ledger.detail('BOX-A').rechecks[0].state, 'passed');
});

function contentionScript(ops) {
  // A 占用 ZX-610 最后一份可用受限额度（3000/5000，仅剩 2000），发起保位复核；
  // B 为 2100 的受限箱，复核期间争抢被拒；A 复核不通过后额度立即释放，B 预订并交接；
  // A 换封重扫后改订 ZX-615 并交接。
  ops.box('BOX-A', {
    seal: 'SEAL-A',
    items: [{ id: 'LIST-C1', label: '受限甲', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }]
  });
  ops.scan('BOX-A', 3000);
  ops.decide('BOX-A', 'LIST-C1');
  ops.inspect('BOX-A', 'manual');
  ops.reserve('BOX-A', 'ZX-610');
  ops.startRecheck('BOX-A', { holdMinutes: 30, reason: '封签侧面反光' });
  ops.box('BOX-B', {
    seal: 'SEAL-B',
    items: [{ id: 'LIST-C1', label: '受限乙', units: 1, grams: 2100, regime: 'standard', handling: 'controlled' }]
  });
  ops.scan('BOX-B', 2100);
  ops.decide('BOX-B', 'LIST-C1');
  ops.inspect('BOX-B', 'manual');
  return ops;
}

function runContention(ledger, ops) {
  contentionScript(ops);
  refuses(() => ops.reserve('BOX-B', 'ZX-610'), 'OVER_CONTROLLED_CAPACITY',
    { available: 2000, required: 2100 });
  ops.resolveRecheck('BOX-A', { outcome: 'fail', sealVerdict: 'mismatch', basis: '封签与登记不符' });
  ops.reserve('BOX-B', 'ZX-610');
  ops.handOver('BOX-B', 'RCPT-B');
  ops.submit('BOX-A', 'revise', {
    seal: 'SEAL-A2',
    items: [{ id: 'LIST-C1', label: '受限甲', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }],
    reason: '换封重扫'
  });
  ops.scan('BOX-A', 3000);
  ops.decide('BOX-A', 'LIST-C1');
  ops.inspect('BOX-A', 'manual');
  ops.reserve('BOX-A', 'ZX-615');
  ops.handOver('BOX-A', 'RCPT-A2', 'ZX-615');
}

test('identical contention scripts produce identical receipts and quota results on two ledgers', context => {
  const make = () => {
    const ledger = new Ledger(':memory:', () => new Date(T0));
    context.after(() => ledger.close());
    runContention(ledger, operator(ledger, 'PAR'));
    return ledger;
  };
  const left = make();
  const right = make();
  assert.deepEqual(left.receipt('RCPT-B'), right.receipt('RCPT-B'));
  assert.deepEqual(left.receipt('RCPT-A2'), right.receipt('RCPT-A2'));
  assert.deepEqual(left.flights(), right.flights());
  assert.deepEqual(left.detail('BOX-A'), right.detail('BOX-A'));
  assert.deepEqual(left.detail('BOX-B'), right.detail('BOX-B'));
  const zx610 = left.flights().find(row => row.id === 'ZX-610');
  assert.equal(zx610.controlledGrams, 2100);
  assert.equal(zx610.handedOver, 1);
  assert.equal(zx610.reserved, 0);
  const zx615 = left.flights().find(row => row.id === 'ZX-615');
  assert.equal(zx615.controlledGrams, 3000);
  assert.equal(zx615.handedOver, 1);
});
