import { createHash } from 'node:crypto';
import type { HashedTombstone } from '../commerce/erased-identifier.service';

/**
 * One erasure, as the external erasure ledger records it. Deliberately holds no personal data: internal ids (workspace,
 * integration, canonical customer), the Shopify shop id (merchant data), and keyed hashes of identifiers (useless
 * without ERASURE_HMAC_SECRET, which is kept separately).
 *
 * - `person_erasure`: merchant-requested erasure of one canonical customer (CustomerErasureService). Replay re-runs it.
 * - `shop_redact`: Shopify `shop/redact` for one connection (IntegrationService.eraseIntegrationForShopRedact).
 * - `customers_redact`: Shopify `customers/redact`; the customer id and order ids are kept only as keyed hashes.
 * - `tombstones`: the block-list rows an erasure wrote, appended after it committed (`forEventId`). Replay restores
 *   them so a restored database also blocks re-import of the erased identifiers.
 * - `integration_revocation`: a connection was disconnected (merchant disconnect, Shopify app/uninstalled) and its
 *   credentials cleared. Replay clears them again in a restored copy.
 * - `membership_revocation`: a member was removed or their role changed. The user id is stored only as a keyed hash.
 *   Replay removes the membership, or sets `toRole` only where the restored role is still `fromRole`.
 * - `ai_credential_revocation`: a workspace's own AI provider key (BYOK) was retired: `revoked` (deleted) or
 *   `replaced` (overwritten by a new key, same row id, version + 1). `version` is the retired row's version. Replay
 *   deletes the restored row only when it is that same row (id) of that workspace at that version or older, so a
 *   newer key saved after the retirement is never touched. Unlike the other revocations it is fail-closed and is
 *   replayed unless a `revocation_aborted` record says it rolled back (ErasureLedgerService.runRetirement).
 * - `revocation_aborted`: the operation of intent `forEventId` is known not to have committed. Replay skips that intent.
 *
 * Erasure kinds are replayed whenever unapplied (the request was legitimate and must happen). Revocation kinds are
 * replayed only when the ledger also holds a confirmation that they committed: a revocation that failed (and was
 * reported as failed) must not be applied later over newer state.
 */
export type ErasureLedgerBody =
  | { kind: 'person_erasure'; workspaceId: string; canonicalCustomerId: string }
  | { kind: 'shop_redact'; workspaceId: string; integrationId: string; shopId: string | null }
  | { kind: 'customers_redact'; workspaceId: string; integrationId: string; tombstones: HashedTombstone[] }
  | { kind: 'tombstones'; workspaceId: string; forEventId: string; tombstones: HashedTombstone[] }
  | { kind: 'integration_revocation'; workspaceId: string; integrationId: string }
  | {
      kind: 'membership_revocation';
      workspaceId: string;
      subjectHmac: string;
      /**
       * Id of the ERASURE_HMAC_SECRET that made `subjectHmac` (16 hex). Always written; absent only on entries recorded
       * before it existed, which replay accepts only when the current secret matches a member (proof of the same key).
       */
      keyId?: string;
      action: 'removed' | 'role_changed';
      /** null for a removal; the role before the change for `role_changed`. */
      fromRole: string | null;
      toRole: string | null;
    }
  | { kind: 'ai_credential_revocation'; workspaceId: string; credentialId: string; version: number; action: 'revoked' | 'replaced' }
  | { kind: 'revocation_aborted'; workspaceId: string; forEventId: string };

export const ERASURE_KINDS: readonly ErasureLedgerKind[] = ['person_erasure', 'shop_redact', 'customers_redact', 'tombstones'];
export const REVOCATION_KINDS: readonly ErasureLedgerKind[] = [
  'integration_revocation',
  'membership_revocation',
  'ai_credential_revocation',
];

export type ErasureLedgerKind = ErasureLedgerBody['kind'];

export interface ErasureLedgerEntry {
  /** Caller-chosen and stable across retries (e.g. `shopify-compliance:<webhook id>`): appending it again is a no-op. */
  eventId: string;
  /** ISO-8601 UTC. */
  recordedAt: string;
  body: ErasureLedgerBody;
}

export interface StoredErasureLedgerEntry extends ErasureLedgerEntry {
  /** 1, 2, 3, … with no gaps. */
  seq: number;
  /** `entryHash` of the previous entry; GENESIS_HASH for seq 1. */
  prevHash: string;
  entryHash: string;
}

