import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from './build.js';
import { handset, launch, measurements } from './browser.js';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { seed } from '../station/sample.js';
import { operator } from '../tests/workflow.js';

const KIB = 1024;
const T0 = '2026-12-11T04:00:00.000Z';

async function section(page, title, heading) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: heading, exact: true }).waitFor();
}

async function operation(page, title, fields, summary) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: title, exact: true }).click()
  ]);
  await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor();
  await page.locator('#workspace .tablist button[aria-pressed="true"]').waitFor({ state: 'detached' });
}

async function startServer(ledger) {
  const server = gateway(ledger, resolve('dist'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    async close() {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        await closed;
      }
    }
  };
}

async function noHorizontalScroll(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true,
    '390px 视口下出现横向滚动');
}

// 既有基线流程：登记样本 BOX-001 走完整检查、裁决、安检、预留、交接与履历。
async function run(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date(T0));
  seed(ledger, 47);
  const server = await startServer(ledger);
  const origin = server.origin;
  const { context, page } = await handset(browser, origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
    const initial = await measurements(page, 'queue-selectable');
    assert.equal(initial.api.requests, 1);
    assert.ok(initial.api.bytes <= 3800);
    assert.deepEqual(initial.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path),
      ['/api/queue']);
    assert.equal(initial.scripts.requests, 1);
    assert.ok(initial.scripts.bytes > 0);

    await page.getByRole('button', { name: 'BOX-001', exact: true }).click();
    await section(page, '仓内核对', '清单和封签');
    const warehouse = await measurements(page, 'warehouse-panel');
    const lookup = warehouse.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path);
    assert.deepEqual(lookup, ['/api/queue', '/api/parcels/BOX-001']);
    if (mode === 'split') {
      assert.ok(warehouse.resources.some(resource => /\/warehouse-[\w-]+\.js$/.test(resource.path)));
      assert.ok(!warehouse.resources.some(resource => /\/(ramp|history|security|customs)-[\w-]+\.js$/.test(resource.path)));
    }

    await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '0' }, '实扫有差异');
    await section(page, '仓内核对', '清单和封签');
    assert.match(await page.locator('.danger').textContent(), /实扫差异/);
    await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '1' }, '待清单查验');
    await section(page, '清单查验', '逐份清单查验');
    await operation(page, '保存清单裁决', { id: 'LIST-1', reason: '查验到两件申报货物' }, '待清单查验');
    await section(page, '清单查验', '逐份清单查验');
    await operation(page, '保存清单裁决', { id: 'LIST-2', reason: '查验到一件申报货物' }, '待安检');
    await section(page, '航空安检', '整箱航空安检');
    await operation(page, '保存安检', { reason: '现场通道判图通过' }, '可预留');
    await section(page, '装载交接', '航班额度与装载');
    await page.getByText(/ZX-610 .*18000 g/).waitFor();
    await operation(page, '预留航班', { flight: 'ZX-610' }, '已预留');
    await section(page, '装载交接', '航班额度与装载');
    await operation(page, '确认交接', { receipt: 'RCPT-001' }, '已交接');
    await section(page, '装载交接', '已冻结的承运回执');
    const receipt = await page.locator('#workspace > .detail').innerText();
    assert.match(receipt, /RCPT-001/);
    assert.match(receipt, /查验到两件申报货物/);
    assert.match(receipt, /现场通道判图通过/);
    await section(page, '处理记录', '货箱操作历史');
    assert.match(await page.locator('#workspace > .detail').innerText(), /第 8 次变更 · 装载 · 交接/);
    const beforeEvidence = await measurements(page, 'handoff-and-history');
    assert.ok(!beforeEvidence.resources.some(resource => /history\/\d+$/.test(resource.path)));
    await page.getByRole('button', { name: '第 2 次变更 · 仓内 · 实扫' }).click();
    await page.getByRole('heading', { name: '第 2 次变更 · 仓内 · 实扫' }).waitFor();
    assert.match(await page.locator('#workspace .detail .detail').innerText(), /当时状态 实扫有差异/);
    await page.getByRole('button', { name: '航班交接单', exact: true }).click();
    await page.getByRole('heading', { name: '航班交接单' }).waitFor();
    const beforeReceipt = await measurements(page, 'manifest-selectable');
    assert.equal(beforeReceipt.resources.filter(resource => resource.path === '/api/receipts/RCPT-001').length, 1);
    await page.getByRole('button', { name: 'RCPT-001', exact: true }).click();
    await page.getByRole('heading', { name: '已冻结的承运回执' }).waitFor();
    const complete = await measurements(page, 'manifest-receipt');
    await noHorizontalScroll(page);
    assert.ok(complete.cls <= 0.05, '基线全程 CLS 超过 0.05：' + complete.cls);
    assert.deepEqual(errors, []);
    return { initial, warehouse, complete, receipt, handoff: ledger.receipt('RCPT-001'), flights: ledger.flights() };
  } finally {
    await context.close();
    await server.close();
    ledger.close();
  }
}

