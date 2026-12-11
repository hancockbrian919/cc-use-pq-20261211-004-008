import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from './build.js';
import { handset, launch, measurements } from './browser.js';
import { runOfflineSample } from './offline-scenario.js';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { seed } from '../station/sample.js';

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

async function run(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date('2026-12-11T04:00:00Z'));
  seed(ledger, 47);
  const server = gateway(ledger, resolve('dist'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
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

      // 打开仓内核对工位后进入暂存与冲突复核视图：累计脚本解码正文预算 17 KiB。
      await page.getByRole('button', { name: '暂存复核', exact: true }).click();
      await page.getByRole('heading', { name: '暂存与冲突复核', exact: true }).waitFor();
      const outboxView = await measurements(page, 'outbox-view');
      if (mode === 'split') {
        assert.ok(outboxView.scripts.bytes <= 17 * 1024,
          '暂存复核视图累计脚本 ' + outboxView.scripts.bytes + ' B 超过 17 KiB');
      }
      assert.ok(outboxView.cls <= 0.05, '暂存复核视图 CLS ' + outboxView.cls);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
        '暂存复核视图窄屏出现横向滚动');
      await section(page, '仓内核对', '清单和封签');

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
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.ok(complete.cls <= 0.05, '全程 CLS ' + complete.cls);
      assert.deepEqual(errors, []);
      return {
        initial, warehouse, outboxView, complete, receipt,
        handoff: ledger.receipt('RCPT-001'), flights: ledger.flights()
      };
    } finally {
      await context.close();
    }
  } finally {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    ledger.close();
  }
}

await build();
const browser = await launch();
try {
  const split = await run(browser, 'split');
  const single = await run(browser, 'single');
  assert.ok(split.initial.scripts.bytes * 1.55 < single.initial.scripts.bytes);
  assert.ok(split.initial.scripts.bytes <= 12.5 * 1024,
    'split 首屏脚本 ' + split.initial.scripts.bytes + ' B 超过 12.5 KiB');
  assert.ok(split.initial.api.bytes <= 4 * 1024,
    'split 首屏接口正文 ' + split.initial.api.bytes + ' B 超过 4 KiB');
  assert.ok(split.outboxView.scripts.bytes <= 17 * 1024,
    '暂存复核视图累计脚本 ' + split.outboxView.scripts.bytes + ' B 超过 17 KiB');
  assert.deepEqual(split.handoff, single.handoff);
  assert.deepEqual(split.flights, single.flights);
  assert.equal(split.receipt, single.receipt);

  // 同一组断连重连及复核样本在两个构建上各跑一遍，服务端状态与承运回执必须一致。
  const offlineSplit = await runOfflineSample(browser, 'split');
  const offlineSingle = await runOfflineSample(browser, 'single');
  assert.deepEqual(offlineSplit.snapshot, offlineSingle.snapshot,
    'split 与 single 的断连重连复核终态不一致');
  assert.deepEqual(offlineSplit.errors, []);
  assert.deepEqual(offlineSingle.errors, []);
  assert.ok(offlineSplit.metrics.final.cls <= 0.05);
  assert.ok(offlineSingle.metrics.final.cls <= 0.05);

  const report = {
    chromium: browser.version(),
    identicalHandoff: true,
    offlineParity: true,
    offlineSplitScriptsAtView: offlineSplit.metrics.outboxView.scripts.bytes,
    profile: {
      split: [split.initial, split.warehouse, split.outboxView, split.complete],
      single: [single.initial, single.warehouse, single.outboxView, single.complete],
      offlineSplit: [offlineSplit.metrics.outboxView, offlineSplit.metrics.final],
      offlineSingle: [offlineSingle.metrics.outboxView, offlineSingle.metrics.final]
    }
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
