import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { code, integer, text, choice, object, conflict, requireFact, notFound, roles } from '../freight/terms.js';
import { register, revise, recordScan, declarationSummary } from '../freight/declarations.js';
import { decideDeclaration, inspectParcel, readiness } from '../freight/checkpoint.js';
import { allocate, release, dispatch, frozenHandoff, flightUsage, flightCatalog } from '../freight/ramp.js';
import { classifyDraft, blockingDraft, validateCapture, validateResolution, assertDecisionAllowed } from '../freight/conflicts.js';

const tables = String.raw`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS parcels (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, stage TEXT NOT NULL,
    waiting TEXT NOT NULL, flight TEXT, json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS flight_stage ON parcels(flight, stage);
  CREATE INDEX IF NOT EXISTS waiting_parcels ON parcels(waiting, id);
  CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY, request TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    parcel TEXT NOT NULL REFERENCES parcels(id), version INTEGER NOT NULL,
    role TEXT NOT NULL, action TEXT NOT NULL, stamp TEXT NOT NULL, response TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parcel_events ON journal(parcel, seq DESC);
  CREATE TABLE IF NOT EXISTS event_facts (
    seq INTEGER PRIMARY KEY REFERENCES journal(seq), input TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS receipts (
    receipt TEXT PRIMARY KEY, parcel TEXT NOT NULL REFERENCES parcels(id),
    flight TEXT NOT NULL, json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS flight_receipts ON receipts(flight, receipt);
  CREATE TABLE IF NOT EXISTS conflict_drafts (
    id TEXT PRIMARY KEY, parcel TEXT NOT NULL REFERENCES parcels(id), seq INTEGER NOT NULL,
    request TEXT NOT NULL UNIQUE, base_version INTEGER NOT NULL, base_seal TEXT NOT NULL,
    payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    created_stamp TEXT NOT NULL, resolved_stamp TEXT, decision TEXT, reason TEXT,
    result_version INTEGER
  );
  CREATE INDEX IF NOT EXISTS drafts_parcel_status ON conflict_drafts(parcel, status, seq);
`;

