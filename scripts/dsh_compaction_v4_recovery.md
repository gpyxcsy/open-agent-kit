# VM135 Tieba compaction v4 — evidence, rollout and idle recovery

## Scope and evidence (2026-12-22, Asia/Shanghai)

No deployment, restart, live model call, live session mutation, log deletion,
commit/push, QQ change, cloud Feishu change, or artifacts-directory change was
performed. Only installed sources and sanitized log metadata were read remotely.
Vendor snapshots are outside the repository, at `F:\FDE\compaction-v4-evidence`.

Installed compaction SHA256:
`6315e14cae5c10fb5e56e09fef21c1c55f777f9d78f178744470327245074271`.
Patched compaction SHA256:
`3100e028247c8e3e8cca493a779a3d449bda4a8ade64287fbddf29cdf48d824b`.
Token meter remains byte-for-byte unchanged:
`447aefdb012210de73dc6292e76fa3cff44cda5d599d68a4cc7f2734f3399542`.

### Confirmed causes

1. `dsh-compaction-basic/lib/index.js` v3 lines 312–318 measure the **whole
   session** for the auxiliary call, although lines 320–332 and 716–724 actually
   send only system + selected prefix + tools + final instruction. The instruction
   costs 135 heuristic tokens. At 18:34:54.627, full measured pressure was 329479:
   `256000 - 329479 - 135 - 256 = -73870`. At 18:35:46.694 it was 339101:
   `256000 - 339101 - 135 - 256 = -83492` (again at 18:35:52.393).
   This refusal takes only 2–16 ms (24 failures, median 3 ms), so it is local
   budget deadlock, not upstream refusal.

   Balanced selected-prefix route tokens / preserved tail at those two times:
   `303683 / 21023`, and `314018 / 20303`. System: 1211 / 1218; tools: 3562.
   Actual selected replay before instruction was therefore 308456 / 318798,
   respectively, **also too large**. Merely subtracting the tail is insufficient;
   safe balanced chunking is necessary for this real session. Selected heuristic
   tokens were 147641 / 151882; provider calibration must not be discarded.
   Current read-only restoration: 339101 tokens, 4947 stored events.

2. All five Tieba sessions recorded `request/context.contextWindow = 256000` on
   gemini/gemini-helium-ais. The effective profile is
   `/var/lib/oak-tieba/dsh/profiles/web/cordis.patch.yml`: model lines 76–85,
   `defaultContextWindow: 256000` line 86 and `defaultMaxTokens: 32768` line 87.
   `/opt/oak-tieba-philosophy/cordis.patch.yml` has the same Gemini provider default
   at line 48; 128000 at lines 37/42 describes **vibeai GPT**, not Gemini. QQ's
   separate runtime recorded 1000000 for its Gemini route; this does not change
   Tieba's actual capacity. Do not raise Tieba capacity to 1000000 without an
   independently verified upstream contract.

3. Missing finish: exact throw is
   `@earendil-works/pi-ai/dist/api/openai-completions.js:430–431`, after stream
   exhaustion when required `finish_reason` was never seen (or stop is pending).
   Lines 436–453 emit an error terminal. DSH pi-ai adapter lines 1674–1685 maps
   that into usage + error finish; compaction lines 338–340 rejects it. This is
   **not** BlockAssembler making the error. BlockAssembler itself dangerously
   defaults *absent* finish to stop (`dsh-llm/lib/index.js:1191–1193`), which v4
   explicitly guards against. Existing end events have no usage or raw SSE;
   transport EOF vs a clean `[DONE]` with a missing field **cannot** be decided
   from these logs. Never set `supportsFinishReason: false` on this evidence.

