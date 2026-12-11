import { actionForm, facts, node, reason, activeRecheck, recheckExpired } from '../components.js';

const verdictLabels = { intact: '封签完好且与登记一致', damaged: '物理封签破损', mismatch: '封签与登记不符' };

function clock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const p = value => String(value).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function recheckLines(receipt) {
  return (receipt.sealRechecks ?? []).map(review => {
    const result = review.outcome === 'pass' ? '复核通过' : review.outcome === 'fail' ? '复核不通过' : '复核未结论';
    return '无损封签复核 · ' + result + ' · ' + (review.verdictText ?? verdictLabels[review.sealVerdict] ?? '')
      + (review.late ? ' · 迟到结论' : '') + ' · 依据：' + (review.basis ?? '—')
      + ' · 截止 ' + clock(review.deadline);
  });
}

export function receiptView(receipt) {
  const panel = node('div');
  panel.append(node('h3', '已冻结的承运回执'),
    facts([
      '回执 ' + receipt.receipt,
      '航班 ' + receipt.flight + ' · 封签 ' + receipt.seal,
      '申报第 ' + receipt.revision + ' 版 · ' + receipt.grams + ' g',
      '交接时点 ' + receipt.occurredAt,
      ...receipt.lines.map(line => line.id + ' · ' + line.label + ' · ' + line.units + ' 件 · ' + line.checked.reason),
      '安检依据 ' + receipt.inspection.reason,
      ...recheckLines(receipt)
    ]));
  return panel;
}

function recheckBanner(parcel) {
  const active = activeRecheck(parcel);
  if (!active) return null;
  const expired = recheckExpired(active, parcel);
  const banner = node('div', undefined, 'hold-banner' + (expired ? ' overdue' : ''));
  banner.append(node('h3', expired ? '复核保留已截止 · 交接冻结' : '无损封签复核保位中 · 交接冻结'));
  banner.append(facts([
    '保留截止时点 ' + clock(active.deadline),
    ...(expired
      ? ['截止后原预留额度已释放，本页不能继续确认交接；请刷新货箱状态，由航空安检提交迟到复核结论后重新预留。']
      : ['截止前该箱额度继续保护，任何终端都不能完成交接；若本页是复核前打开的旧画面，请刷新后按最新状态办理。'])
  ]));
  return banner;
}

function recheckEvidence(parcel) {
  const resolved = (parcel.rechecks ?? []).filter(review => review.state !== 'active').slice(-2).reverse();
  if (!resolved.length) return null;
  const list = facts(resolved.map(review => {
    const result = review.outcome === 'pass' ? '通过' : '不通过';
    return '无损封签复核 · ' + result + ' · ' + (verdictLabels[review.sealVerdict] ?? '')
      + (review.late ? '（迟到）' : '') + ' · ' + review.basis;
  }));
  const wrap = node('div', undefined, 'detail');
  wrap.append(node('h3', '本次无损封签复核'), list);
  return wrap;
}

export async function render(parcel, context) {
  if (parcel.dispatch) return receiptView(await context.request('/api/receipts/' + parcel.dispatch.receipt));
  const panel = node('div');
  panel.append(node('h3', '航班额度与装载'));
  if (parcel.allocation) {
    const { seal, flight } = parcel.allocation;
    panel.append(node('p', '已预留 ' + flight + ' · ' + parcel.allocation.grams + ' g'));
    const banner = recheckBanner(parcel);
    if (banner) {
      panel.append(banner);
      return panel;
    }
    const evidence = recheckEvidence(parcel);
    if (evidence) panel.append(evidence);
    panel.append(actionForm('确认交接', [
      { name: 'seal', label: '交接封签', initial: seal },
      { name: 'receipt', label: '承运回执编码' }
    ], form => context.submit('dispatch', { ...form, flight })));
    panel.append(actionForm('解除预留', [reason('解除依据')], form => context.submit('release', form)));
    return panel;
  }
  const flights = await context.request('/api/flights');
  panel.append(facts(flights.map(flight => flight.id + ' · ' + flight.gate
    + ' · 剩余 ' + (flight.allowance - flight.grams) + ' g · 受限额度 '
    + (flight.controlledAllowance - flight.controlledGrams) + ' g')));
  if (!parcel.readiness.ready) {
    panel.append(node('p', '等待全部清单查验和整箱安检通过。', 'note'));
    return panel;
  }
  panel.append(actionForm('预留航班', [{
    name: 'flight', label: '装载航班',
    options: flights.map(flight => [flight.id, flight.id + ' · ' + flight.gate]), initial: flights[0].id
  }], form => context.submit('allocate', form)));
  return panel;
}
