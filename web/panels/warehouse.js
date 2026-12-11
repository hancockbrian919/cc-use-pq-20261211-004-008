import { actionForm, facts, node, button } from '../components.js';
import { stashCapture, isTransportBlocked, notifyOutboxChange } from '../outbox.js';

const seal = initial => ({ name: 'seal', label: '封签编码', initial });
const items = initial => ({
  name: 'items', label: '申报清单 JSON', initial, type: 'textarea',
  help: ' 填写 id、label、units、grams、regime、handling。申报口径为 rebate 或 standard，装载类别为 general 或 controlled。'
});

function dataForDeclaration(form) {
  return { seal: form.seal, items: JSON.parse(form.items) };
}

export function registration(submit) {
  const data = [
    { id: 'LIST-1', label: '合成品名', units: 1, grams: 1000, regime: 'standard', handling: 'general' }
  ];
  return actionForm('登记新货箱', [
    { name: 'id', label: '货箱编码' },
    seal(''),
    items(JSON.stringify(data, null, 2))
  ], form => submit(form.id, dataForDeclaration(form)));
}

async function submitScan(form, parcel, context) {
  const data = {
    seal: form.seal,
    grams: Number(form.grams),
    counts: parcel.items.map(item => ({ id: item.id, units: Number(form['count-' + item.id]) }))
  };
  try {
    await context.submit('scan', data, { refreshStale: false });
    return '实扫已提交';
  } catch (error) {
    if (!isTransportBlocked(error)) throw error;
    // 断网、提交受阻或版本过时：连同采集所依据的版本与封签一起留在本机，
    // 绝不丢弃仓内员刚扫好的数字；重连后由服务端分流。
    const record = stashCapture({ parcel: parcel.id, version: parcel.version, seal: parcel.seal, data });
    notifyOutboxChange();
    context.onStashed?.(record);
    return '提交受阻，本次实扫（' + record.seal + ' · 依据第 ' + record.version
      + ' 版）已暂存本机，请到“暂存与冲突复核”同步';
  }
}

export function render(parcel, context) {
  const panel = node('div');
  const outboxEntry = button('暂存与冲突复核', () => context.openOutbox?.());
  panel.append(node('h3', '清单和封签'), node('p', '当前封签 ' + parcel.seal, 'meta'), outboxEntry);
  panel.append(facts(parcel.items.map(item =>
    item.id + ' · ' + item.label + ' · ' + item.units + ' 件 · 单件 ' + item.grams + ' g · '
      + (item.regime === 'rebate' ? '退税申报' : '普通申报'))));
  if (parcel.drafts?.some(draft => draft.status === 'open' && draft.seal === parcel.seal)) {
    panel.append(node('p', '本箱挂有同封签未结冲突草案，装载预留与交接已被阻塞，请先在“暂存与冲突复核”办结。', 'danger'));
  }
  if (parcel.scan?.discrepancies.length) {
    panel.append(node('p', '实扫差异', 'danger'), facts(parcel.scan.discrepancies.map(entry =>
      (entry.field === 'grams' ? '总克重' : entry.id) + ' · 应有 ' + entry.expected + ' · 实扫 ' + entry.measured)));
  } else if (parcel.scan) {
    panel.append(node('p', '实扫一致 · 总克重 ' + parcel.scan.grams + ' g', 'meta'));
  }
  if (parcel.stage !== 'open') return panel;
  const counts = parcel.items.map(item => ({
    name: 'count-' + item.id, label: item.id + ' 实扫件数', type: 'number',
    initial: parcel.scan?.counts.find(row => row.id === item.id)?.units ?? ''
  }));
  panel.append(actionForm('记录实扫', [
    seal(parcel.seal),
    { name: 'grams', label: '实测总克重', type: 'number', initial: parcel.scan?.grams ?? '' },
    ...counts
  ], form => submitScan(form, parcel, context)));
  panel.append(actionForm('更正申报', [
    seal(''), items(JSON.stringify(parcel.items, null, 2)), { name: 'reason', label: '更正依据' }
  ], form => context.submit('revise', { ...dataForDeclaration(form), reason: form.reason })));
  return panel;
}
