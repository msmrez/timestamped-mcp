"""Builds receipts.json from the Timestamped API's own code (loaded by path, read-only), cross-checked with its verifier.

Usage: python3 -I -B test/fixtures/gen_receipts.py <timestamped-api checkout> > test/fixtures/receipts.json
"""
import hashlib, importlib.util, json, sys
API = sys.argv[1]  # path to a checkout of the Timestamped API
def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
ar = load(f"{API}/app/services/agent_records.py", "ar")
tv = load(f"{API}/verifier/timestamped_verify.py", "tv")
H = hashlib.sha256
NONCE, FILE = "11" * 32, "aa" * 32

def receipt(nonce=NONCE, file_hash=FILE, meta=None, salt=None, commitment=None, stream=None, seq=0, prev=None, method="single", merkle=None, txid=None):
    metadata = None
    if meta is not None:
        raw = ar.canonical_metadata(meta)
        commitment = ar.metadata_commitment(salt, raw)
        metadata = {"json": raw.decode("utf-8"), "salt": salt.hex()}
    rec = dict(nonce=nonce, file_hash=file_hash, metadata_commitment=commitment, stream_id=stream, sequence=seq, prev_digest=prev)
    return ar.build_receipt(**rec, digest=ar.record_digest(**rec), method=method, txid=txid, merkle=merkle, metadata=metadata)

out = {}
out["single_plain"] = receipt(txid="b" * 64)
out["single_stream_commitment_only"] = receipt(commitment="22" * 32, stream="s1", seq=2, prev="33" * 32)
out["single_metadata_golden"] = receipt(meta={"b": 1, "a": "é", "n": {"z": None}}, salt=bytes(range(32)))
# JS would re-serialise this differently (1.0 -> 1, key order, U+2028): the commitment covers the exact Python bytes.
out["single_metadata_tricky"] = receipt(file_hash=H(b"hello").hexdigest(), meta={"zeta": 1.0, "note": "café ☕ \U0001F600", "sep": " ", "agent_id": "a1"}, salt=bytes([7]) * 32, stream="agent-7", seq=1)
# A Merkle batch of 5 records; record 2 has metadata and is in a stream.
recs = [receipt(nonce=f"{i + 1:064x}", file_hash=H(bytes([i])).hexdigest()) for i in range(5)]
recs[2] = receipt(nonce=f"{3:064x}", file_hash=H(bytes([2])).hexdigest(), meta={"action": "accept_quote", "counterparty": "acme"}, salt=bytes([9]) * 32)
digests = [r["digest"] for r in recs]
root, paths = ar.merkle_root(digests), ar.all_audit_paths(digests)
for i, r in enumerate(recs):
    r["anchor"] = {"method": "merkle", "txid": "c" * 64, "merkle": {"index": i, "size": 5, "path": paths[i], "root": root}}
out["merkle_batch_of_5"] = recs
d5 = [H(bytes([i])).hexdigest() for i in range(5)]
out["root5"] = {"digests": d5, "root": ar.merkle_root(d5), "paths": [ar.audit_path(i, d5) for i in range(5)]}
d7 = [H(bytes([i])).hexdigest() for i in range(7)]
out["paths7"] = {"digests": d7, "root": ar.merkle_root(d7), "paths": [ar.audit_path(i, d7) for i in range(7)]}

# Cross-check every receipt with the reference verifier.
for name, v in out.items():
    if name in ("root5", "paths7"): continue
    for rc in (v if isinstance(v, list) else [v]):
        checks, anchored = tv.check_receipt(rc)
        assert all(ok for _, ok in checks), (name, checks)
assert out["single_plain"]["digest"] == "f6d24b8619fd02972d7dece59dcf43997570a2de2355224b49caee89a0139f55"
assert out["single_stream_commitment_only"]["digest"] == "3dd17f6a4d94bbb697c98b00993aec894a6b42f4adc60d7a712288d2712246e4"
assert out["single_metadata_golden"]["record"]["metadata_commitment"] == "30b0bbe97c960f3b1b7073f0835d687545558ced3034b5cb2a06a51cd05a4f50"
assert out["root5"]["root"] == "6b313b611b40676b9e1dfd70c4503f2379f88f0f1c2740fb7e1cacc32c113465"
json.dump(out, sys.stdout, indent=2, ensure_ascii=False)
print()
