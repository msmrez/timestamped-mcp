/**
 * The receipt checks must match the Timestamped API byte for byte. Expected values are the pinned golden vectors of
 * timestamped-api tests/test_ar2_records_core.py (GOLDEN_*, Certificate Transparency CT_*), and fixtures/receipts.json
 * was built by that repo's own app/services/agent_records.py and cross-checked with its verifier's check_receipt.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { batchRoot, checkReceipt, fieldsCommitment, metadataCommitment, recordDigest } from "../src/receipt.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/receipts.json", import.meta.url), "utf8"));
const NONCE = "11".repeat(32);
const FILE = "aa".repeat(32);
const GOLDEN_DIGEST_PLAIN = "f6d24b8619fd02972d7dece59dcf43997570a2de2355224b49caee89a0139f55";
const GOLDEN_DIGEST_STREAM = "3dd17f6a4d94bbb697c98b00993aec894a6b42f4adc60d7a712288d2712246e4";
const GOLDEN_METADATA_COMMITMENT = "30b0bbe97c960f3b1b7073f0835d687545558ced3034b5cb2a06a51cd05a4f50";
const GOLDEN_ROOT_5 = "6b313b611b40676b9e1dfd70c4503f2379f88f0f1c2740fb7e1cacc32c113465";

const CT_LEAVES = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"];
const CT_ROOTS = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];
const CT_PATHS: [number, number, string[]][] = [
  [0, 8, ["96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
    "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
    "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4"]],
  [5, 8, ["bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
    "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
    "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7"]],
  [2, 3, ["fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125"]],
  [1, 5, ["6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
    "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
    "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b"]],
];

const clone = (x: unknown) => JSON.parse(JSON.stringify(x));
const allOk = (r: any) => checkReceipt(r).checks.every((c) => c.ok);

describe("golden vectors (timestamped-api tests/test_ar2_records_core.py)", () => {
  it("record digests", () => {
    expect(recordDigest({ nonce: NONCE, file_hash: FILE })).toBe(GOLDEN_DIGEST_PLAIN);
    expect(recordDigest({ nonce: NONCE, file_hash: FILE, metadata_commitment: "22".repeat(32), stream_id: "s1", sequence: 2, prev_digest: "33".repeat(32) }))
      .toBe(GOLDEN_DIGEST_STREAM);
  });

  it("metadata commitment over the exact bytes", () => {
    const salt = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
    expect(metadataCommitment(salt, '{"a":"é","b":1,"n":{"z":null}}')).toBe(GOLDEN_METADATA_COMMITMENT);
    expect(metadataCommitment("00".repeat(32), '{"a":"é","b":1,"n":{"z":null}}')).not.toBe(GOLDEN_METADATA_COMMITMENT);
  });

  it("Merkle root of 5 and every path of 5 and 7 leaves", () => {
    expect(fx.root5.root).toBe(GOLDEN_ROOT_5);
    for (const t of [fx.root5, fx.paths7]) {
      t.digests.forEach((d: string, i: number) => expect(batchRoot(i, t.digests.length, d, t.paths[i])).toBe(t.root));
    }
  });

  it.each(CT_PATHS)("Certificate Transparency audit path: leaf %i of %i", (index, size, path) => {
    expect(batchRoot(index, size, CT_LEAVES[index], path)).toBe(CT_ROOTS[size - 1]);
  });

  it("a wrong index, leaf or path does not reach the root; a bad length throws", () => {
    const { digests: d, paths, root } = fx.paths7;
    const p = paths[3];
    for (const [i, leaf, path] of [[2, d[3], p], [3, d[2], p], [3, d[3], [...p].reverse()]] as const) {
      let r: string | null = null;
      try { r = batchRoot(i, 7, leaf, path); } catch { /* also a rejection */ }
      expect(r).not.toBe(root);
    }
    expect(() => batchRoot(3, 7, d[3], [...p, p[0]])).toThrow(/too long/);
    expect(() => batchRoot(3, 7, d[3], p.slice(0, -1))).toThrow(/too short/);
    expect(() => batchRoot(7, 7, d[3], p)).toThrow(/out of range/);
  });

  it("a leaf cannot pose as an inner node", () => {
    const H = (b: Buffer) => createHash("sha256").update(b).digest();
    const [a, b] = fx.root5.digests.slice(0, 2).map((x: string) => H(Buffer.concat([Buffer.from([0]), Buffer.from(x, "hex")])));
    const inner = H(Buffer.concat([Buffer.from([1]), a, b])).toString("hex");
    expect(batchRoot(0, 1, inner, [])).not.toBe(batchRoot(0, 2, fx.root5.digests[0], [b.toString("hex")]));
  });
});

