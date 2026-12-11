import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { demoData } from '../station/sample.js';
import { fixture, refuses } from './workflow.js';

const canonicalCounts = () => ([
  { id: 'LIST-1', units: 2 },
  { id: 'LIST-2', units: 1 }
]);
const capture = (over = {}) => ({
  seal: 'SEAL-1', grams: 2100, counts: canonicalCounts(), ...over
});

function resolveCommand(op, id, draft, decision, reason, version, request) {
  return op.command(id, 'resolveConflict', { draft, decision, reason }, { version, request });
}

test('untouched parcel syncScan posts the capture directly and replay returns the same result', context => {
  const { box, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-DIRECT');
  const cmd = command('BOX-DIRECT', 'syncScan', capture(), { version: 1, request: 'SYNC-DIRECT-1' });
  const first = ledger.execute(cmd);
  assert.equal(first.route, 'posted');
  assert.equal(first.replayed, false);
  assert.equal(first.parcel.waiting, 'customs');
  assert.equal(first.parcel.version, 2);
  const current = ledger.detail('BOX-DIRECT');
  assert.equal(current.scan.seal, 'SEAL-1');
  assert.equal(current.scan.generation, 1);
  assert.deepEqual(current.scan.counts, canonicalCounts());
  const replay = ledger.execute(cmd);
  assert.deepEqual(replay, { ...first, replayed: true });
  const events = ledger.history('BOX-DIRECT').events;
  assert.equal(events[0].action, 'syncScan');
  const fact = ledger.historyFact('BOX-DIRECT', events[0].seq);
  assert.equal(fact.evidence.grams, 2100);
  assert.equal(fact.result.waiting, 'customs');
});

test('seal revision routes the stale capture to a seal-superseded draft that only archives', context => {
  const { box, submit, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-REV');
  const revised = demoData();
  revised.seal = 'SEAL-NEW';
  submit('BOX-REV', 'revise', { ...revised, reason: '前台更正申报' });
  const sync = ledger.execute(command('BOX-REV', 'syncScan', capture({ seal: 'SEAL-1' }),
    { version: 1, request: 'SYNC-REV-1' }));
  assert.equal(sync.route, 'draft');
  assert.match(sync.draft.id, /^CFD-\d{6}$/);
  assert.equal(sync.draft.kind, 'seal-superseded');
  assert.equal(sync.draft.seal, 'SEAL-1');
  assert.equal(sync.draft.currentSeal, 'SEAL-NEW');
  assert.equal(ledger.detail('BOX-REV').scan, null);
  assert.equal(ledger.conflicts().drafts[0].id, sync.draft.id);

  refuses(() => ledger.execute(resolveCommand(
    { command }, 'BOX-REV', sync.draft.id, 'accept', '想采信', 2, 'RES-REV-A')),
    'DRAFT_NOT_ACCEPTABLE');
  refuses(() => ledger.execute(resolveCommand(
    { command }, 'BOX-REV', sync.draft.id, 'reject', '想驳回', 2, 'RES-REV-R')),
    'DRAFT_ARCHIVE_ONLY');
  const archived = ledger.execute(resolveCommand(
    { command }, 'BOX-REV', sync.draft.id, 'archive', '旧封签观察随更正核销', 2, 'RES-REV-X'));
  assert.equal(archived.route, 'archived');
  assert.equal(ledger.detail('BOX-REV').revision, 2);
  assert.equal(ledger.detail('BOX-REV').scan, null);
  refuses(() => ledger.execute(resolveCommand(
    { command }, 'BOX-REV', sync.draft.id, 'archive', '重复办结', 2, 'RES-REV-X2')),
    'DRAFT_RESOLVED');
  const actions = ledger.history('BOX-REV').events.map(event => event.action);
  assert.deepEqual(actions, ['resolveConflict', 'syncScan', 'revise', 'register']);
  const syncEvent = ledger.history('BOX-REV').events.find(event => event.action === 'syncScan');
  const syncFact = ledger.historyFact('BOX-REV', syncEvent.seq);
  assert.equal(syncFact.result, null); // 草案分流事件不产生新的货箱摘要
  assert.equal(syncFact.evidence.seal, 'SEAL-1');
  assert.equal(syncFact.evidence.grams, 2100);
  assert.deepEqual(syncFact.evidence.counts, canonicalCounts());
  const resolutionFact = ledger.historyFact('BOX-REV', ledger.history('BOX-REV').events[0].seq);
  assert.equal(resolutionFact.evidence.decision, 'archive');
  assert.equal(resolutionFact.evidence.reason, '旧封签观察随更正核销');
});

test('same-seal open draft blocks loading and rejection preserves the cleared observations', context => {
  const { box, scan, decide, inspect, reserve, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-KEEP');
  scan('BOX-KEEP', 2100);
  decide('BOX-KEEP', 'LIST-1');
  decide('BOX-KEEP', 'LIST-2');
  inspect('BOX-KEEP');
  const sync = ledger.execute(command('BOX-KEEP', 'syncScan', capture({ grams: 2180 }),
    { version: 1, request: 'SYNC-KEEP-1' }));
  assert.equal(sync.draft.kind, 'same-seal-open');
  refuses(() => reserve('BOX-KEEP'), 'CONFLICT_DRAFT_OPEN', { draftId: sync.draft.id });

  const rejected = ledger.execute(resolveCommand(
    { command }, 'BOX-KEEP', sync.draft.id, 'reject', '两份观察一致，维持前台已审实扫', 5, 'RES-KEEP-R'));
  assert.equal(rejected.route, 'rejected');
  const current = ledger.detail('BOX-KEEP');
  assert.equal(current.scan.grams, 2100);
  assert.equal(current.inspection.outcome, 'pass');
  assert.deepEqual(Object.values(current.decisions).map(item => item.outcome), ['pass', 'pass']);
  reserve('BOX-KEEP');
  assert.equal(ledger.detail('BOX-KEEP').stage, 'allocated');
});

test('accepting a same-seal reserved draft requires release and then resets old clearances', context => {
  const { box, scan, decide, inspect, reserve, submit, handOver, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-PEER');
  scan('BOX-PEER', 2100);
  decide('BOX-PEER', 'LIST-1');
  decide('BOX-PEER', 'LIST-2');
  inspect('BOX-PEER');
  reserve('BOX-PEER', 'ZX-610');
  const sync = ledger.execute(command('BOX-PEER', 'syncScan', capture({ grams: 2160 }),
    { version: 1, request: 'SYNC-PEER-1' }));
  assert.equal(sync.draft.kind, 'same-seal-reserved');
  refuses(() => ledger.execute(resolveCommand(
    { command }, 'BOX-PEER', sync.draft.id, 'accept', '采信巷道观察', 6, 'RES-PEER-A')),
    'PARCEL_LOCKED', { stage: 'allocated' });
  submit('BOX-PEER', 'release', { reason: '冲突复核需要解除预留' });
  const accepted = ledger.execute(resolveCommand(
    { command }, 'BOX-PEER', sync.draft.id, 'accept', '复核采信 2160g 现场实扫', 7, 'RES-PEER-B'));
  assert.equal(accepted.route, 'accepted');
  const current = ledger.detail('BOX-PEER');
  assert.equal(current.stage, 'open');
  assert.equal(current.scan.grams, 2160);
  assert.equal(current.scan.generation, 2);
  assert.deepEqual(current.decisions, {});
  assert.equal(current.inspection, null);

  // 按规矩重新查验安检后才可再次预留交接，回执冻结草案采信后的观察。
  decide('BOX-PEER', 'LIST-1');
  decide('BOX-PEER', 'LIST-2');
  inspect('BOX-PEER', 'xray');
  reserve('BOX-PEER', 'ZX-610');
  handOver('BOX-PEER', 'RCPT-PEER-1');
  const receipt = ledger.receipt('RCPT-PEER-1');
  assert.equal(receipt.grams, 2160);
  assert.equal(receipt.scan.grams, 2160);
  assert.equal(receipt.lines[0].checked.scan, 2);
  assert.equal(ledger.conflicts({ status: 'open' }).drafts.length, 0);
});

test('dispatched parcel draft is archive-only and the frozen receipt never changes', context => {
  const { prepare, reserve, handOver, command, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-OUT');
  reserve('BOX-OUT');
  handOver('BOX-OUT', 'RCPT-OUT-1');
  const before = JSON.stringify(ledger.receipt('RCPT-OUT-1'));
  const sync = ledger.execute(command('BOX-OUT', 'syncScan', capture(),
    { version: 1, request: 'SYNC-OUT-1' }));
  assert.equal(sync.draft.kind, 'dispatched');
  refuses(() => ledger.execute(resolveCommand(
    { command }, 'BOX-OUT', sync.draft.id, 'accept', '试图采信', 7, 'RES-OUT-A')),
    'DRAFT_NOT_ACCEPTABLE');
  ledger.execute(resolveCommand(
    { command }, 'BOX-OUT', sync.draft.id, 'archive', '已出港，旧观察仅作差异核销', 7, 'RES-OUT-X'));
  assert.equal(JSON.stringify(ledger.receipt('RCPT-OUT-1')), before);
  assert.equal(ledger.detail('BOX-OUT').stage, 'dispatched');
  assert.throws(() => ledger.execute(resolveCommand(
    { command }, 'BOX-OUT', 'CFD-999999', 'archive', '不存在', 7, 'RES-OUT-NO')),
    error => error.status === 404);
});

test('resolve version conflicts and malformed capture are rejected without partial writes', context => {
  const { box, submit, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-VER');
  const revised = demoData();
  revised.seal = 'SEAL-2';
  submit('BOX-VER', 'revise', { ...revised, reason: '前台更正' });
  const sync = ledger.execute(command('BOX-VER', 'syncScan', capture({ seal: 'SEAL-1' }),
    { version: 1, request: 'SYNC-VER-1' }));
  assert.equal(sync.route, 'draft');
  // 货箱已推进到 v2，用过期版本号复核 → STALE，且不产生办结。
  const stale = command('BOX-VER', 'resolveConflict',
    { draft: sync.draft.id, decision: 'reject', reason: '依据' },
    { version: 99, request: 'RES-VER-S' });
  refuses(() => ledger.execute(stale), 'STALE_VERSION', { currentVersion: 2 });
  refuses(() => ledger.execute(command('BOX-VER', 'syncScan',
    { seal: 'SEAL-1', grams: 1, counts: [{ id: 'NOPE', units: 1 }, { id: 'NOPE', units: 2 }] },
    { version: 1, request: 'SYNC-VER-BAD' })), 'DUPLICATE_SCAN');
  assert.equal(ledger.conflicts().drafts.length, 1);
  assert.equal(ledger.epoch(), 3); // register + revise + draft sync only
});

test('conflict drafts survive ledger reopen and remain traceable', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'freight-conflict-'));
  const path = join(directory, 'data.sqlite');
  const opened = [];
  context.after(async () => {
    for (const connection of opened) connection.close();
    await rm(directory, { recursive: true, force: true });
  });
  const first = fixture(path);
  opened.push(first.ledger);
  first.box('BOX-PERSIST');
  const revised = demoData();
  revised.seal = 'SEAL-2';
  first.submit('BOX-PERSIST', 'revise', { ...revised, reason: '更正' });
  const sync = first.ledger.execute(first.command('BOX-PERSIST', 'syncScan', capture(),
    { version: 1, request: 'SYNC-PERSIST-1' }));
  first.ledger.close();
  opened.pop();

  const reopened = new Ledger(path);
  opened.push(reopened);
  const listed = reopened.conflicts();
  assert.equal(listed.drafts.length, 1);
  assert.equal(listed.drafts[0].id, sync.draft.id);
  assert.equal(listed.drafts[0].kind, 'seal-superseded');
  const result = reopened.execute({
    request: 'RES-PERSIST-X', parcel: 'BOX-PERSIST', version: 2, role: 'warehouse',
    action: 'resolveConflict',
    data: { draft: sync.draft.id, decision: 'archive', reason: '重开后核销' }
  });
  assert.equal(result.route, 'archived');
});

test('conflict and sync commands are available over HTTP with idempotent replay', async context => {
  const assets = await mkdtemp(join(tmpdir(), 'freight-conflict-http-'));
  const data = fixture();
  const server = gateway(data.ledger, assets);
  context.after(async () => {
    if (server.listening) {
      const shutdown = once(server, 'close');
      server.close();
      await shutdown;
    }
    data.ledger.close();
    await rm(assets, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = async (path, value, status = 201) => {
    const response = await fetch(origin + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value)
    });
    assert.equal(response.status, status);
    return response.json();
  };
  data.box('BOX-HTTP');
  const envelope = data.command('BOX-HTTP', 'syncScan', capture(), { version: 1, request: 'HTTP-SYNC-1' });
  const first = await post('/api/commands', envelope);
  assert.equal(first.route, 'posted');
  const replayResponse = await fetch(origin + '/api/commands', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope)
  });
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json();
  assert.equal(replay.replayed, true);
  const conflicts = await (await fetch(origin + '/api/conflicts')).json();
  assert.deepEqual(conflicts.drafts, []);
  const badMethod = await fetch(origin + '/api/conflicts', { method: 'POST' });
  assert.equal(badMethod.status, 405);
});