export const GENESIS_HASH = '0'.repeat(64);
const EVENT_ID = /^[A-Za-z0-9:._-]{1,200}$/;
const ROLE = /^[a-z_]{1,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** JSON with object keys sorted at every level, so equal entries always hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function entryHash(prevHash: string, entry: ErasureLedgerEntry): string {
  const content = canonicalJson({ eventId: entry.eventId, recordedAt: entry.recordedAt, body: entry.body });
  return createHash('sha256').update(`${prevHash}\n${content}`).digest('hex');
}

/** Same event, same content (an idempotent re-append must not silently change what was recorded). */
export function sameEntry(a: ErasureLedgerEntry, b: ErasureLedgerEntry): boolean {
  return canonicalJson({ eventId: a.eventId, body: a.body }) === canonicalJson({ eventId: b.eventId, body: b.body });
}

/** Rejects malformed entries before they reach the ledger: everything replay later trusts is checked here. */
export function validateEntry(entry: ErasureLedgerEntry): void {
  const fail = (why: string): never => {
    throw new Error(`Invalid erasure-ledger entry: ${why}`);
  };
  if (!EVENT_ID.test(entry.eventId)) fail('eventId');
  if (Number.isNaN(Date.parse(entry.recordedAt))) fail('recordedAt');
  const body = entry.body;
  if (!UUID.test(body.workspaceId)) fail('workspaceId');
  switch (body.kind) {
    case 'person_erasure':
      if (!UUID.test(body.canonicalCustomerId)) fail('canonicalCustomerId');
      break;
    case 'shop_redact':
      if (!UUID.test(body.integrationId)) fail('integrationId');
      break;
    case 'customers_redact':
      if (!UUID.test(body.integrationId)) fail('integrationId');
      checkTombstones(body.tombstones, fail);
      break;
    case 'tombstones':
      if (!EVENT_ID.test(body.forEventId)) fail('forEventId');
      checkTombstones(body.tombstones, fail);
      break;
    case 'integration_revocation':
      if (!UUID.test(body.integrationId)) fail('integrationId');
      break;
    case 'membership_revocation':
      if (!/^[0-9a-f]{64}$/.test(body.subjectHmac)) fail('subjectHmac');
      if (body.keyId !== undefined && !/^[0-9a-f]{16}$/.test(body.keyId)) fail('keyId');
      if (body.action !== 'removed' && body.action !== 'role_changed') fail('action');
      if (body.action === 'removed' ? body.fromRole !== null || body.toRole !== null : !ROLE.test(body.fromRole ?? '') || !ROLE.test(body.toRole ?? '')) {
        fail('role');
      }
      break;
    case 'ai_credential_revocation':
      if (!UUID.test(body.credentialId)) fail('credentialId');
      if (!Number.isSafeInteger(body.version) || body.version < 1) fail('version');
      if (body.action !== 'revoked' && body.action !== 'replaced') fail('action');
      break;
    case 'revocation_aborted':
      if (!EVENT_ID.test(body.forEventId)) fail('forEventId');
      break;
    default:
      fail('kind');
  }
}

function checkTombstones(tombstones: HashedTombstone[], fail: (why: string) => never): void {
  if (!Array.isArray(tombstones)) fail('tombstones');
  for (const tombstone of tombstones) {
    if (!['email', 'source', 'order'].includes(tombstone.kind)) fail('tombstone kind');
    if (!/^[0-9a-f]{64}$/.test(tombstone.valueHmac)) fail('tombstone valueHmac');
    if (!/^[0-9a-f]{16}$/.test(tombstone.keyId)) fail('tombstone keyId');
  }
}

export type ChainProblem =
  | { seq: number; problem: 'seq_gap' }
  | { seq: number; problem: 'prev_hash_mismatch' }
  | { seq: number; problem: 'entry_hash_mismatch' };

/**
 * Checks the hash chain of a full read (seq 1..n). Detects edited, removed or reordered entries in the middle; a
 * removed TAIL is only detectable against an independently kept head (see `expectedHead`).
 */
export function verifyChain(
  entries: StoredErasureLedgerEntry[],
  expectedHead?: { seq: number; entryHash: string },
): { ok: boolean; problems: ChainProblem[]; head: { seq: number; entryHash: string } | null; headMismatch: boolean } {
  const problems: ChainProblem[] = [];
  let prev = GENESIS_HASH;
  entries.forEach((entry, index) => {
    if (entry.seq !== index + 1) problems.push({ seq: entry.seq, problem: 'seq_gap' });
    if (entry.prevHash !== prev) problems.push({ seq: entry.seq, problem: 'prev_hash_mismatch' });
    if (entryHash(entry.prevHash, entry) !== entry.entryHash) problems.push({ seq: entry.seq, problem: 'entry_hash_mismatch' });
    prev = entry.entryHash;
  });
  const last = entries.at(-1);
  const head = last ? { seq: last.seq, entryHash: last.entryHash } : null;
  // The expected head must still be in the chain, unchanged: fewer entries (a cut tail) or a different hash fails.
  const headMismatch =
    expectedHead !== undefined && entries[expectedHead.seq - 1]?.entryHash !== expectedHead.entryHash;
  return { ok: problems.length === 0 && !headMismatch, problems, head, headMismatch };
}
