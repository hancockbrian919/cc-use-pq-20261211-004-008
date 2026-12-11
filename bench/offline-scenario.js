import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { operator } from '../tests/workflow.js';
import { demoData } from '../station/sample.js';
import { handset, measurements } from './browser.js';

// 同一组断连重连及复核样本，分别在 /split/ 与 /single/ 上跑同一套脚本，
// 最后比较服务端货箱状态、草案、历史与承运回执。
const SKU = demoData().items.map(item => ({ ...item }));

export const OFFLINE_SAMPLE = [
  { id: 'BOX-SAME', seal: 'SEAL-SAME', grams: '2100', branch: 'direct' },
  { id: 'BOX-REV', seal: 'SEAL-OLD', grams: '2100', branch: 'stale-seal' },
  { id: 'BOX-PEER', seal: 'SEAL-PEER', grams: '2160', branch: 'same-reserved' },
  { id: 'BOX-KEEP', seal: 'SEAL-KEEP', grams: '2180', branch: 'same-open-reject' },
  { id: 'BOX-DISP', seal: 'SEAL-DISP', grams: '2100', branch: 'dispatched' }
];

function seedOffline(ledger) {
  const op = operator(ledger, 'OFF');
  for (const sample of OFFLINE_SAMPLE) {
    op.box(sample.id, { seal: sample.seal, items: SKU });
  }
  return op;
}

// 模拟巷道断扫期间，后台/同事在服务端完成的竞争变更。
function competeOffline(op, ledger) {
  const revised = demoData();
  revised.seal = 'SEAL-NEW';
  op.submit('BOX-REV', 'revise', { seal: 'SEAL-NEW', items: SKU, reason: '前台更正申报并换新封签' });

  op.scan('BOX-PEER', 2100);
  op.decide('BOX-PEER', 'LIST-1');
  op.decide('BOX-PEER', 'LIST-2');
  op.inspect('BOX-PEER', 'xray');
  op.reserve('BOX-PEER', 'ZX-610');

  op.scan('BOX-KEEP', 2100);
  op.decide('BOX-KEEP', 'LIST-1');
  op.decide('BOX-KEEP', 'LIST-2');
  op.inspect('BOX-KEEP', 'xray');

  op.scan('BOX-DISP', 2100);
  op.decide('BOX-DISP', 'LIST-1');
  op.decide('BOX-DISP', 'LIST-2');
  op.inspect('BOX-DISP', 'xray');
  op.reserve('BOX-DISP', 'ZX-610');
  op.handOver('BOX-DISP', 'RCPT-DISP-1', 'ZX-610');
  assert.equal(ledger.detail('BOX-DISP').stage, 'dispatched');
}

function snapshot(ledger) {
  const ids = OFFLINE_SAMPLE.map(sample => sample.id);
  return {
    parcels: Object.fromEntries(ids.map(id => [id, ledger.detail(id)])),
    receipts: {
      'RCPT-DISP-1': ledger.receipt('RCPT-DISP-1'),
      'RCPT-PEER-1': ledger.receipt('RCPT-PEER-1'),
      'RCPT-KEEP-1': ledger.receipt('RCPT-KEEP-1'),
      'RCPT-SAME-1': ledger.receipt('RCPT-SAME-1')
    },
    drafts: ledger.conflicts({ status: 'all' }).drafts,
    history: Object.fromEntries(ids.map(id => [id, ledger.history(id).events]))
  };
}

async function openParcelTab(page, id, tab, heading) {
  await page.getByRole('button', { name: id, exact: true }).first().click();
  await page.getByRole('button', { name: tab, exact: true }).click();
  await page.getByRole('heading', { name: heading, exact: true }).waitFor({ timeout: 15000 });
}

async function submitForm(page, title, fields, { status = 201, summary } = {}) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(String(value));
  }
  const responsePromise = page.waitForResponse(
    response => response.url().endsWith('/api/commands') && response.status() === status,
    { timeout: 20000 }
  );
  await form.getByRole('button', { name: title, exact: true }).click();
  const response = await responsePromise;
  if (summary) {
    await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor({ timeout: 15000 });
  }
  return response;
}

