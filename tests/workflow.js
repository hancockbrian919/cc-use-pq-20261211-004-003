import assert from 'node:assert/strict';
import { Ledger } from '../station/ledger.js';
import { demoData } from '../station/sample.js';

export const fixtureTime = '2026-12-11T00:15:30.000Z';

export function fixture(path = ':memory:') {
  const ledger = new Ledger(path, () => new Date(fixtureTime));
  return { ledger, ...operator(ledger) };
}

const roleFor = {
  register: 'warehouse',
  revise: 'warehouse',
  scan: 'warehouse',
  decide: 'customs',
  inspect: 'security',
  recheck: 'security',
  recheckResolve: 'security',
  allocate: 'ramp',
  release: 'ramp',
  dispatch: 'ramp'
};

export function operator(ledger, prefix = 'REQ') {
  let sequence = 0;
  const command = (parcel, action, data, overrides = {}) => ({
    parcel,
    action,
    data,
    role: roleFor[action],
    request: prefix + '-' + ++sequence,
    version: action === 'register' ? 0 : ledger.detail(parcel).version,
    ...overrides
  });
  const submit = (...args) => ledger.execute(command(...args));
  const box = (id, data = demoData()) => submit(id, 'register', data);
  const scan = (id, grams = 2100, changes = {}) => submit(id, 'scan', {
    seal: ledger.detail(id).seal,
    grams,
    counts: ledger.detail(id).items.map(row => ({ id: row.id, units: row.units })),
    ...changes
  });
  const decide = (id, line, outcome = 'pass') => submit(id, 'decide', {
    id: line,
    outcome,
    reason: '清单核对记录 ' + line
  });
  const inspect = (id, method = 'xray', outcome = 'pass') => submit(id, 'inspect', {
    method,
    outcome,
    reason: '安检试验'
  });
  const prepare = (id, data = demoData(), grams = 2100, method = 'xray') => {
    box(id, data);
    scan(id, grams);
    for (const item of data.items) decide(id, item.id);
    inspect(id, method);
  };
  const reserve = (id, flight = 'ZX-610') => submit(id, 'allocate', { flight });
  const startRecheck = (id, data = { holdMinutes: 30, reason: '封签照片反光，现场无损复核' }) =>
    submit(id, 'recheck', data);
  const resolveRecheck = (id, data = { outcome: 'pass', sealVerdict: 'intact', basis: '原封签完好，编号与登记一致' }) =>
    submit(id, 'recheckResolve', data);
  const handOver = (id, receipt, flight = 'ZX-610') => submit(id, 'dispatch', {
    seal: ledger.detail(id).seal,
    receipt,
    flight
  });
  return {
    command, submit, box, scan, decide, inspect, prepare, reserve,
    startRecheck, resolveRecheck, handOver
  };
}

export function refuses(action, errorCode, fields = {}) {
  assert.throws(action, error => {
    assert.equal(error.code, errorCode);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(error.facts[key], value);
    return true;
  });
}
