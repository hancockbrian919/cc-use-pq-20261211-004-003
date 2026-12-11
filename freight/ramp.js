import { code, integer, text, object, conflict, requireFact, requireOpen } from './terms.js';
import { declarationSummary } from './declarations.js';
import { requireCleared } from './checkpoint.js';
import { activeReview, receiptRechecks } from './recheck.js';

export const flightCatalog = Object.freeze([
  Object.freeze({ id: 'ZX-610', gate: '东侧 1', allowance: 18000, controlledAllowance: 5000 }),
  Object.freeze({ id: 'ZX-612', gate: '东侧 2', allowance: 12000, controlledAllowance: 0 }),
  Object.freeze({ id: 'ZX-615', gate: '南侧 1', allowance: 25000, controlledAllowance: 10000 })
]);

// 单箱额度占用口径：
// - dispatched：已交接，仍占航班总额度与受限额度；
// - allocated 且复核保位未过截止：原预留（含复核保位）继续占用；
// - allocated 但复核已过截止仍无结论：原预留懒失效，不再占用；
// - 其余（open / 无 allocation）：不占用。
export function reservationKind(parcel, now = new Date()) {
  if (parcel.stage === 'dispatched') return 'handed';
  if (parcel.stage !== 'allocated' || !parcel.allocation) return 'free';
  const active = activeReview(parcel, now);
  if (active && active.expired) return 'lapsed';
  return 'reserved';
}

export function flightUsage(parcels, now = new Date()) {
  const total = {
    grams: 0, controlledGrams: 0, reserved: 0, handedOver: 0,
    rechecking: 0, lapsed: 0
  };
  for (const parcel of parcels) {
    const kind = reservationKind(parcel, now);
    if (kind === 'free') continue;
    const grams = parcel.allocation.grams;
    const controlled = parcel.allocation.handling === 'controlled' ? grams : 0;
    if (kind === 'lapsed') {
      total.lapsed += 1;
      continue;
    }
    total.grams += grams;
    total.controlledGrams += controlled;
    if (kind === 'handed') {
      total.handedOver += 1;
    } else {
      total.reserved += 1;
      if (activeReview(parcel, now)) total.rechecking += 1;
    }
  }
  return total;
}

export function flightById(id) {
  const flight = flightCatalog.find(option => option.id === code(id, '航班'));
  requireFact(flight, 'UNKNOWN_FLIGHT', '前置货站未开放该航班');
  return flight;
}

export function allocate(parcel, input, currentParcels, now = new Date()) {
  requireOpen(parcel);
  requireCleared(parcel);
  object(input, '预留', ['flight']);
  const flight = flightById(input.flight);
  const allocated = flightUsage(currentParcels, now);
  const grams = parcel.scan.grams;
  const handling = declarationSummary(parcel).handling;

  conflict(allocated.grams + grams <= flight.allowance,
    'OVER_CAPACITY', '航班总额度不足', { available: flight.allowance - allocated.grams, required: grams });
  const restricted = handling === 'controlled' ? grams : 0;
  conflict(allocated.controlledGrams + restricted <= flight.controlledAllowance,
    'OVER_CONTROLLED_CAPACITY', '当前航班受限货额度不足',
    { available: flight.controlledAllowance - allocated.controlledGrams, required: restricted });

  return {
    ...parcel,
    stage: 'allocated',
    allocation: { flight: flight.id, grams, handling, revision: parcel.revision, seal: parcel.seal }
  };
}

export function release(parcel, input, now = new Date()) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '只有尚未交接的预留可以解除');
  const active = activeReview(parcel, now);
  conflict(!active, 'RECHECK_IN_PROGRESS',
    '无损封签复核保位期间不能解除预留，请先由航空安检提交复核结论',
    active ? { deadline: active.review.deadline } : {});
  object(input, '解除预留', ['reason']);
  return { ...parcel, stage: 'open', allocation: null, releaseReason: text(input.reason, '解除依据') };
}

function assertHandoffWindow(parcel, now) {
  const active = activeReview(parcel, now);
  if (!active) return;
  const deadline = active.review.deadline;
  if (active.expired) {
    conflict(false, 'RECHECK_EXPIRED',
      '封签复核保留截止时点已过，原航班预留已释放，不能继续交接；请刷新状态并提交迟到复核结论或重新预留',
      { deadline });
  }
  conflict(false, 'RECHECK_IN_PROGRESS',
    '无损封签复核进行中，保留截止 ' + deadline + ' 前任何终端都不能完成交接；请刷新货箱状态并等待安检结论',
    { deadline });
}

export function dispatch(parcel, input, actor, occurredAt, now = new Date()) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '须预留航班才可交接');
  assertHandoffWindow(parcel, now);
  requireCleared(parcel);
  object(input, '装载交接', ['seal', 'flight', 'receipt']);
  const seal = code(input.seal, '交接封签');
  const flight = flightById(input.flight);
  const receipt = code(input.receipt, '承运回执');
  conflict(seal === parcel.allocation.seal, 'SEAL_MISMATCH', '交接封签与装载预留不符');
  conflict(flight.id === parcel.allocation.flight, 'FLIGHT_MISMATCH', '交接航班与预留航班不符');
  return {
    ...parcel,
    stage: 'dispatched',
    dispatch: {
      receipt,
      occurredAt,
      actor,
      seal,
      flight: flight.id,
      revision: parcel.revision
    }
  };
}

export function frozenHandoff(parcel) {
  const { dispatch: signed, scan, items, decisions, inspection, allocation } = parcel;
  return {
    receipt: signed.receipt,
    parcelId: parcel.id,
    flight: signed.flight,
    seal: signed.seal,
    occurredAt: signed.occurredAt,
    signedBy: signed.actor,
    revision: signed.revision,
    grams: allocation.grams,
    handling: allocation.handling,
    lines: items.map(item => ({ ...item, checked: decisions[item.id] })),
    scan,
    inspection,
    sealRechecks: receiptRechecks(parcel)
  };
}
