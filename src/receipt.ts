/**
 * Offline checks of an agent-record receipt: docs/proof-format.md section 10.6 steps 1-2 and the Merkle-path part of step 3 (nothing on-chain).
 * A port of check_receipt / receipt_digest / batch_root in the reference verifier (verifier/timestamped_verify.py
 * of the Timestamped API); the check labels are the verifier's. Nothing here touches the network.
 */
import { createHash } from "node:crypto";

const RECORD_MAGIC = Buffer.from("timestamped.io/record1.0"); // magic + version, section 10.1
const METADATA_DOMAIN = Buffer.from("timestamped.io/metadata/1.0");
const FIELD_DOMAIN = Buffer.from("timestamped.io/metadata-field/1.0");
const FIELDS_DOMAIN = Buffer.from("timestamped.io/metadata-fields/1.0");
const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX = /^(?:[0-9a-fA-F]{2})*$/;

const sha256 = (...parts: Buffer[]): Buffer => createHash("sha256").update(Buffer.concat(parts)).digest();

/** 32 bytes from 64 hex characters; null/undefined is 32 zero bytes. Buffer.from would silently truncate bad hex. */
function hex32(h: unknown): Buffer {
  if (h === null || h === undefined) return Buffer.alloc(32);
  if (typeof h !== "string" || !HEX64.test(h)) throw new Error("expected a 32-byte hash (64 hex characters)");
  return Buffer.from(h, "hex");
}

/** SHA-256 of the record bytes (section 10.1), hex. */
export function recordDigest(record: Record<string, unknown>): string {
  if (record.nonce == null || record.file_hash == null) throw new Error("the record needs a nonce and a file_hash");
  const sidValue = record.stream_id ?? "";
  if (typeof sidValue !== "string") throw new Error("stream_id must be a string or null");
  const sid = Buffer.from(sidValue, "utf8");
  if (sid.length > 64) throw new Error("stream_id is longer than 64 bytes");
  const seqValue = record.sequence ?? 0;
  if (typeof seqValue !== "number" || !Number.isSafeInteger(seqValue) || seqValue < 0) throw new Error("sequence must be a non-negative integer");
  const seq = Buffer.alloc(8);
  seq.writeBigUInt64BE(BigInt(seqValue));
  return sha256(
    RECORD_MAGIC, hex32(record.nonce), hex32(record.file_hash), hex32(record.metadata_commitment),
    Buffer.from([sid.length]), sid, seq, hex32(record.prev_digest),
  ).toString("hex");
}

/** Section 10.2: hashes the exact metadata text the receipt carries, never a re-serialisation. */
export function metadataCommitment(saltHex: string, json: string): string {
  if (typeof saltHex !== "string" || !HEX.test(saltHex)) throw new Error("metadata.salt must be hex");
  if (typeof json !== "string") throw new Error("metadata.json must be a string");
  return sha256(METADATA_DOMAIN, Buffer.from(saltHex, "hex"), Buffer.from(json, "utf8")).toString("hex");
}

/** Section 10.11: the commitment over metadata fields. A field is shown (value and salt) or hidden (only its hash). */
export function fieldsCommitment(fields: unknown): string {
  if (!Array.isArray(fields)) throw new Error("fields must be a list");
  const parts: Buffer[] = [FIELDS_DOMAIN];
  let prev: Buffer | null = null;
  for (const f of fields) {
    if (typeof f !== "object" || f === null || typeof f.name !== "string") throw new Error("every field needs a name");
    const name = Buffer.from(f.name, "utf8");
    if (name.length > 0xffff) throw new Error("a field name is too long");
    if (prev !== null && Buffer.compare(prev, name) >= 0) throw new Error("field names must be unique and in order");
    prev = name;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(name.length);
    let hash: Buffer;
    if ("value" in f === "hash" in f) throw new Error("a field is either shown (value and salt) or hidden (hash)");
    if ("value" in f) {
      if (typeof f.value !== "string") throw new Error("a field value must be JSON text");
      hash = sha256(FIELD_DOMAIN, hex32(f.salt ?? ""), len, name, Buffer.from(f.value, "utf8"));
    } else {
      hash = hex32(f.hash ?? "");
    }
    parts.push(len, name, hash);
  }
  return sha256(...parts).toString("hex");
}

/** Root of an RFC 9162 Merkle tree from one leaf and its audit path (leaf level first), by recursive split. */
export function batchRoot(index: number, size: number, leafHex: string, path: unknown): string {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(size) || index < 0 || index >= size) throw new Error("leaf index out of range");
  if (typeof leafHex !== "string" || !HEX.test(leafHex)) throw new Error("leaf must be hex");
  if (!Array.isArray(path)) throw new Error("the audit path must be a list");
  const leaf = sha256(Buffer.from([0]), Buffer.from(leafHex, "hex"));
  const nodes = path.map(hex32);
  const up = (i: number, n: number, p: Buffer[]): Buffer => {
    if (n === 1) {
      if (p.length) throw new Error("the audit path is too long");
      return leaf;
    }
    if (!p.length) throw new Error("the audit path is too short");
    let k = 1;
    while (k * 2 < n) k *= 2;
    const last = p[p.length - 1];
    const rest = p.slice(0, -1);
    return i < k
      ? sha256(Buffer.from([1]), up(i, k, rest), last)
      : sha256(Buffer.from([1]), last, up(i - k, n - k, rest));
  };
  return up(index, size, nodes).toString("hex");
}

export interface Check { check: string; ok: boolean; reason?: string }

/**
 * Section 10.6 steps 1-2 and the Merkle-path part of step 3. Throws on a receipt that is not a timestamped.io/receipt 1.0 or has
 * an unknown anchor method, as the reference verifier does. `anchored` is the hash the transaction must carry.
 */
export function checkReceipt(receipt: any): { checks: Check[]; anchored: string } {
  if (receipt?.format !== "timestamped.io/receipt" || receipt?.version !== "1.0") throw new Error("not a timestamped.io/receipt 1.0");
  const rec = receipt.record;
  const anchor = receipt.anchor;
  if (typeof rec !== "object" || rec === null || typeof anchor !== "object" || anchor === null) throw new Error("the receipt needs record and anchor objects");
  const checks: Check[] = [];
  const attempt = (check: string, fn: () => boolean) => {
    try {
      checks.push({ check, ok: fn() });
    } catch (e) {
      checks.push({ check, ok: false, reason: (e as Error).message });
    }
  };
  attempt("the record bytes hash to the digest", () => recordDigest(rec) === receipt.digest);
  const meta = receipt.metadata;
  if (meta !== null && meta !== undefined) {
    attempt("the metadata matches the record's commitment", () => metadataCommitment(meta.salt, meta.json) === rec.metadata_commitment);
  }
  const fields = receipt.fields;
  if (fields !== null && fields !== undefined) {
    const hidden = Array.isArray(fields) ? fields.filter((f) => typeof f === "object" && f !== null && !("value" in f)).length : 0;
    const shown = Array.isArray(fields) ? fields.length - hidden : 0;
    attempt(`the metadata fields match the record's commitment (${shown} shown, ${hidden} hidden)`, () => fieldsCommitment(fields) === rec.metadata_commitment);
  }
  if (anchor.method === "merkle") {
    const m = anchor.merkle ?? {};
    attempt(`the digest is leaf ${m.index} of a batch of ${m.size} with this root`, () => batchRoot(m.index, m.size, receipt.digest, m.path) === m.root);
    return { checks, anchored: m.root };
  }
  if (anchor.method === "single") return { checks, anchored: receipt.digest };
  throw new Error(`unknown anchor method ${JSON.stringify(anchor.method)}`);
}