const permits = {
  register: 'warehouse', revise: 'warehouse', scan: 'warehouse',
  syncScan: 'warehouse', resolveConflict: 'warehouse',
  decide: 'customs', inspect: 'security', allocate: 'ramp', release: 'ramp', dispatch: 'ramp'
};

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(input) {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

export function summary(parcel, version) {
  const load = readiness(parcel);
  const waiting = parcel.stage === 'open' ? load.waiting : parcel.stage;
  return {
    id: parcel.id,
    version,
    revision: parcel.revision,
    stage: parcel.stage,
    waiting,
    allocation: parcel.allocation?.flight ?? null,
    receipt: parcel.dispatch?.receipt ?? null,
    discrepancyCount: parcel.scan?.discrepancies.length ?? 0,
    pendingLines: load.pendingLines,
    ...declarationSummary(parcel)
  };
}

function validateCommand(input) {
  object(input, '操作', ['request', 'parcel', 'version', 'role', 'action', 'data']);
  code(input.request, '请求号');
  code(input.parcel, '货箱');
  choice(input.role, '岗位', Object.keys(roles));
  choice(input.action, '操作类型', Object.keys(permits));
  integer(input.version, '工单版本', 0, Number.MAX_SAFE_INTEGER);
  requireFact(input.role === permits[input.action], 'WRONG_ROLE', '该岗位不能提交这项操作');
  return input;
}

export class Ledger {
  constructor(path, clock = () => new Date()) {
    this.database = new DatabaseSync(path);
    this.database.exec(tables);
    this.clock = clock;
  }

  close() {
    this.database.close();
  }

  versioned(id) {
    return this.database.prepare('SELECT id,version,json FROM parcels WHERE id=?').get(id);
  }

  epoch() {
    return this.database.prepare('SELECT COALESCE(MAX(seq),0) value FROM journal').get().value;
  }

  nextSeq() {
    return this.database.prepare('SELECT COALESCE(MAX(seq),0) value FROM journal').get().value + 1;
  }

  flightParcels(flight) {
    return this.database.prepare('SELECT json FROM parcels WHERE flight=?').all(flight)
      .map(row => JSON.parse(row.json));
  }

  hydrateDraft(row) {
    return {
      id: row.id, parcel: row.parcel, seq: row.seq, request: row.request,
      status: row.status, baseVersion: row.base_version, baseSeal: row.base_seal,
      payload: JSON.parse(row.payload), createdStamp: row.created_stamp,
      resolvedStamp: row.resolved_stamp, decision: row.decision, reason: row.reason,
      resultVersion: row.result_version
    };
  }

  draftView(row, parcelRow) {
    const draft = this.hydrateDraft(row);
    const parcel = parcelRow ? JSON.parse(parcelRow.json) : null;
    const view = {
      id: draft.id, parcel: draft.parcel, status: draft.status,
      baseVersion: draft.baseVersion, seal: draft.baseSeal,
      grams: draft.payload.grams, counts: draft.payload.counts,
      createdAt: draft.createdStamp, resolvedAt: draft.resolvedStamp,
      decision: draft.decision, reason: draft.reason, resultVersion: draft.resultVersion
    };
    if (parcel) {
      view.kind = classifyDraft(draft, parcel);
      view.version = parcelRow.version;
      view.currentSeal = parcel.seal;
      view.stage = parcel.stage;
    }
    return view;
  }

  draftRows(id) {
    return this.database.prepare('SELECT * FROM conflict_drafts WHERE parcel=? ORDER BY seq').all(id);
  }

  openDraftsFor(id) {
    return this.draftRows(id).filter(row => row.status === 'open').map(row => this.hydrateDraft(row));
  }

  conflicts(options = {}) {
    const status = options.status ?? 'open';
    requireFact(status === 'open' || status === 'all', 'INVALID_CHOICE', '草案范围参数有误');
    const rows = status === 'all'
      ? this.database.prepare('SELECT * FROM conflict_drafts ORDER BY seq DESC').all()
      : this.database.prepare("SELECT * FROM conflict_drafts WHERE status='open' ORDER BY seq").all();
    return { drafts: rows.map(row => this.draftView(row, this.versioned(row.parcel))) };
  }

  decide(current, input, stamp) {
    const { action, data, role } = input;
    switch (action) {
      case 'register': return register(input.parcel, data);
      case 'revise': return revise(current, data);
      case 'scan': return recordScan(current, data, role);
      case 'decide': return decideDeclaration(current, data, role);
      case 'inspect': return inspectParcel(current, data, role);
      case 'allocate': return allocate(current, data, this.flightParcels(data?.flight ?? ''));
      case 'release': return release(current, data);
      case 'dispatch': return dispatch(current, data, role, stamp);
    }
  }

  saveParcel(next, version) {
    const record = summary(next, version);
    this.database.prepare(`
      INSERT INTO parcels(id,version,stage,waiting,flight,json) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version, stage=excluded.stage,
        waiting=excluded.waiting, flight=excluded.flight, json=excluded.json
    `).run(next.id, version, next.stage, record.waiting, record.allocation, JSON.stringify(next));
    return record;
  }

  logCommand(input, version, stamp, response, seq = null) {
    const journalSeq = seq ?? this.nextSeq();
    this.database.prepare(`
      INSERT INTO journal(seq,request,digest,parcel,version,role,action,stamp,response)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(journalSeq, input.request, digest(input), input.parcel, version,
      input.role, input.action, stamp, JSON.stringify(response));
    this.database.prepare('INSERT INTO event_facts(seq,input) VALUES (?,?)')
      .run(journalSeq, JSON.stringify(input.data));
    return journalSeq;
  }

  // 断连重连分流：原版本+原封签+开放可改时直接入账；否则落为可追溯冲突草案。
  syncScan(input, row) {
    if (!row) throw notFound('货箱');
    const capture = validateCapture(input.data);
    const stamp = this.clock().toISOString();
    const current = JSON.parse(row.json);
    const direct = input.version === row.version
      && capture.seal === current.seal
      && current.stage === 'open';

    if (direct) {
      const next = recordScan(current, capture, 'warehouse');
      const version = row.version + 1;
      const parcel = this.saveParcel(next, version);
      const response = { route: 'posted', parcel, stamp };
      this.logCommand(input, version, stamp, response);
      this.database.exec('COMMIT');
      return { ...response, replayed: false };
    }

    const seq = this.nextSeq();
    const draftId = 'CFD-' + String(seq).padStart(6, '0');
    this.database.prepare(`
      INSERT INTO conflict_drafts(id,parcel,seq,request,base_version,base_seal,payload,status,created_stamp)
      VALUES (?,?,?,?,?,?,?,'open',?)
    `).run(draftId, input.parcel, seq, input.request, input.version, capture.seal,
      JSON.stringify(capture), stamp);
    const draftRow = this.database.prepare('SELECT * FROM conflict_drafts WHERE id=?').get(draftId);
    const draft = this.draftView(draftRow, row);
    const response = { route: 'draft', draft, stamp };
    this.logCommand(input, row.version, stamp, response, seq);
    this.database.exec('COMMIT');
    return { ...response, replayed: false };
  }

  // 冲突复核：同封签草案可采信（重置旧观察绑定的查验安检）或驳回；
  // 封签落后或已交接的草案只能核销归档，永不触碰冻结回执。
  resolveConflict(input, row) {
    if (!row) throw notFound('货箱');
    conflict(input.version === row.version, 'STALE_VERSION',
      '复核视图中的货箱版本已变化，请刷新冲突视图后再办', { currentVersion: row.version });
    const resolution = validateResolution(input.data);
    const stamp = this.clock().toISOString();
    const draftRow = this.database.prepare('SELECT * FROM conflict_drafts WHERE id=?').get(resolution.draft);
    if (!draftRow || draftRow.parcel !== input.parcel) throw notFound('冲突草案');
    conflict(draftRow.status === 'open', 'DRAFT_RESOLVED', '该冲突草案已办结，不能重复处理');

    const current = JSON.parse(row.json);
    const draft = this.hydrateDraft(draftRow);
    const kind = classifyDraft(draft, current);
    assertDecisionAllowed(resolution.decision, kind, current.stage);

    if (resolution.decision === 'accept') {
      const next = recordScan(current, draft.payload, 'warehouse');
      const version = row.version + 1;
      const parcel = this.saveParcel(next, version);
      this.database.prepare(`
        UPDATE conflict_drafts SET status='accepted', resolved_stamp=?, decision=?, reason=?, result_version=?
        WHERE id=?
      `).run(stamp, resolution.decision, resolution.reason, version, draftRow.id);
      const updatedRow = this.database.prepare('SELECT * FROM conflict_drafts WHERE id=?').get(draftRow.id);
      const draftView = this.draftView(updatedRow, this.versioned(input.parcel));
      const response = { route: 'accepted', parcel, draft: draftView, stamp };
      this.logCommand(input, version, stamp, response);
      this.database.exec('COMMIT');
      return { ...response, replayed: false };
    }

    const status = resolution.decision === 'reject' ? 'rejected' : 'archived';
    this.database.prepare(`
      UPDATE conflict_drafts SET status=?, resolved_stamp=?, decision=?, reason=? WHERE id=?
    `).run(status, stamp, resolution.decision, resolution.reason, draftRow.id);
    const updatedRow = this.database.prepare('SELECT * FROM conflict_drafts WHERE id=?').get(draftRow.id);
    const draftView = this.draftView(updatedRow, row);
    const parcel = summary(current, row.version);
    const response = { route: status, parcel, draft: draftView, stamp };
    this.logCommand(input, row.version, stamp, response);
    this.database.exec('COMMIT');
    return { ...response, replayed: false };
  }

  execute(command) {
    const input = validateCommand(command);
    const fingerprint = digest(input);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.database.prepare('SELECT digest,response FROM journal WHERE request=?').get(input.request);
      if (prior) {
        conflict(prior.digest === fingerprint, 'REQUEST_REUSED', '请求号已被另一项操作使用');
        this.database.exec('COMMIT');
        return { ...JSON.parse(prior.response), replayed: true };
      }

      const row = this.versioned(input.parcel);
      if (input.action === 'syncScan') return this.syncScan(input, row);
      if (input.action === 'resolveConflict') return this.resolveConflict(input, row);

      if (input.action === 'register') {
        conflict(!row && input.version === 0, 'ALREADY_REGISTERED', '货箱已存在或登记版本有误');
      } else {
        if (!row) throw notFound('货箱');
        conflict(input.version === row.version, 'STALE_VERSION', '操作前请刷新当前货箱',
          { currentVersion: row.version });
        const current = JSON.parse(row.json);
        if (input.action === 'allocate' || input.action === 'dispatch') {
          const blocker = blockingDraft(this.openDraftsFor(input.parcel), current);
          conflict(!blocker, 'CONFLICT_DRAFT_OPEN',
            '该箱挂有同封签未结冲突实扫草案，仓内复核办结前装载岗不得新建预留或确认交接',
            { draftId: blocker?.id ?? null });
        }
      }

      const stamp = this.clock().toISOString();
      const next = this.decide(row ? JSON.parse(row.json) : null, input, stamp);
      const version = (row?.version ?? 0) + 1;
      const record = this.saveParcel(next, version);

      if (input.action === 'dispatch') this.saveReceipt(next);
      const response = { parcel: record, stamp };
      this.logCommand(input, version, stamp, response);
      this.database.exec('COMMIT');
      return { ...response, replayed: false };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  saveReceipt(parcel) {
    const receipt = frozenHandoff(parcel);
    const exists = this.database.prepare('SELECT parcel FROM receipts WHERE receipt=?').get(receipt.receipt);
    conflict(!exists, 'RECEIPT_REUSED', '此承运回执已用于另一货箱');
    this.database.prepare('INSERT INTO receipts(receipt,parcel,flight,json) VALUES (?,?,?,?)')
      .run(receipt.receipt, parcel.id, receipt.flight, JSON.stringify(receipt));
  }

  page(options = {}) {
    const { waiting = '', after = '', epoch = undefined, limit = 12 } = options;
    integer(limit, '每页容量', 1, 25);
    if (after) code(after, '翻页位置');
    if (waiting) choice(waiting, '待办范围',
      ['scan', 'discrepancy', 'customs', 'security', 'ramp', 'allocated', 'dispatched']);
    this.database.exec('BEGIN');
    try {
      const current = this.epoch();
      conflict(!after || epoch === current, 'PAGE_CHANGED', '工作队列有变化，请返回第一页', { current });
      const sql = waiting
        ? 'SELECT id,version,json FROM parcels WHERE waiting=? AND id>? ORDER BY id LIMIT ?'
        : 'SELECT id,version,json FROM parcels WHERE id>? ORDER BY id LIMIT ?';
      const args = waiting ? [waiting, after, limit + 1] : [after, limit + 1];
      const rows = this.database.prepare(sql).all(...args);
      const records = rows.slice(0, limit).map(row => summary(JSON.parse(row.json), row.version));
      const counts = this.database.prepare('SELECT waiting,COUNT(*) quantity FROM parcels GROUP BY waiting')
        .all().map(row => ({ ...row }));
      this.database.exec('COMMIT');
      return { epoch: current, next: rows.length > limit ? records.at(-1).id : null, records, counts };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  detail(id) {
    const row = this.versioned(code(id, '货箱'));
    if (!row) throw notFound('货箱');
    const parcel = JSON.parse(row.json);
    return {
      ...parcel, version: row.version, readiness: readiness(parcel),
      drafts: this.draftRows(id).map(draftRow => this.draftView(draftRow, row))
    };
  }

  history(id, before = Number.MAX_SAFE_INTEGER) {
    this.detail(id);
    integer(before, '历史位置', 1, Number.MAX_SAFE_INTEGER);
    const rows = this.database.prepare(`
      SELECT seq,version,role,action,stamp FROM journal
      WHERE parcel=? AND seq<? ORDER BY seq DESC LIMIT 16
    `).all(id, before).map(row => ({ ...row }));
    const events = rows.slice(0, 15);
    return { events, next: rows.length > 15 ? events.at(-1).seq : null };
  }

  historyFact(id, sequence) {
    this.detail(id);
    integer(sequence, '操作序号', 1, Number.MAX_SAFE_INTEGER);
    const event = this.database.prepare(`
      SELECT j.seq,j.role,j.action,j.stamp,j.version,j.response,f.input
      FROM journal j JOIN event_facts f ON f.seq=j.seq WHERE j.parcel=? AND j.seq=?
    `).get(id, sequence);
    if (!event) throw notFound('操作依据');
    const { input, response, ...metadata } = event;
    return { ...metadata, evidence: JSON.parse(input), result: JSON.parse(response).parcel ?? null };
  }

  flights() {
    return flightCatalog.map(flight => ({ ...flight, ...flightUsage(this.flightParcels(flight.id)) }));
  }

  receipt(rawId) {
    const id = code(rawId, '承运回执');
    const row = this.database.prepare('SELECT json FROM receipts WHERE receipt=?').get(id);
    if (!row) throw notFound('承运回执');
    return JSON.parse(row.json);
  }

  manifest(id, { after = '', cutoff, limit = 16 } = {}) {
    const flight = flightCatalog.find(candidate => candidate.id === code(id, '航班'));
    if (!flight) throw notFound('航班');
    if (after) {
      code(after, '交接单位置');
      requireFact(cutoff !== undefined, 'MANIFEST_TOKEN', '翻页须使用原单据清单截点');
    }
    integer(limit, '每页容量', 1, 25);
    const latest = this.manifestCutoff();
    const snapshot = cutoff === undefined ? latest : integer(cutoff, '清单截点', 0, latest);
    const rows = this.database.prepare(`
      SELECT receipt,parcel,json FROM receipts
      WHERE flight=? AND receipt>? AND rowid<=?
      ORDER BY receipt LIMIT ?
    `).all(flight.id, after, snapshot, limit + 1);
    const records = rows.slice(0, limit).map(record => {
      const data = JSON.parse(record.json);
      return {
        receipt: record.receipt,
        parcel: record.parcel,
        grams: data.grams,
        occurredAt: data.occurredAt,
        handling: data.handling
      };
    });
    return { flight: flight.id, cutoff: snapshot, records, next: rows.length > limit ? records.at(-1).receipt : null };
  }

  manifestCutoff() {
    return this.database.prepare('SELECT COALESCE(MAX(rowid),0) checkpoint FROM receipts').get().checkpoint;
  }
}