4. Truncation: compaction lines 373–380 explicitly rejects `max-tokens`. The
   actual near-reset cap is **1792**, not 4096: line 1006 limits framed checkpoint
   to 2048, line 317 subtracts 256 and incorrectly treats this *text checkpoint*
   budget as the provider's entire completion allowance. Successful prior route
   checkpoints used 1140–1424 output tokens. The Gemini failing calls have no
   retained usage in `compaction/end` (lines 515–518 append error only), so the
   exact thinking-vs-text token split is **unknown**, not zero. Adapter's
   `mapUsage` folds thinking into output (line 1459). v4 separates generation cap
   (actual configured 4096) from the unchanged 2048 framed-text commit guard.

   Model declares `off/low/medium/high` efforts (profile 81–85), but auxiliary
   options do not pass `reasoningEffort` (compaction 327–336); adapter uses
   `options.reasoningEffort ?? profile.reasoning` (2101). No explicit provider
   reasoning default was found in the inspected profile. Even `off` means
   **omit reasoning wire option**, not an upstream thinking-budget zero:
   adapter 1887–1892, 1926–1933; pi-ai completions 464–469. Therefore v4 does not
   claim to disable upstream reasoning and does not add an unjustified override.

Today's error counts (full metadata-only read reproduced the supplied totals):

| session prefix | total | missing finish | truncated | other |
|---|---:|---:|---:|---:|
| 11014856 (马哲) | 66 | 36 | 4 | 24 negative budget + 2 upstream |
| f148ef2b | 34 | 31 | 3 | 0 |
| 1633337d | 29 | 24 | 5 | 0 |
| 2c2d4809 | 47 | 40 | 7 | 0 |
| 4c4a6c82 | 41 | 33 | 8 | 0 |
| bddd79ac (QQ, read only) | 1 | 1 | 0 | 0 |

马哲 missing-finish durations: 8920–17131 ms (median 11038); truncated:
10319–13168 ms (median 11537). Similar duration is not proof of shared cause.
Overflow turn/end epochs: 1797928285527, 1797931842266, 1797935752394.

## Changes and fail-closed contract

- `dsh_compaction_v4_patch.py`: exact SHA + exact-anchor offline transformation;
  default check; `--apply` exclusively creates/verifies backup, checks source
  identity again, fsyncs and atomically replaces; rejects reapply/unknown source.
- Auxiliary input uses estimated **actual messages**, maximum per-node calibrated
  density, actual tool overhead, calibrated instruction and max(1024, 2% window)
  safety. It never lowers route calibration to make a request fit.
- Oversized automatic pressure prefixes shrink to the longest safely fitting
  complete tool unit. Up to 8 durable chunks condense the original prefix,
  preserving the original 8% raw tail throughout. Every checkpoint still passes
  unchanged framing, shrink, stability and cache protections. If a later chunk
  fails, earlier valid checkpoints and all original log events remain durable;
  failure is explicit, not claimed as successful full recovery.
- At most one **fresh** retry for the observed missing-finish or MAX_TOKENS error.
  No partial output is salvaged; only explicit stop + valid text can commit.
  Unrelated errors and cancellation do not retry. New diagnostics retain numeric
  cap/input/usage and terminal status, not checkpoint/message body.
- `dsh_compaction_v4_recover.mjs`: separate default-read-only maintenance driver;
  exclusive persistence writer, idle checks, source backup, exact v4 SHA guard,
  at most 16 auxiliary calls, no Agent/tool/transport/scheduler, append-only
  persistence and original-prefix/tail/threshold assertions. Apply path has **not**
  been executed against production; default read-only path was executed and passed.
- `test_dsh_compaction_v4_patch.py`: own minimal fixtures and opt-in exact-source
  VM execution; no vendor module is added to git.

## Validation

```powershell
python -m py_compile scripts/dsh_compaction_v4_patch.py tests/test_dsh_compaction_v4_patch.py
$env:DSH_COMPACTION_V3_SOURCE='F:\FDE\compaction-v4-evidence\compaction-v3.js'
& F:\FDE\lab03\.venv\Scripts\python.exe tests/test_dsh_compaction_v4_patch.py
Remove-Item Env:DSH_COMPACTION_V3_SOURCE
& F:\FDE\lab03\.venv\Scripts\python.exe tests/test_dsh_compaction_v4_patch.py
node --check scripts/dsh_compaction_v4_recover.mjs
git diff --check
```

Exact v3 snapshot: Python **9 pass / 0 fail / 0 skip**; nested Node **10 authored +
17 real-transformed behavior assertions pass**. Without env: **8 pass / 0 fail /
1 skip**, Node **10 pass**. py_compile, Node syntax and git whitespace checks exit
0. The real source is executed with inert authored stream/meter/session doubles;
this is **not** a real upstream smoke, nor proof that upstream missing finishes
are cured. Any live model verification remains an explicitly authorized rollout
step. A concurrent agent's unrelated adaptation-file CRLF warning may appear on
repository-wide diff check; this package did not read/edit that directory.

