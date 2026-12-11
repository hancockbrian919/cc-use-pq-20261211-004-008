import { code, integer, object, choice, text, requireFact, conflict } from './terms.js';

// 冲突草案的四种现场分类。分类只依据草案采集时快照与货箱当前状态，
// 不修改任何业务数据；复核接口据此决定允许的办结方式。
export const draftKinds = Object.freeze({
  SAME_SEAL_OPEN: 'same-seal-open',
  SAME_SEAL_RESERVED: 'same-seal-reserved',
  SEAL_SUPERSEDED: 'seal-superseded',
  DISPATCHED: 'dispatched'
});

export function classifyDraft(draft, parcel) {
  if (draft.status && draft.status !== 'open') return 'resolved';
  if (parcel.stage === 'dispatched') return draftKinds.DISPATCHED;
  if (draft.baseSeal !== parcel.seal) return draftKinds.SEAL_SUPERSEDED;
  if (parcel.stage === 'allocated') return draftKinds.SAME_SEAL_RESERVED;
  return draftKinds.SAME_SEAL_OPEN;
}

// 同封签的未决草案会阻塞装载岗的新建预留与确认交接。
export function blockingDraft(drafts, parcel) {
  return drafts.find(draft => draft.status === 'open' && draft.baseSeal === parcel.seal) ?? null;
}

// 离线采集载荷与实扫命令同构，但 counts 只需自洽：采集时的清单版本由
// baseVersion/baseSeal 与 event_facts 留痕，服务端不要求它仍能映射到现行清单。
export function validateCapture(data) {
  object(data, '离线实扫采集', ['seal', 'grams', 'counts']);
  const seal = code(data.seal, '采集封签');
  const grams = integer(data.grams, '采集实测总克重', 1, 1000000);
  requireFact(Array.isArray(data.counts) && data.counts.length <= 24,
    'INVALID_COUNTS', '实扫件数需要明细数组');
  const seen = new Set();
  const counts = data.counts.map(entry => {
    object(entry, '实扫明细', ['id', 'units']);
    const id = code(entry.id, '实扫清单号');
    requireFact(!seen.has(id), 'DUPLICATE_SCAN', '同一采集内清单号不得重复', { id });
    seen.add(id);
    return { id, units: integer(entry.units, '实扫件数', 0, 9999) };
  });
  return { seal, grams, counts };
}

export function validateResolution(data) {
  object(data, '冲突复核', ['draft', 'decision', 'reason']);
  const draft = code(data.draft, '冲突草案号');
  const decision = choice(data.decision, '复核决定', ['accept', 'reject', 'archive']);
  const reason = text(data.reason, '复核依据', 200);
  return { draft, decision, reason };
}

export function assertDecisionAllowed(decision, kind, stage) {
  if (decision === 'accept') {
    conflict(kind === draftKinds.SAME_SEAL_OPEN || kind === draftKinds.SAME_SEAL_RESERVED,
      'DRAFT_NOT_ACCEPTABLE', '采集封签已落后于当前封签或货箱已交接，该草案只能核销归档', { kind });
    conflict(stage === 'open', 'PARCEL_LOCKED',
      '采信冲突草案前须先由装载岗解除预留；已交接货物不可改动', { stage });
  } else if (decision === 'reject') {
    conflict(kind === draftKinds.SAME_SEAL_OPEN || kind === draftKinds.SAME_SEAL_RESERVED,
      'DRAFT_ARCHIVE_ONLY', '封签已更正或货箱已交接的草案不能驳回，只能作历史差异核销归档', { kind });
  } else {
    conflict(kind === draftKinds.SEAL_SUPERSEDED || kind === draftKinds.DISPATCHED,
      'DRAFT_ARCHIVE_ONLY', '同封签未决草案应采信或驳回，不能直接核销', { kind });
  }
}
