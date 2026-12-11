import { button, node, facts } from '../components.js';
import {
  OUTBOX_CHANGE, readOutbox, syncOutbox, fetchDrafts, resolveDraft
} from '../outbox.js';

const STATE_TITLE = { pending: '待同步', posted: '已直接入账', conflict: '转入冲突待复核' };
const KIND = {
  'same-seal-open': ['同封签待复核', 'badge-block'],
  'same-seal-reserved': ['同封签已预留·采信前先解除', 'badge-block'],
  'seal-superseded': ['旧封签已更正·仅核销', 'badge-archive'],
  dispatched: ['已交接出港·仅核销', 'badge-archive'],
  resolved: ['已办结', 'badge-ok']
};
const DECISION_TITLE = { accept: '采信', reject: '驳回', archive: '核销' };

function countsText(counts) {
  return counts.map(row => row.id + ' ' + row.units + '件').join(' / ');
}

function localCard(record, openIds) {
  const card = node('li', undefined, 'sync-card');
  card.append(node('strong', record.parcel + ' · ' + record.id));
  card.append(facts([
    '依据第' + record.version + '版 · 封签' + record.seal,
    '实扫' + record.data.grams + 'g · ' + countsText(record.data.counts)
  ]));
  if (record.state === 'pending' && record.error) {
    card.append(node('p', '上次同步受阻：' + record.error + '（记录仍保留）', 'danger'));
  }
  if (record.state === 'posted') {
    card.append(node('p', '已按原版本原封签直接入账'
      + (record.serverVersion ? '（工单第' + record.serverVersion + '版）' : ''), 'meta'));
  }
  if (record.state === 'conflict') {
    const open = openIds.has(record.draftId);
    card.append(node('p', '服务端冲突草案 ' + record.draftId
      + (open ? '，待下方复核办结' : '，已办结，详见货箱历史'), open ? 'danger' : 'meta'));
  }
  return card;
}

function resolveCard(draft, context, refresh) {
  const card = node('li', undefined, 'sync-card conflict-card');
  const [kindText, badgeClass] = KIND[draft.kind] ?? [draft.kind, ''];
  const head = node('div', undefined, 'sync-card-head');
  head.append(node('strong', draft.id + ' · ' + draft.parcel),
    node('span', kindText, 'badge ' + badgeClass));
  card.append(head);
  card.append(facts([
    '草案：第' + draft.baseVersion + '版 · ' + draft.seal + ' · ' + draft.grams + 'g · ' + countsText(draft.counts),
    '当前：第' + draft.version + '版 · ' + draft.currentSeal
  ]));

  const form = node('form', undefined, 'resolve-form');
  const reason = node('input');
  reason.type = 'text';
  reason.maxLength = 200;
  reason.placeholder = '复核依据（必填）';
  reason.name = 'reason';
  reason.id = 'resolve-reason-' + draft.id.replace(/[^A-Z0-9]/gi, '');
  const reasonLabel = node('label', '复核依据', 'resolve-label');
  reasonLabel.htmlFor = reason.id;
  const output = node('p', '', 'output');
  output.setAttribute('role', 'status');
  form.append(reasonLabel, reason, output);

  const decisions = draft.kind === 'same-seal-open' || draft.kind === 'same-seal-reserved'
    ? [['accept', draft.kind === 'same-seal-reserved' ? '采信（先解除预留）' : '采信草案'], ['reject', '驳回归档']]
    : [['archive', '核销归档']];
  const actions = node('div', undefined, 'sync-actions');
  for (const [decision, label] of decisions) {
    const submit = button(label);
    submit.type = 'submit';
    submit.value = decision;
    submit.addEventListener('click', () => { form.dataset.decision = decision; });
    actions.append(submit);
  }
  form.append(actions);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const decision = form.dataset.decision || actions.firstElementChild?.value;
    const value = reason.value.trim();
    if (!value) {
      output.textContent = '请填写复核依据';
      output.classList.add('danger');
      return;
    }
    for (const control of form.querySelectorAll('button')) control.disabled = true;
    output.classList.remove('danger');
    output.textContent = '正在提交复核结论…';
    try {
      const result = await resolveDraft(context.request, draft, decision, value);
      output.textContent = '已' + (DECISION_TITLE[decision] ?? decision) + '，状态已更新';
      await refresh();
      if (context.onResolved) context.onResolved(result);
    } catch (error) {
      output.textContent = error.message || '复核提交失败';
      output.classList.add('danger');
      for (const control of form.querySelectorAll('button')) control.disabled = false;
    }
  });
  card.append(form);
  if (draft.kind === 'same-seal-reserved' && context.openParcel) {
    card.append(button('打开 ' + draft.parcel + ' 装载工位解除预留', () => context.openParcel(draft.parcel)));
  }
  return card;
}