// R1：47 箱队列（含复核保位中的受限箱 BOX-007）冷开，守住首屏字节/CLS/横向滚动预算；
// 安检切入航空安检面板办理及时通过，货箱恢复原预留并交接，回执记录复核结论与依据。
async function runRecheckPass(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date(T0));
  seed(ledger, 47);
  const ops = operator(ledger, 'AC-PASS');
  ops.submit('BOX-007', 'revise', {
    seal: 'SEAL-007-R',
    items: [{ id: 'LIST-RC', label: '受限电芯', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }],
    reason: '专项场景换封'
  });
  ops.scan('BOX-007', 3000);
  ops.decide('BOX-007', 'LIST-RC');
  ops.inspect('BOX-007', 'manual');
  ops.reserve('BOX-007', 'ZX-610');
  ops.startRecheck('BOX-007', { holdMinutes: 30, reason: '监控封签侧面照片反光，需现场复核' });

  const server = await startServer(ledger);
  const { context, page } = await handset(browser, server.origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(server.origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-007', exact: true }).waitFor();
    const cold = await measurements(page, 'recheck-queue-selectable');
    assert.equal(cold.api.requests, 1);
    assert.deepEqual(cold.resources.filter(r => r.path.startsWith('/api/')).map(r => r.path), ['/api/queue']);
    if (mode === 'split') {
      assert.equal(cold.scripts.requests, 1);
      assert.ok(cold.scripts.bytes <= 12 * KIB, '首屏脚本 ' + cold.scripts.bytes + ' > 12KiB');
      assert.ok(cold.api.bytes <= 4 * KIB, '首屏接口报文 ' + cold.api.bytes + ' > 4KiB');
    }
    assert.ok(cold.cls <= 0.05, '冷开 CLS ' + cold.cls);
    await noHorizontalScroll(page);
    assert.match(await page.locator('#queue-list li').filter({ hasText: 'BOX-007' }).innerText(), /复核保位中/);

    await page.getByRole('button', { name: 'BOX-007', exact: true }).click();
    await page.getByRole('heading', { name: 'BOX-007' }).waitFor();
    await section(page, '航空安检', '整箱航空安检');
    await page.getByRole('heading', { name: '提交复核结论', exact: true }).waitFor();
    const security = await measurements(page, 'security-recheck-panel');
    if (mode === 'split') {
      const scriptPaths = security.resources.filter(r => r.path.endsWith('.js')).map(r => r.path);
      assert.equal(scriptPaths.length, 2, '切入安检面板只应加载 desk 与 security 两个脚本：' + scriptPaths.join(','));
      assert.equal(scriptPaths[0], '/split/desk.js');
      assert.ok(/^\/split\/security-[\w-]+\.js$/.test(scriptPaths[1]));
      assert.ok(security.scripts.bytes <= 15.5 * KIB,
        '安检面板累计脚本 ' + security.scripts.bytes + ' > 15.5KiB');
    }
    assert.ok(security.cls <= 0.05, '切入安检面板 CLS ' + security.cls);
    await noHorizontalScroll(page);
    assert.match(await page.locator('#workspace').innerText(), /12-11 04:30/);

    await operation(page, '提交复核结论', {
      outcome: 'pass', sealVerdict: 'intact',
      basis: '现场不开箱复核：SEAL-007-R 封签完好，编号与登记一致'
    }, '已预留');
    const restored = ledger.detail('BOX-007');
    assert.equal(restored.stage, 'allocated');
    assert.equal(restored.allocation.flight, 'ZX-610');
    assert.equal(restored.allocation.seal, 'SEAL-007-R');
    assert.equal(restored.inspection.outcome, 'pass');
    assert.equal(restored.decisions['LIST-RC'].outcome, 'pass');

    await section(page, '装载交接', '航班额度与装载');
    await operation(page, '确认交接', { receipt: 'RCPT-RC-A' }, '已交接');
    await section(page, '装载交接', '已冻结的承运回执');
    const receiptText = await page.locator('#workspace > .detail').innerText();
    assert.match(receiptText, /RCPT-RC-A/);
    assert.match(receiptText, /无损封签复核/);
    assert.match(receiptText, /SEAL-007-R 封签完好/);
    const complete = await measurements(page, 'recheck-pass-complete');
    assert.ok(complete.cls <= 0.05, '复核通过全程 CLS ' + complete.cls);
    await noHorizontalScroll(page);
    assert.deepEqual(errors, []);
    return {
      metrics: { cold, security, complete },
      receipt: ledger.receipt('RCPT-RC-A'),
      flights: ledger.flights()
    };
  } finally {
    await context.close();
    await server.close();
    ledger.close();
  }
}