async function stashScan(page, sample) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: '记录实扫', exact: true }) });
  await form.locator('[name="grams"]').fill(sample.grams);
  await form.locator('[name="count-LIST-1"]').fill('2');
  await form.locator('[name="count-LIST-2"]').fill('1');
  await form.getByRole('button', { name: '记录实扫', exact: true }).click();
  await form.locator('.output').filter({ hasText: '已暂存' }).waitFor({ timeout: 10000 });
}

async function reviewCard(page, parcelId, decision, reason, expectedError) {
  const card = page.locator('.conflict-card').filter({ hasText: parcelId }).first();
  await card.locator('input[name="reason"]').fill(reason);
  await card.locator('button[value="' + decision + '"]').click();
  if (expectedError) {
    await card.locator('.output.danger').filter({ hasText: expectedError }).waitFor({ timeout: 10000 });
    return card;
  }
  // 成功后卡片随列表刷新移除，工具条会留下持久的办结确认。
  await page.locator('.sync-toolbar .note').filter({ hasText: '复核结论已提交' }).waitFor({ timeout: 15000 });
  await card.waitFor({ state: 'detached', timeout: 10000 });
  return card;
}

export async function runOfflineSample(browser, mode) {
  const ledger = new Ledger(':memory:', () => new Date('2026-12-11T04:00:00.000Z'));
  const op = seedOffline(ledger);
  const server = gateway(ledger, resolve('dist'));
  const errors = [];
  const ui = {};
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { context, page } = await handset(browser, origin);
    const commandLog = [];
    try {
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', async response => {
        const url = response.url();
        if (url.startsWith(origin + '/api/')) {
          let body = '';
          try { body = (await response.text()).slice(0, 400); } catch {}
          commandLog.push({ method: response.request().method(), path: new URL(url).pathname, status: response.status(), body });
        }
      });
      await page.goto(origin + '/' + mode + '/');
      await page.getByRole('button', { name: 'BOX-SAME', exact: true }).waitFor({ timeout: 20000 });

      // 在线时先打开五只货箱的仓内工位，缓存采集所依据的版本资料与代码块。
      for (const sample of OFFLINE_SAMPLE) {
        await openParcelTab(page, sample.id, '仓内核对', '清单和封签');
      }

      // 背阴巷道：断网逐箱实扫，提交失败后全部落入浏览器本地待发队列。
      await context.setOffline(true);
      for (const sample of OFFLINE_SAMPLE) {
        await openParcelTab(page, sample.id, '仓内核对', '清单和封签');
        await stashScan(page, sample);
      }
      const queuedWhileOffline = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('station.outbox.v1') || '[]'));
      assert.equal(queuedWhileOffline.length, 5);
      assert.ok(queuedWhileOffline.every(record => record.state === 'pending'));
      assert.deepEqual(queuedWhileOffline.map(record => [record.parcel, record.version, record.seal]),
        OFFLINE_SAMPLE.map(sample => [sample.id, 1, sample.seal]));

      // 重连前，后台/同事完成竞争变更。
      competeOffline(op, ledger);
      const receiptDispBefore = JSON.stringify(ledger.receipt('RCPT-DISP-1'));

      // 恢复连接并“重开页面”：本地待发记录必须仍在。
      await context.setOffline(false);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'BOX-SAME', exact: true }).waitFor({ timeout: 20000 });
      const afterReopen = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('station.outbox.v1') || '[]'));
      assert.equal(afterReopen.length, 5);
      assert.ok(afterReopen.every(record => record.state === 'pending'));
      ui.persistence = true;

      // 进入暂存与冲突复核视图并执行分流同步。
      await page.getByRole('button', { name: '暂存与冲突复核', exact: true }).click();
      await page.getByRole('heading', { name: '暂存与冲突复核', exact: true }).waitFor({ timeout: 15000 });
      const outboxView = await measurements(page, 'offline-outbox-view');
      await page.getByRole('button', { name: '立即同步待发记录', exact: true }).click();
      await page.locator('.sync-toolbar .note').filter({ hasText: '同步完成' }).waitFor({ timeout: 30000 });

      const groups = await page.locator('.sync-group h4').allTextContents();
      assert.deepEqual(groups.map(text => text.replace(/\s+/g, '')),
        ['待同步·0', '已直接入账·1', '转入冲突待复核·4']);
      const cards = await page.locator('.conflict-card').allInnerTexts();
      assert.equal(cards.length, 4);
      assert.ok(cards.some(text => text.includes('BOX-REV') && text.includes('旧封签已更正·仅核销')));
      assert.ok(cards.some(text => text.includes('BOX-PEER') && text.includes('同封签已预留·采信前先解除')));
      assert.ok(cards.some(text => text.includes('BOX-KEEP') && text.includes('同封签待复核')));
      assert.ok(cards.some(text => text.includes('BOX-DISP') && text.includes('已交接出港·仅核销')));
      ui.triage = groups;

      // BOX-KEEP：未驳回前装载岗新建预留必须被阻塞。
      await openParcelTab(page, 'BOX-KEEP', '装载交接', '航班额度与装载');
      const blocked = await submitForm(page, '预留航班', { flight: 'ZX-610' }, { status: 409 });
      const blockedBody = await blocked.json();
      assert.equal(blockedBody.code, 'CONFLICT_DRAFT_OPEN');
      assert.match(blockedBody.message, /同封签未结冲突/);

      // 回到复核视图：驳回 KEEP 同封签草案，现行 2100g 实扫与查验安检结论保留。
      await page.getByRole('button', { name: '暂存与冲突复核', exact: true }).click();
      await page.getByRole('heading', { name: '暂存与冲突复核', exact: true }).waitFor();
      await reviewCard(page, 'BOX-KEEP', 'reject', '两份观察件数一致，维持前台已审 2100g 实扫');
      assert.equal(ledger.detail('BOX-KEEP').scan.grams, 2100);
      assert.equal(ledger.detail('BOX-KEEP').inspection.outcome, 'pass');

      // BOX-REV / BOX-DISP：封签落后与已出港草案只能核销归档。
      await reviewCard(page, 'BOX-REV', 'archive', '采集封签已被 SEAL-NEW 更正，旧观察差异核销');
      await reviewCard(page, 'BOX-DISP', 'archive', '货箱已交接出港，旧观察仅作历史差异核销');
      assert.equal(JSON.stringify(ledger.receipt('RCPT-DISP-1')), receiptDispBefore);

      // BOX-PEER：已预留时采信被服务端拒绝并提示先解除预留。
      await reviewCard(page, 'BOX-PEER', 'accept', '复核采信巷道 2160g 实扫', '解除预留');
      // 装载岗解除预留。
      await openParcelTab(page, 'BOX-PEER', '装载交接', '航班额度与装载');
      await submitForm(page, '解除预留', { reason: '冲突复核需要先解除预留' }, { summary: '可预留' });
      // 再次进入复核视图采信，草案更新现行实扫并重置查验安检。
      await page.getByRole('button', { name: '暂存与冲突复核', exact: true }).click();
      await page.getByRole('heading', { name: '暂存与冲突复核', exact: true }).waitFor();
      await reviewCard(page, 'BOX-PEER', 'accept', '复核采信巷道 2160g 现场实扫，重置旧结论');
      const peerAfterAccept = ledger.detail('BOX-PEER');
      assert.equal(peerAfterAccept.scan.grams, 2160);
      assert.deepEqual(peerAfterAccept.decisions, {});
      assert.equal(peerAfterAccept.inspection, null);

      // PEER 按新观察重新查验、安检、预留、交接。
      await openParcelTab(page, 'BOX-PEER', '仓内核对', '清单和封签');
      assert.match(await page.locator('#workspace .detail').innerText(), /实扫一致 · 总克重 2160 g/);
      await openParcelTab(page, 'BOX-PEER', '清单查验', '逐份清单查验');
      await submitForm(page, '保存清单裁决', { id: 'LIST-1', reason: '采信后重新查验到两件' }, { summary: '待清单查验' });
      await openParcelTab(page, 'BOX-PEER', '清单查验', '逐份清单查验');
      await submitForm(page, '保存清单裁决', { id: 'LIST-2', reason: '采信后重新查验到一件' }, { summary: '待安检' });
      await openParcelTab(page, 'BOX-PEER', '航空安检', '整箱航空安检');
      await submitForm(page, '保存安检', { reason: '采信后重新通道判图通过' }, { summary: '可预留' });
      await openParcelTab(page, 'BOX-PEER', '装载交接', '航班额度与装载');
      await submitForm(page, '预留航班', { flight: 'ZX-610' }, { summary: '已预留' });
      await openParcelTab(page, 'BOX-PEER', '装载交接', '航班额度与装载');
      await submitForm(page, '确认交接', { receipt: 'RCPT-PEER-1' }, { summary: '已交接' });
      await openParcelTab(page, 'BOX-PEER', '装载交接', '已冻结的承运回执');
      const peerReceiptText = await page.locator('#workspace > .detail').innerText();
      assert.match(peerReceiptText, /RCPT-PEER-1/);
      assert.match(peerReceiptText, /采信后重新查验到两件/);
      assert.match(peerReceiptText, /采信后重新通道判图通过/);

      // BOX-SAME：断连期间未被后台动过，同步已直接入账，继续正常办完交接。
      await openParcelTab(page, 'BOX-SAME', '仓内核对', '清单和封签');
      assert.match(await page.locator('#workspace .detail').innerText(), /实扫一致 · 总克重 2100 g/);
      await openParcelTab(page, 'BOX-SAME', '清单查验', '逐份清单查验');
      await submitForm(page, '保存清单裁决', { id: 'LIST-1', reason: 'SAME 查验两件' }, { summary: '待清单查验' });
      await openParcelTab(page, 'BOX-SAME', '清单查验', '逐份清单查验');
      await submitForm(page, '保存清单裁决', { id: 'LIST-2', reason: 'SAME 查验一件' }, { summary: '待安检' });
      await openParcelTab(page, 'BOX-SAME', '航空安检', '整箱航空安检');
      await submitForm(page, '保存安检', { reason: 'SAME 通道判图通过' }, { summary: '可预留' });
      await openParcelTab(page, 'BOX-SAME', '装载交接', '航班额度与装载');
      await submitForm(page, '预留航班', { flight: 'ZX-610' }, { summary: '已预留' });
      await openParcelTab(page, 'BOX-SAME', '装载交接', '航班额度与装载');
      await submitForm(page, '确认交接', { receipt: 'RCPT-SAME-1' }, { summary: '已交接' });

      // BOX-KEEP：驳回解除阻塞后完成预留交接，回执保留前台 2100g 观察。
      await openParcelTab(page, 'BOX-KEEP', '装载交接', '航班额度与装载');
      await submitForm(page, '预留航班', { flight: 'ZX-610' }, { summary: '已预留' });
      await openParcelTab(page, 'BOX-KEEP', '装载交接', '航班额度与装载');
      await submitForm(page, '确认交接', { receipt: 'RCPT-KEEP-1' }, { summary: '已交接' });

      const finalMetrics = await measurements(page, 'offline-final');
      assert.ok(finalMetrics.cls <= 0.05, 'CLS ' + finalMetrics.cls);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);

      const result = {
        mode, snapshot: snapshot(ledger), errors,
        metrics: { outboxView, final: finalMetrics }, ui
      };
      await context.close();
      return result;
    } catch (error) {
      try {
        const outputs = await page.locator('.conflict-card .output').allInnerTexts();
        console.error('DIAG outputs:', JSON.stringify(outputs));
        console.error('DIAG errors:', JSON.stringify(errors));
        console.error('DIAG api:', JSON.stringify(commandLog.filter(entry => entry.path === '/api/commands').slice(-12), null, 1));
      } catch (diagError) {
        console.error('DIAG failed:', diagError.message);
      }
      await context.close().catch(() => {});
      throw error;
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
