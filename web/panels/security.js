import { actionForm, facts, node, resultChoices, reason, activeRecheck, recheckExpired } from '../components.js';

const screeningMethods = [['xray', '通道判图'], ['manual', '人工复查']];
const holds = [['15', '15 分钟'], ['30', '30 分钟'], ['60', '60 分钟'], ['120', '2 小时'], ['1440', '24 小时']];
const verdicts = [['intact', '完好一致'], ['damaged', '封签破损'], ['mismatch', '与登记不符']];
const verdictText = key => verdicts.find(row => row[0] === key)?.[1] ?? key ?? '';

function clock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function reviewCard(review) {
  const card = node('div', undefined, 'recheck-card');
  card.append(node('h4',
    (review.outcome === 'pass' ? '复核通过' : '复核不通过') + (review.late ? '（迟到，原预留失效）' : '')));
  card.append(facts([
    '核验 · ' + verdictText(review.sealVerdict),
    '依据 · ' + (review.basis ?? '—'),
    '事由 · ' + (review.reason ?? '现场发起'),
    '截止 ' + clock(review.deadline) + ' · 结论 ' + clock(review.resolvedAt ?? review.startedAt)
  ]));
  return card;
}

function startForm(context) {
  return actionForm('发起封签复核', [
    { name: 'holdMinutes', label: '保留截止时长', options: holds, initial: '30' },
    { name: 'reason', label: '发起事由' }
  ], form => context.submit('recheck', { holdMinutes: Number(form.holdMinutes), reason: form.reason }));
}

function activeCard(review, parcel, context) {
  const expired = recheckExpired(review, parcel);
  const card = node('div', undefined, 'hold-banner' + (expired ? ' overdue' : ''));
  card.append(node('h4', expired ? '截止已过 · 待迟到结论' : '复核保位中 · 交接冻结'));
  const leftMin = Math.max(0, Math.ceil((Date.parse(review.deadline)
    - (parcel.serverTime ? Date.parse(parcel.serverTime) : Date.now())) / 60000));
  card.append(node('p', '保留截止 ' + clock(review.deadline) + '（约余 ' + leftMin + ' 分钟）', 'deadline-line'));
  card.append(node('p', expired
    ? '额度已释放，其他货箱可申请；可提交迟到结论，原预留不恢复。'
    : '截止前额度继续保护、不可抢占；任何终端（含旧装载页）均不能交接。',
    expired ? 'danger' : 'note'));
  const form = actionForm('提交复核结论', [
    { name: 'outcome', label: '复核结论', options: [['pass', '通过：封签完好'], ['fail', '不通过：封签异常']], initial: 'pass' },
    { name: 'sealVerdict', label: '封签核验', options: verdicts, initial: 'intact' },
    { name: 'basis', label: '复核依据（封签状态、编号核对）' }
  ], data => context.submit('recheckResolve', {
    outcome: data.outcome, sealVerdict: data.sealVerdict, basis: data.basis
  }));
  const outcome = form.querySelector('[name="outcome"]');
  const verdict = form.querySelector('[name="sealVerdict"]');
  outcome.addEventListener('change', () => { verdict.value = outcome.value === 'pass' ? 'intact' : 'damaged'; });
  card.append(form);
  return card;
}

export function render(parcel, context) {
  const panel = node('div');
  const controlled = parcel.items.some(item => item.handling === 'controlled');
  panel.append(node('h3', '整箱航空安检'),
    node('p', controlled ? '受限货 · 须人工复查' : '普通货 · 支持通道判图或人工复查', 'note'));
  if (parcel.inspection) {
    const { method, outcome, reason: evidence } = parcel.inspection;
    panel.append(facts([
      screeningMethods.find(choice => choice[0] === method)[1],
      (outcome === 'pass' ? '通过' : '待复查') + ' · ' + evidence
    ]));
  }

  const reviews = Array.isArray(parcel.rechecks) ? parcel.rechecks : [];
  const active = activeRecheck(parcel);
  panel.append(node('h3', '无损封签复核'));
  if (active) {
    panel.append(activeCard(active, parcel, context));
  } else {
    for (const review of reviews.slice(-3).reverse()) panel.append(reviewCard(review));
    if (parcel.stage === 'allocated' && parcel.allocation) {
      panel.append(node('p', '已预留 ' + parcel.allocation.flight + ' · ' + parcel.allocation.grams
        + ' g。不开箱复核封签侧面并设截止时点；通过后恢复原预留，查验与安检结论不重做。', 'note'));
      panel.append(startForm(context));
    } else if (parcel.stage === 'open' && parcel.sealBreach) {
      panel.append(node('p', '复核异常：原安检结论与预留已撤回、额度已释放；请到仓内核对岗位换新封签、更正申报并重新实扫。', 'danger'));
    }
  }

  if (parcel.stage !== 'open') return panel;
  if (!parcel.scan || parcel.scan.discrepancies.length) {
    panel.append(node('p', '先由仓内核对岗位提交一致的实扫记录。', 'note'));
    return panel;
  }
  panel.append(actionForm('保存安检', [
    { name: 'method', label: '安检方式', options: screeningMethods, initial: controlled ? 'manual' : 'xray' },
    { name: 'outcome', label: '安检结论', options: resultChoices, initial: 'pass' },
    reason('安检依据')
  ], form => context.submit('inspect', form)));
  return panel;
}
