// 手持端离线实扫暂存与重连分流引擎。
// 每条采集在暂存时即获得稳定请求号；同步只走 /api/commands 的 syncScan，
// 服务端按“原版本+原封签+开放”决定直接入账或落冲突草案，重试天然幂等。
export const OUTBOX_KEY = 'station.outbox.v1';
export const OUTBOX_CHANGE = 'station:outbox-change';

function randomHex(length) {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').slice(0, length);
}

// 与服务端 code() 的 ^[A-Z][A-Z0-9-]{1,27}$ 对齐（总长 ≤ 28）。
export function requestCode() {
  return 'UI-' + randomHex(25).toUpperCase();
}

export function readOutbox() {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    const records = raw ? JSON.parse(raw) : [];
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function writeOutbox(records) {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(records));
  } catch {
    // 存储不可用时仅保留内存队列，页面生命周期内仍可同步。
  }
  window.dispatchEvent(new CustomEvent(OUTBOX_CHANGE));
}

export function notifyOutboxChange() {
  window.dispatchEvent(new CustomEvent(OUTBOX_CHANGE));
}

// record: { id, request, parcel, version(base), seal(base), data:{seal,grams,counts},
//           capturedAt, state: pending|posted|conflict, draftId, serverVersion, error, attempts }
export function stashCapture(entry) {
  const records = readOutbox();
  const record = {
    id: 'OUT-' + randomHex(12).toUpperCase(),
    request: requestCode(),
    parcel: entry.parcel,
    version: entry.version,
    seal: entry.seal,
    data: entry.data,
    capturedAt: new Date().toISOString(),
    state: 'pending',
    draftId: null,
    serverVersion: null,
    error: null,
    attempts: 0,
    updatedAt: null
  };
  records.push(record);
  writeOutbox(records);
  return record;
}

export function isTransportBlocked(error) {
  if (!error) return false;
  if (error.code === 'STALE_VERSION') return true;
  if (typeof error.status === 'number' && error.status >= 500) return true;
  if (!error.code) return true; // fetch 断网时抛出的 TypeError 没有业务码
  return false;
}

async function postCommand(api, envelope) {
  return api('/api/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope)
  });
}

async function syncRecord(record, api) {
  const result = await postCommand(api, {
    request: record.request,
    parcel: record.parcel,
    version: record.version,
    role: 'warehouse',
    action: 'syncScan',
    data: record.data
  });
  const records = readOutbox();
  const index = records.findIndex(item => item.id === record.id);
  if (index === -1) return result;
  const next = {
    ...records[index],
    attempts: records[index].attempts + 1,
    error: null,
    updatedAt: new Date().toISOString()
  };
  if (result.route === 'posted') {
    next.state = 'posted';
    next.serverVersion = result.parcel?.version ?? null;
  } else if (result.route === 'draft') {
    next.state = 'conflict';
    next.draftId = result.draft?.id ?? null;
  }
  records[index] = next;
  writeOutbox(records);
  return result;
}

// 顺序分流，保证同一货箱的多笔采集按采集先后判定；遇到传输中断即停，
// 剩余记录保持待同步，下次用同一请求号重试（服务端返回原结果或继续分流）。
export async function syncOutbox(api) {
  const summary = { posted: 0, conflict: 0, pending: 0, failed: null };
  const pending = readOutbox().filter(record => record.state === 'pending');
  for (const record of pending) {
    try {
      const result = await syncRecord(record, api);
      if (result.route === 'posted') summary.posted += 1;
      else if (result.route === 'draft') summary.conflict += 1;
    } catch (error) {
      const records = readOutbox();
      const index = records.findIndex(item => item.id === record.id);
      if (index !== -1) {
        records[index] = {
          ...records[index],
          attempts: records[index].attempts + 1,
          error: error.message || '同步失败'
        };
        writeOutbox(records);
      }
      summary.failed = error.message || '同步失败';
      break;
    }
  }
  summary.pending = readOutbox().filter(record => record.state === 'pending').length;
  return summary;
}

export async function fetchDrafts(api, status = 'open') {
  const data = await api('/api/conflicts?status=' + encodeURIComponent(status));
  return Array.isArray(data.drafts) ? data.drafts : [];
}

export async function resolveDraft(api, draft, decision, reason) {
  return postCommand(api, {
    request: requestCode(),
    parcel: draft.parcel,
    version: draft.version,
    role: 'warehouse',
    action: 'resolveConflict',
    data: { draft: draft.id, decision, reason }
  });
}