describe("checkReceipt on receipts built by the API", () => {
  const all = [fx.single_plain, fx.single_stream_commitment_only, fx.single_metadata_golden, fx.single_metadata_tricky, ...fx.merkle_batch_of_5];

  it("every fixture passes, and the anchored hash is the digest (single) or the root (merkle)", () => {
    for (const r of all) expect(allOk(r)).toBe(true);
    expect(checkReceipt(fx.single_plain).anchored).toBe(GOLDEN_DIGEST_PLAIN);
    expect(checkReceipt(fx.merkle_batch_of_5[2]).anchored).toBe(fx.merkle_batch_of_5[0].anchor.merkle.root);
    expect(checkReceipt(fx.merkle_batch_of_5[2]).checks.map((c) => c.check)).toEqual([
      "the record bytes hash to the digest", "the metadata matches the record's commitment", "the digest is leaf 2 of a batch of 5 with this root",
    ]);
  });

  it("hashes metadata.json as given: a JS re-serialisation would not match", () => {
    const r = fx.single_metadata_tricky;
    expect(r.metadata.json).toContain('"zeta":1.0');
    expect(JSON.stringify(JSON.parse(r.metadata.json))).not.toBe(r.metadata.json);
    const reserialised = clone(r);
    reserialised.metadata.json = JSON.stringify(JSON.parse(r.metadata.json));
    expect(allOk(reserialised)).toBe(false);
  });

  it.each([
    ["file_hash", (r: any) => { r.record.file_hash = "bb".repeat(32); }],
    ["nonce", (r: any) => { r.record.nonce = "12".repeat(32); }],
    ["sequence", (r: any) => { r.record.sequence = 3; }],
    ["stream_id", (r: any) => { r.record.stream_id = "s2"; }],
    ["prev_digest", (r: any) => { r.record.prev_digest = "44".repeat(32); }],
    ["digest", (r: any) => { r.digest = "00".repeat(32); }],
  ])("a tampered %s fails the digest check", (_, tamper) => {
    const r = clone(fx.single_stream_commitment_only);
    tamper(r);
    expect(checkReceipt(r).checks[0]).toMatchObject({ check: "the record bytes hash to the digest", ok: false });
  });

  it("tampered metadata, salt or commitment fails the metadata check", () => {
    for (const tamper of [
      (r: any) => { r.metadata.json = r.metadata.json.replace("accept_quote", "reject_quote"); },
      (r: any) => { r.metadata.salt = "00".repeat(32); },
    ]) {
      const r = clone(fx.merkle_batch_of_5[2]);
      tamper(r);
      const byName = Object.fromEntries(checkReceipt(r).checks.map((c) => [c.check, c.ok]));
      expect(byName["the metadata matches the record's commitment"]).toBe(false);
      expect(byName["the record bytes hash to the digest"]).toBe(true);
    }
  });

  it("tampered Merkle index, path or root fails the batch check", () => {
    for (const tamper of [
      (r: any) => { r.anchor.merkle.index = 1; },
      (r: any) => { r.anchor.merkle.path[0] = "00".repeat(32); },
      (r: any) => { r.anchor.merkle.root = "00".repeat(32); },
      (r: any) => { r.anchor.merkle.path.pop(); },
      (r: any) => { r.anchor.merkle.path[0] = "zz"; },
    ]) {
      const r = clone(fx.merkle_batch_of_5[2]);
      tamper(r);
      expect(checkReceipt(r).checks.at(-1)!.ok).toBe(false);
    }
  });

  it("rejects what is not a receipt 1.0, and unknown anchor methods", () => {
    expect(() => checkReceipt({ ...fx.single_plain, version: "2.0" })).toThrow(/receipt 1.0/);
    expect(() => checkReceipt({ ...fx.single_plain, anchor: { method: "other" } })).toThrow(/unknown anchor method/);
  });

  it("malformed hex never passes (Buffer.from would silently truncate it)", () => {
    const r = clone(fx.single_plain);
    r.record.nonce = "11".repeat(31) + "1g";
    expect(checkReceipt(r).checks[0]).toMatchObject({ ok: false, reason: expect.stringContaining("64 hex") });
  });
});

describe("metadata fields (proof-format 10.11), vector from the API and the reference verifier", () => {
  const fields = () => [
    { name: "agent_id", value: '"a-7"', salt: "d1ead57405a68f3a5c2cd32dc178f8df7d8fb2a61f3900018c1c0507752ed07f" },
    { name: "amount", hash: "828d2befafa0bf3a00dc5e3f3a548724745ff6687b4b92a2af44efd8d671d06e" },
    { name: "é", value: '"s3"', salt: "2445a1fe5ea6e3a6a788fcd7694ae2e660a1b57669bd103992c9cea6979eedcd" },
  ];
  const COMMITMENT = "a80460efbb57a0aa985a46be7140d2d71df1a09e15812ed8111b71fe0376d5b0";

  it("shown and hidden fields give the commitment", () => {
    expect(fieldsCommitment(fields())).toBe(COMMITMENT);
  });

  it("a changed value, a changed hash and a changed order do not", () => {
    const a = fields(); a[0].value = '"a-8"';
    expect(fieldsCommitment(a)).not.toBe(COMMITMENT);
    const b = fields(); b[1].hash = "00".repeat(32);
    expect(fieldsCommitment(b)).not.toBe(COMMITMENT);
    expect(() => fieldsCommitment(fields().reverse())).toThrow("in order");
    expect(() => fieldsCommitment([fields()[0], fields()[0]])).toThrow("in order");
  });
});