export async function render(parcel, context) {
  const root = node('div', undefined, 'sync-panel');
  const heading = node('div', undefined, 'section-head');
  heading.append(node(parcel ? 'h3' : 'h2', '暂存与冲突复核'));
  if (!parcel && context.close) heading.append(button('关闭', context.close));
  root.append(heading);

  const toolbar = node('div', undefined, 'sync-toolbar');
  const status = node('p', '', 'note');
  status.setAttribute('role', 'status');
  const syncButton = button('立即同步待发记录');
  toolbar.append(syncButton, status);
  root.append(toolbar);

  const localBox = node('div');
  const openBox = node('ul', undefined, 'fact-list sync-list');
  root.append(localBox, node('h3', '服务端冲突草案'), openBox);

  let openIds = new Set();
  let busy = false;
  const panelContext = {
    ...context,
    onResolved: () => {
      status.textContent = '复核结论已提交，依据已写入货箱历史。';
      context.onResolved?.();
    }
  };

  function renderLocal() {
    localBox.replaceChildren();
    const records = readOutbox();
    for (const state of ['pending', 'posted', 'conflict']) {
      const items = records.filter(record => record.state === state);
      const group = node('section', undefined, 'sync-group');
      group.append(node('h4', STATE_TITLE[state] + ' · ' + items.length));
      const list = node('ul', undefined, 'fact-list');
      if (!items.length) list.append(node('li', state === 'pending' ? '没有待同步采集' : '暂无记录', 'meta'));
      for (const record of items) list.append(localCard(record, openIds));
      group.append(list);
      localBox.append(group);
    }
  }

  async function loadDrafts() {
    const open = await fetchDrafts(context.request, 'open');
    openIds = new Set(open.map(draft => draft.id));
    openBox.replaceChildren();
    if (!open.length) openBox.append(node('li', '没有未决冲突草案', 'meta'));
    else for (const draft of open) openBox.append(resolveCard(draft, panelContext, refresh));
    renderLocal();
  }

  async function refresh() {
    renderLocal();
    await loadDrafts();
  }

  syncButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    syncButton.disabled = true;
    status.classList.remove('danger');
    status.textContent = '正在分流同步…';
    try {
      const summary = await syncOutbox(context.request);
      await loadDrafts();
      status.textContent = '同步完成：直接入账 ' + summary.posted
        + ' 笔 · 转入冲突待复核 ' + summary.conflict + ' 笔 · 仍待同步 ' + summary.pending + ' 笔'
        + (summary.failed ? '；受阻：' + summary.failed : '');
      if (summary.failed) status.classList.add('danger');
    } catch (error) {
      status.textContent = '同步受阻：' + error.message + '（待发记录已保留在本机）';
      status.classList.add('danger');
      renderLocal();
    } finally {
      busy = false;
      syncButton.disabled = false;
    }
  });

  function onChange() {
    if (!root.isConnected) {
      window.removeEventListener(OUTBOX_CHANGE, onChange);
      return;
    }
    renderLocal();
  }
  window.addEventListener(OUTBOX_CHANGE, onChange);

  renderLocal();
  try {
    await loadDrafts();
    const pending = readOutbox().filter(record => record.state === 'pending').length;
    status.textContent = pending ? '本机有 ' + pending + ' 笔待同步，点击同步。' : '本机没有待发积压。';
  } catch (error) {
    openBox.replaceChildren(node('li', '冲突草案读取失败：' + error.message, 'danger'));
  }
  return root;
}