// R2：两箱争抢最后受限额度 + 复核保位冻结所有终端（含旧装载页）+ 复核不通过即时释放 +
// 竞争者预订交接；返回可供 /split/ 与 /single/ 逐项比对的回执、配额与货箱状态。
async function runRecheckRace(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date(T0));
  seed(ledger, 47);
  const ops = operator(ledger, 'AC-RACE');
  // A=BOX-007：3000g 受限，占 ZX-610 受限额度 5000 中的 3000（仅剩 2000）。
  ops.submit('BOX-007', 'revise', {
    seal: 'SEAL-007-R',
    items: [{ id: 'LIST-RC', label: '受限电芯', units: 1, grams: 3000, regime: 'standard', handling: 'controlled' }],
    reason: '争抢场景换封'
  });
  ops.scan('BOX-007', 3000);
  ops.decide('BOX-007', 'LIST-RC');
  ops.inspect('BOX-007', 'manual');
  ops.reserve('BOX-007', 'ZX-610');
  // B=BOX-042：种子中本就是受限箱（2100g），已审完待预留。
  ops.scan('BOX-042', 2100);
  ops.decide('BOX-042', 'LIST-1');
  ops.decide('BOX-042', 'LIST-2');
  ops.inspect('BOX-042', 'manual');

  const server = await startServer(ledger);
  const { context, page } = await handset(browser, server.origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    // 旧装载终端：在复核发起前打开 BOX-007 的确认交接画面（停留在预留后旧版本）。
    const oldPage = await context.newPage();
    await oldPage.goto(server.origin + '/' + mode + '/');
    await oldPage.getByRole('button', { name: 'BOX-007', exact: true }).waitFor();
    await oldPage.getByRole('button', { name: 'BOX-007', exact: true }).click();
    await oldPage.getByRole('heading', { name: 'BOX-007' }).waitFor();
    await oldPage.getByRole('button', { name: '装载交接', exact: true }).click();
    await oldPage.getByRole('heading', { name: '航班额度与装载' }).waitFor();
    await oldPage.locator('[name="seal"]').waitFor();
    assert.equal(await oldPage.locator('[name="seal"]').inputValue(), 'SEAL-007-R');
    await oldPage.locator('[name="receipt"]').fill('RCPT-OLD-TRY');

    // 安检主终端发起保位复核。
    await page.goto(server.origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-007', exact: true }).waitFor();
    await page.getByRole('button', { name: 'BOX-007', exact: true }).click();
    await section(page, '航空安检', '整箱航空安检');
    await operation(page, '发起封签复核', {
      holdMinutes: '30', reason: '监控照片反光，现场复核封签侧面'
    }, '复核保位中');

    // 保位期间 B 争抢仅剩的受限额度被拒，配额仍被 A 保护。
    assert.throws(() => ops.reserve('BOX-042', 'ZX-610'), error =>
      error.code === 'OVER_CONTROLLED_CAPACITY'
      && error.facts.available === 2000 && error.facts.required === 2100);
    const held = ledger.flights().find(flight => flight.id === 'ZX-610');
    assert.equal(held.controlledGrams, 3000);
    assert.equal(held.rechecking, 1);

    // 旧装载页照常点确认交接：收到 409 状态刷新提示，且没有生成回执。
    const commandResponse = oldPage.waitForResponse(response => response.url().endsWith('/api/commands'));
    await oldPage.locator('form')
      .filter({ has: oldPage.getByRole('heading', { name: '确认交接', exact: true }) })
      .getByRole('button', { name: '确认交接', exact: true }).click();
    const response = await commandResponse;
    assert.equal(response.status(), 409);
    const blockedBody = await response.json();
    assert.ok(['STALE_VERSION', 'RECHECK_IN_PROGRESS'].includes(blockedBody.code),
      '旧页提交应收到状态刷新/复核冻结错误，实际 ' + blockedBody.code);
    await oldPage.locator('#workspace .danger').filter({ hasText: /刷新/ }).waitFor({ timeout: 8000 });
    assert.equal(await oldPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.throws(() => ledger.receipt('RCPT-OLD-TRY'), { code: 'NOT_FOUND' });

    // 旧页刷新后切入装载工位：复核冻结横幅替代交接表单。
    await oldPage.getByRole('button', { name: '装载交接', exact: true }).click();
    await oldPage.getByRole('heading', { name: '无损封签复核保位中 · 交接冻结', exact: true }).waitFor();
    assert.equal(await oldPage.getByRole('button', { name: '确认交接', exact: true }).count(), 0);

    // 安检判定封签与登记不符：结论与预留当即撤回，额度立时腾出。
    await section(page, '航空安检', '整箱航空安检');
    await operation(page, '提交复核结论', {
      outcome: 'fail', sealVerdict: 'mismatch',
      basis: '现场复核发现封签编号断裂模糊，与登记不符'
    }, '待换封重扫');
    const broken = ledger.detail('BOX-007');
    assert.equal(broken.stage, 'open');
    assert.equal(broken.allocation, null);
    assert.equal(broken.inspection, null);
    assert.equal(broken.scan, null);
    assert.equal(broken.readiness.waiting, 'seal');
    assert.equal(ledger.flights().find(flight => flight.id === 'ZX-610').controlledGrams, 0);

    // 旁边刚审完的 B 随即预订仅剩容量并完成交接。
    await page.fill('#scan-input', 'BOX-042');
    await page.getByRole('button', { name: '打开', exact: true }).click();
    await page.getByRole('heading', { name: 'BOX-042' }).waitFor();
    await section(page, '装载交接', '航班额度与装载');
    await operation(page, '预留航班', { flight: 'ZX-610' }, '已预留');
    await section(page, '装载交接', '航班额度与装载');
    await operation(page, '确认交接', { receipt: 'RCPT-RC-B' }, '已交接');
    await section(page, '装载交接', '已冻结的承运回执');
    assert.match(await page.locator('#workspace > .detail').innerText(), /RCPT-RC-B/);
    await noHorizontalScroll(page);
    assert.deepEqual(errors, []);

    return {
      blockedCode: blockedBody.code,
      receiptB: ledger.receipt('RCPT-RC-B'),
      flights: ledger.flights(),
      boxA: ledger.detail('BOX-007'),
      boxB: ledger.detail('BOX-042')
    };
  } finally {
    await context.close();
    await server.close();
    ledger.close();
  }
}

async function runRecheck(browser, mode) {
  const pass = await runRecheckPass(browser, mode);
  const race = await runRecheckRace(browser, mode);
  return { pass, race };
}

await build();
const browser = await launch();
try {
  const split = await run(browser, 'split');
  const single = await run(browser, 'single');
  assert.ok(split.initial.scripts.bytes * 1.55 < single.initial.scripts.bytes);
  assert.ok(split.initial.scripts.bytes <= 10240);
  assert.deepEqual(split.handoff, single.handoff);
  assert.deepEqual(split.flights, single.flights);
  assert.equal(split.receipt, single.receipt);

  const splitRC = await runRecheck(browser, 'split');
  const singleRC = await runRecheck(browser, 'single');
  // /split/ 与 /single/ 在两箱争抢受限额度直至交接后的回执与配额结果必须完全吻合。
  assert.deepEqual(splitRC.pass.receipt, singleRC.pass.receipt);
  assert.deepEqual(splitRC.pass.flights, singleRC.pass.flights);
  assert.deepEqual(splitRC.race.receiptB, singleRC.race.receiptB);
  assert.deepEqual(splitRC.race.flights, singleRC.race.flights);
  assert.deepEqual(splitRC.race.boxA, singleRC.race.boxA);
  assert.deepEqual(splitRC.race.boxB, singleRC.race.boxB);
  assert.equal(splitRC.race.blockedCode, singleRC.race.blockedCode);

  const budget = splitRC.pass.metrics;
  const report = {
    chromium: browser.version(),
    identicalHandoff: true,
    recheckParity: true,
    budgets: {
      coldScriptsBytes: budget.cold.scripts.bytes,
      coldScriptsLimit: 12 * KIB,
      coldApiBytes: budget.cold.api.bytes,
      coldApiLimit: 4 * KIB,
      securityCumulativeScriptsBytes: budget.security.scripts.bytes,
      securityCumulativeLimit: 15.5 * KIB,
      coldCls: budget.cold.cls,
      securityCls: budget.security.cls,
      completeCls: budget.complete.cls
    },
    blockedOldTerminalCode: splitRC.race.blockedCode,
    profile: {
      split: [split.initial, split.warehouse, split.complete],
      single: [single.initial, single.warehouse, single.complete]
    }
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
