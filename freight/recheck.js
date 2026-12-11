import { integer, text, object, choice, conflict, requireFact } from './terms.js';

// 无损封签复核（不开箱）：安检岗对已预留、未交接货箱发起带保留截止时点的复核。
// 保留期内原航班总重与受限额度继续锁定；截止后未结论则原预留自然失效，额度懒释放。

export const RECHECK_OUTCOMES = ['pass', 'fail'];
export const SEAL_VERDICTS = ['intact', 'damaged', 'mismatch'];
export const HOLD_MIN_MINUTES = 1;
export const HOLD_MAX_MINUTES = 1440;

const verdictText = { intact: '封签完好且与登记一致', damaged: '物理封签破损', mismatch: '封签与登记不符' };
export const recheckVerdictText = verdict => verdictText[verdict] ?? verdict;

export function parseDeadline(data, now) {
  if (data.holdMinutes !== undefined || data.retentionMinutes !== undefined) {
    const raw = data.holdMinutes !== undefined ? data.holdMinutes : data.retentionMinutes;
    const minutes = integer(raw, '保留时长', HOLD_MIN_MINUTES, HOLD_MAX_MINUTES);
    return new Date(now.getTime() + minutes * 60000).toISOString();
  }
  const raw = data.deadline ?? data.deadlineAt ?? data.expiresAt ?? data.cutoff
    ?? data.holdUntil ?? data.retainUntil;
  requireFact(raw !== undefined && raw !== null, 'INVALID_DEADLINE', '须提供保留时长或保留截止时点');
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  requireFact(Number.isFinite(ms), 'INVALID_DEADLINE', '保留截止时点格式不正确');
  conflict(ms > now.getTime(), 'DEADLINE_PAST', '保留截止时点必须晚于发起时间');
  conflict(ms <= now.getTime() + HOLD_MAX_MINUTES * 60000, 'DEADLINE_TOO_FAR', '保留时长不能超过 24 小时');
  return new Date(ms).toISOString();
}

// 返回当前仍在保位的复核记录；已过截止时点但尚未结论的记录视为失效（late）。
export function activeReview(parcel, now = new Date()) {
  const reviews = Array.isArray(parcel.rechecks) ? parcel.rechecks : [];
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    if (review?.state === 'active') {
      const expired = Date.parse(review.deadline) <= now.getTime();
      return { review, index, expired };
    }
  }
  return null;
}

export function reviewIsLive(parcel, now = new Date()) {
  const active = activeReview(parcel, now);
  return Boolean(active && !active.expired);
}

function startRecord({ startedAt, deadline, reason, actor }) {
  return {
    state: 'active',
    kind: 'seal-nondestructive',
    startedAt,
    deadline,
    reason,
    actor,
    resolvedAt: null,
    outcome: null,
    sealVerdict: null,
    basis: null,
    late: false
  };
}

export function startRecheck(parcel, input, actor, now) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED',
    '只有已预留且尚未交接的货箱可以发起无损封签复核', { stage: parcel.stage });
  requireFact(parcel.allocation && parcel.allocation.flight, 'NO_ALLOCATION', '货箱缺少有效航班预留');
  object(input, '发起无损封签复核', [],
    ['reason', 'holdMinutes', 'retentionMinutes', 'deadline', 'deadlineAt', 'expiresAt',
      'cutoff', 'holdUntil', 'retainUntil']);
  const reason = typeof input.reason === 'string' && input.reason.trim()
    ? text(input.reason, '复核事由') : '现场发起不开箱无损封签复核';
  const deadline = parseDeadline(input, now);

  const existing = activeReview(parcel, now);
  if (existing) {
    if (existing.expired) {
      conflict(false, 'RECHECK_DEADLINE_EXPIRED',
        '保留截止时点已过，原预留额度已释放；不能重新发起保位复核，请直接提交迟到复核结论或改订航班',
        { deadline: existing.review.deadline });
    }
    conflict(false, 'RECHECK_ALREADY_ACTIVE',
      '该货箱已有进行中的封签复核，请先提交复核结论', { deadline: existing.review.deadline });
  }

  const record = startRecord({ startedAt: now.toISOString(), deadline, reason, actor });
  return { ...parcel, rechecks: [...(parcel.rechecks ?? []), record] };
}

export function resolveRecheck(parcel, input, actor, now) {
  object(input, '封签复核结论', ['outcome', 'sealVerdict', 'basis']);
  const outcome = choice(input.outcome, '复核结论', RECHECK_OUTCOMES);
  const sealVerdict = choice(input.sealVerdict, '封签核验', SEAL_VERDICTS);
  const basis = text(input.basis, '复核依据');
  requireFact((outcome === 'pass') === (sealVerdict === 'intact'),
    'SEAL_VERDICT_CONFLICT', '复核通过须对应封签完好；封签破损或与登记不符须判定复核不通过');

  const active = activeReview(parcel, now);
  conflict(active, 'RECHECK_NOT_ACTIVE', '该货箱没有进行中的封签复核');
  const { index, review, expired } = active;
  const resolved = {
    ...review,
    state: outcome === 'pass' ? 'passed' : 'failed',
    resolvedAt: now.toISOString(),
    outcome,
    sealVerdict,
    basis,
    actor,
    late: expired
  };
  const rechecks = (parcel.rechecks ?? []).map((row, rowIndex) => rowIndex === index ? resolved : row);
  let next = { ...parcel, rechecks };

  if (outcome === 'fail') {
    // 封签破损/不符：原安检通过结论与原航班预留当即撤回，额度立即腾出；
    // 观察链失效，货箱退回换新封签、重新实扫核对环节。
    next = {
      ...next,
      stage: 'open',
      allocation: null,
      inspection: null,
      scan: null,
      decisions: {},
      sealBreach: { at: resolved.resolvedAt, verdict: sealVerdict, basis }
    };
  } else if (expired) {
    // 迟到但封签完好：查验与安检合格资格仍有效，原预留不复活，转为可改订状态。
    next = { ...next, stage: 'open', allocation: null, sealBreach: null };
  } else {
    // 截止前复核通过：原航班可交接预留原样恢复，清单查验与安检结论不重做。
    next = { ...next, stage: 'allocated' };
  }
  return next;
}

// 单个 recheck 动作按数据形状分流：无结论字段即发起，带结论即裁决，便于不同终端契约调用。
export function handleRecheck(parcel, input, actor, now) {
  const data = input && typeof input === 'object' ? input : {};
  if (data.outcome != null || data.sealVerdict != null) {
    return resolveRecheck(parcel, data, actor, now);
  }
  return startRecheck(parcel, data, actor, now);
}

export function receiptRechecks(parcel) {
  return (parcel.rechecks ?? []).map(review => ({
    startedAt: review.startedAt,
    deadline: review.deadline,
    resolvedAt: review.resolvedAt,
    state: review.state,
    outcome: review.outcome,
    sealVerdict: review.sealVerdict,
    verdictText: recheckVerdictText(review.sealVerdict),
    basis: review.basis,
    reason: review.reason,
    actor: review.actor,
    late: Boolean(review.late)
  }));
}

// 供履历展示的封签状态文案。
export function describeReview(review) {
  if (!review) return '';
  const verdict = recheckVerdictText(review.sealVerdict);
  if (review.state === 'active') return '封签复核保位中 · 截止 ' + review.deadline;
  const result = review.outcome === 'pass' ? '复核通过' : '复核不通过';
  return result + ' · ' + verdict + (review.late ? '（超过保留截止时点）' : '');
}