## Main controller rollout (NOT EXECUTED)

This patches a **shared global installed module**. It does not change QQ files,
providers or sessions, but a future QQ process reload could pick up the shared
engine. If scope requires strict runtime isolation, stage a Tieba-private install
instead of global replacement. Do not restart oak-dsh / QQ for this change.
Coordinate a Tieba-only idle maintenance window and preserve all logs first.

1. Transfer the three scripts to a private local directory on VM135 (no credentials
   in argv). Keep source and meter expected hashes above. Stage a copy of the
   installed package; run exact-source tests on that local copy first.
2. Default-check installed source:

```sh
SRC=/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js
python3 dsh_compaction_v4_patch.py --source "$SRC"
# Only after explicit deployment authorization:
sudo python3 dsh_compaction_v4_patch.py --source "$SRC" --apply
sha256sum "$SRC"
# Must be 3100e028247c8e3e8cca493a779a3d449bda4a8ade64287fbddf29cdf48d824b
```

3. Existing JS processes retain the old module. Activation needs a separately
   authorized **Tieba-only** reload; none has been performed. Release Tieba's
   session writer before any external `--apply` recovery. `oak-tieba.service` is
   the verified owner (`User=oak-tieba`, cwd `/var/lib/oak-tieba`, launch-web.py).
   Do not stop/restart it as part of the present task. Stop admission/queued jobs,
   verify target turn is closed, then release that service's writer under the
   main controller's approved window. If not demonstrably idle, abort.
4. Before releasing the owner, capture needed environment privately, without
   printing any values (the launch child may have additional environment; the
   controller must identify the actual DSH child, not blindly use the parent).

```sh
umask 077
MAINT_DIR=$(mktemp -d /var/tmp/oak-v4-maint.XXXXXX)
# DSH_PID must be the verified Tieba DSH child PID; do NOT use the QQ PID.
sudo sh -c 'cat "/proc/$1/environ" > "$2"; chmod 600 "$2"' sh "$DSH_PID" "$MAINT_DIR/tieba.env0"
```

5. Recovery default check (safe while read handle is supported):

```sh
ROOT=/var/lib/oak-tieba/dsh/sessions
SID=session-11014856-48be-4026-a948-310b54b99962
sudo node dsh_compaction_v4_recover.mjs --root "$ROOT" --session "$SID"
```

6. **Only after idle backup and exclusive owner release**, apply recovery. The
   script also makes its own exclusive `.bak` before any session append:

```sh
sudo node dsh_compaction_v4_recover.mjs \
  --root "$ROOT" --session "$SID" \
  --session-file "$ROOT/--var-lib-oak-tieba--/$SID/session.v4.jsonl.zstd" \
  --provider-config /var/lib/oak-tieba/dsh/profiles/web/cordis.patch.yml \
  --service-env "$MAINT_DIR/tieba.env0" --exclusive-owner-ack --apply
```

Require exit 0, `originalLogPreserved:true`, `rawTailPreserved:true`,
`belowThreshold:true`, `afterTokens < 64000` (actual threshold can be lower if
reserved output/headroom requires it). On failure keep owner paused; inspect
numeric diagnostic and backup. No bot, post, public tool, or normal LLM turn is
started. Partial successful chunks are append-only and safe to inspect; do not
truncate the event stream to roll back a checkpoint.

7. Re-read default report; only then the controller may authorize resuming the
   Tieba owner. Observe next automatic compaction and genuine upstream finish
   behavior. Persistent missing finishes require upstream SSE/usage diagnostics;
   do not weaken finish requirements or fabricate thinking-token measurements.

### Code rollback

While the Tieba owner is released, verify the specific `.oak-v4.*.bak` SHA equals
the original `6315...4271`, copy it to a same-directory temporary file preserving
owner/mode, fsync and atomically replace the module. Keep both source backup and
session backup. Do not restore a session backup over newer logs or delete appended
history. Reverting code again requires a separately authorized Tieba-only reload.
No configuration capacity enlargement or reasoning setting change is recommended
on the currently available evidence.
