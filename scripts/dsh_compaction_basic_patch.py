#!/usr/bin/env python3
"""Fail-closed, offline patch for VM135 compaction-basic 0.2.2-rc.5.

Default invocation only checks a package directory. --apply is an explicit,
local-filesystem-only operation; this program never connects to SSH or restarts
DSH. The source SHA and every replacement anchor must match the inspected build.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
from datetime import datetime, timezone

PACKAGE_NAME = "@deepseek-ai/dsh-compaction-basic"
VERSION = "0.2.2-rc.5"
UPSTREAM_SHA256 = "e1a3019949d01b22baa91d6eb672d9559d76b97fb5bb45e0428715a316bf11d4"
PATCH_ID = "oak-compaction-near-reset-v2"
V1_PATCH_ID = "oak-compaction-no-progress-v1"

# Cache only a deterministic non-shrinking result, never provider/overflow,
# cancellation, surface-change, persistence, or compaction-lock errors.
ERROR_ANCHOR = 'var SurfaceChangedError = class extends Error {};'
ERROR_REPLACEMENT = ERROR_ANCHOR + '''
/** OAK: distinct from transport, capacity, cancellation, and commit failures. */
var CompactionNoProgressError = class extends Error {
	code = "COMPACTION_NO_PROGRESS";
	cached = false;
};'''
SHRINK_ANCHOR = '\tif (framedSummaryTokenCount >= prepared.shadowedRouteTokenCount) throw new Error(`summary is not smaller than the shadowed content (${framedSummaryTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`);'
SHRINK_REPLACEMENT = SHRINK_ANCHOR.replace('throw new Error(', 'throw new CompactionNoProgressError(')
FIELD_ANCHOR = '\toverflowAgents = /* @__PURE__ */ new WeakMap();'
FIELD_REPLACEMENT = FIELD_ANCHOR + '''
	/** OAK: bounded process-local cache; session lifetime does not leak history. */
	noProgressRegions = /* @__PURE__ */ new WeakMap();'''
REGION_ANCHOR = '''	async compactRegion(start, end, agent, signal) {
		return compactSurfaceRegion(this.regionDependencies(), agent.session, start, end, agent, {
			owner: "current-turn",
			stability: "whole-surface"
		}, signal);
	}'''
REGION_REPLACEMENT = '''	async compactRegion(start, end, agent, signal) {
		signal?.throwIfAborted();
		const session = agent.session;
		// Validate pairing and the durable lock even on a cache hit.
		assertNoActiveCompaction(session, "automatic compaction");
		const key = this.noProgressRegionKey(start, end, agent);
		if (this.noProgressRegions.get(session)?.has(key)) {
			const error = new CompactionNoProgressError("compaction skipped: unchanged region previously produced a summary that was not smaller (COMPACTION_NO_PROGRESS)");
			error.cached = true;
			throw error;
		}
		try {
			const result = await compactSurfaceRegion(this.regionDependencies(), session, start, end, agent, {
				owner: "current-turn",
				stability: "whole-surface"
			}, signal);
			// A useful replacement makes the old failures irrelevant.
			this.noProgressRegions.delete(session);
			return result;
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof CompactionNoProgressError) {
				// A recovery hook or concurrent edit must not poison fresh input.
				let unchanged = false;
				try {
					unchanged = key === this.noProgressRegionKey(start, end, agent);
				} catch {
					// Preserve the original failure; an invalid/changed range is not cached.
				}
				if (unchanged) {
					let failed = this.noProgressRegions.get(session);
					if (failed === void 0) this.noProgressRegions.set(session, failed = new Set());
					failed.add(key);
					if (failed.size > 32) failed.delete(failed.values().next().value);
				}
			}
			throw error;
		}
	}
	/** Hash effective replay input, range, pricing, tools, and summarizer policy.
	 * Unrelated newly appended tail messages/failed marker pairs do not invalidate
	 * the cache. Rewritten selected text, system/tools, route, or policy do.
	 * No request envelope or token cap is enlarged; overflow recovery still needs
	 * a durable replacement generation before the caller may retry its request.
	 */
	noProgressRegionKey(start, end, agent) {
		const session = agent.session;
		const selection = validateSurfaceRegion(session, start, end);
		const prepared = prepareCompaction(this.regionDependencies(), session, selection);
		return createHash("sha256").update(JSON.stringify({
			seqs: prepared.shadowedSeqs,
			selectedNodes: prepared.selectedNodes,
			input: prepared.input,
			toolHistory: session.toolHistory(),
			route: session.requestHeader()?.config,
			fallback: { provider: agent.options.provider, model: agent.options.model },
			policy: this.config
		})).digest("hex");
	}'''

REPLACEMENTS = (
    ('import { randomUUID } from "node:crypto";', 'import { createHash, randomUUID } from "node:crypto";'),
    (ERROR_ANCHOR, ERROR_REPLACEMENT),
    (SHRINK_ANCHOR, SHRINK_REPLACEMENT),
    (FIELD_ANCHOR, FIELD_REPLACEMENT),
    (REGION_ANCHOR, REGION_REPLACEMENT),
    ('\t\t\t\tconst message = error instanceof Error ? error.message : String(error);\n\t\t\t\tctx.logger.warn(`step compaction failed: ${message}; continuing the turn`);',
     '\t\t\t\t// The first failure was already reported. Keep pressure failure visible\n\t\t\t\t// to direct/switch/overflow callers, without identical per-step warnings.\n\t\t\t\tif (error instanceof CompactionNoProgressError && error.cached) return next();\n\t\t\t\tconst message = error instanceof Error ? error.message : String(error);\n\t\t\t\tctx.logger.warn(`step compaction failed: ${message}; continuing the turn`);'),
)


# The exact v1 transform remains reconstructible for fail-closed upgrades.
V1_REPLACEMENTS = REPLACEMENTS
PRESSURE_ANCHOR = '''		let result = null;
		for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
			const range = selectCompactableRange(agent.session, measurement, spec.retainTokens);
			if (range === null) {
				if (result === null && !requireBelowThreshold) return null;
				throw new Error(`no safe compaction range can reduce context below threshold (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);
			}
			result = await this.compactRegion(range.start, range.end, agent, signal);
			measurement = meter.measure(agent.session, header);
			if (measurement.totalTokens < spec.thresholdTokens) return result;
		}
		throw new Error(`compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);'''
PRESSURE_REPLACEMENT = '''		// Near-reset is a destination budget, not repeated threshold crossing.
		// Retain the latest 8% of the routed message budget, rounded outward
		// to a complete tool unit. Never split an open/latest tool pair.
		const retainTokens = Math.max(1, Math.floor((spec.contextWindow - reservedCompletionTokens(header, info.defaultMaxTokens)) * .08));
		const range = selectCompactableRange(agent.session, measurement, retainTokens);
		if (range === null) throw new Error("near-reset compaction: no safe old-history prefix; original history preserved");
		const selected = validateSurfaceRegion(agent.session, range.start, range.end);
		const selectedTokens = measurement.nodes.slice(selected.startIdx, selected.endIdx + 1).reduce((sum, node) => sum + node.tokens, 0);
		const surfaceTokens = measurement.nodes.reduce((sum, node) => sum + node.tokens, 0);
		const systemTokens = selected.startIdx === 0 ? 0 : measurement.nodes[0].tokens;
		const fixedCost = Math.max(0, measurement.totalTokens - surfaceTokens) + systemTokens;
		const tailTokens = surfaceTokens - systemTokens - selectedTokens;
		// 256 heuristic tokens reserve checkpoint framing and role overhead.
		const summaryBudget = Math.min(4352, Math.max(1, Math.floor(selectedTokens * .25)));
		if (summaryBudget < 512) throw new Error("near-reset compaction: no useful safe range for checkpoint plus minimum output budget; original history preserved");
		const destinationBudget = fixedCost + tailTokens + summaryBudget;
		if (destinationBudget >= spec.thresholdTokens) throw new Error(`near-reset compaction: fixed envelope and indivisible retained tail leave no safe destination budget (${destinationBudget} >= ${spec.thresholdTokens}); original history preserved`);
		this.nearResetBudgets ??= new WeakMap();
		this.nearResetBudgets.set(agent.session, { maxFramedTokens: summaryBudget });
		try {
			// Exactly one full-prefix transaction: no recursive small summaries.
			const result = await this.compactRegion(range.start, range.end, agent, signal);
			measurement = meter.measure(agent.session, header);
			if (measurement.totalTokens > destinationBudget) throw new Error(`near-reset compaction exceeded destination budget (${measurement.totalTokens} > ${destinationBudget}); durable checkpoint retained`);
			this.ctx.logger.info(`near-reset compaction: fixed=${fixedCost}, tail=${tailTokens}, summaryBudget=${summaryBudget}, target=${destinationBudget}, actual=${measurement.totalTokens}`);
			return result;
		} finally {
			this.nearResetBudgets.delete(agent.session);
		}'''
SUMMARIZER_ANCHOR = '\tconst assembler = new BlockAssembler();\n\tconst messages = [...input.messages, deepFreeze({'
SUMMARIZER_REPLACEMENT = '''	// Reprice the full current envelope on the auxiliary route. This is a
	// conservative upper bound for its selected-prefix replay, not a license
	// to send an over-window request. No discovery or guessed capacity.
	const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal);
	const header = agent.session.requestHeader();
	if (header === void 0 || !Number.isInteger(info.context?.contextWindow)) throw new Error("near-reset summarizer requires a routed envelope and explicit contextWindow");
	const priced = ctx.tokenMeter.measure(agent.session, { ...header, config: { ...header.config, provider: target.provider, model: target.model } });
	const instruction = "Act only as a compaction engine. Produce one concise engineering checkpoint, at most 800 words and preferably under 1200 tokens. Use short bullets under just these headings: Intent and Constraints; Current State; Next Action. Preserve essential user instructions, exact paths and identifiers, decisions, unresolved errors, and pending jobs. Merge prior checkpoints; do not repeat obsolete prose, transcripts, or tool logs. Output only checkpoint text; do not call tools or mention this compaction request.";
	const instructionTokens = ctx.tokenMeter.estimateMessage({ role: "user", content: [{ type: "text", text: instruction }] });
	const available = info.context.contextWindow - priced.totalTokens - instructionTokens - 256;
	const preferredCap = info.context.contextWindow >= 65536 ? 4096 : 2048;
	const maxTokens = Math.floor(Math.min(preferredCap, config.maxTokens, info.defaultMaxTokens ?? preferredCap, available, config.nearResetMaxFramedTokens === void 0 ? preferredCap : config.nearResetMaxFramedTokens - 256));
	if (maxTokens < 256) throw new Error(`near-reset summarizer has insufficient safe output budget (${maxTokens}); original history preserved`);
	const assembler = new BlockAssembler();
	const messages = [...input.messages, deepFreeze({'''
REPLACEMENTS = V1_REPLACEMENTS + (
    (PRESSURE_ANCHOR, PRESSURE_REPLACEMENT),
    (SUMMARIZER_ANCHOR, SUMMARIZER_REPLACEMENT),
    ('\t\t\ttext: COMPACTION_INSTRUCTION', '\t\t\ttext: instruction'),
    ('\t\tmaxTokens: config.maxTokens,\n\t\tsessionId:', '\t\tmaxTokens,\n\t\tsessionId:'),
    ('\t\tmaxTokens: config.maxTokens,\n\t\t...assembler.usage', '\t\tmaxTokens,\n\t\t...assembler.usage'),
    ('\tconst framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage);',
     '\tconst framedSummaryTokenCount = dependencies.meter.estimateMessage(checkpointMessage);\n\tif (dependencies.maxFramedTokens !== void 0 && framedSummaryTokenCount > dependencies.maxFramedTokens) throw new CompactionNoProgressError(`near-reset summary exceeds checkpoint budget (${framedSummaryTokenCount} > ${dependencies.maxFramedTokens}); original history preserved`);'),
)
# Bind the budget to the session-owned transaction, not shared engine state.
REPLACEMENTS = REPLACEMENTS + (
    ('\t\t\tconst result = await compactSurfaceRegion(this.regionDependencies(), session, start, end, agent, {',
     '\t\t\tconst dependencies = { ...this.regionDependencies(), maxFramedTokens: this.nearResetBudgets?.get(session)?.maxFramedTokens };\n\t\t\tconst result = await compactSurfaceRegion(dependencies, session, start, end, agent, {'),
    ('\t\t\tpolicy: this.config\n', '\t\t\tpolicy: this.config,\n\t\t\tnearReset: this.nearResetBudgets?.get(session)\n'),
    ('\t\treturn summarizeWithLlm(this.ctx, config, input, agent, signal);',
     '\t\treturn summarizeWithLlm(this.ctx, { ...config, nearResetMaxFramedTokens: this.nearResetBudgets?.get(agent.session)?.maxFramedTokens }, input, agent, signal);'),
)


class PatchError(RuntimeError):
    """An unsupported source or unsafe filesystem state; nothing is applied."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def patch_source(source: bytes, version: str = VERSION) -> bytes:
    """Transform the exact inspected build, or fail before any file mutation."""
    if version != VERSION:
        raise PatchError(f"unsupported package version: {version!r}; expected {VERSION}")
    try:
        text = source.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PatchError("source is not UTF-8") from exc
    if sha256(source) != UPSTREAM_SHA256:
        v1_header = f"// {V1_PATCH_ID}; upstream-sha256={UPSTREAM_SHA256}\n"
        if not text.startswith(v1_header):
            raise PatchError("source SHA256 mismatch: refusing unsupported or already patched code")
        restored = text[len(v1_header):]
        for old, new in reversed(V1_REPLACEMENTS):
            if restored.count(new) != 1:
                raise PatchError("v1 source anchor mismatch")
            restored = restored.replace(new, old, 1)
        if sha256(restored.encode("utf-8")) != UPSTREAM_SHA256:
            raise PatchError("v1 source SHA256 mismatch after verified reverse transform")
        text = restored
    for old, new in REPLACEMENTS:
        count = text.count(old)
        if count != 1:
            raise PatchError(f"source anchor must occur exactly once (found {count}): {old[:90]!r}")
        text = text.replace(old, new, 1)
    return (f"// {PATCH_ID}; upstream-sha256={UPSTREAM_SHA256}\n" + text).encode("utf-8")


def _regular_file(path: Path) -> os.stat_result:
    try:
        metadata = path.lstat()
    except OSError as exc:
        raise PatchError(f"cannot inspect {path}: {exc}") from exc
    if not stat.S_ISREG(metadata.st_mode) or path.is_symlink():
        raise PatchError(f"expected a regular, non-symlink file: {path}")
    return metadata


def inspect_package(package_dir: Path) -> tuple[Path, bytes, bytes, os.stat_result]:
    package_dir = package_dir.resolve(strict=True)
    manifest = package_dir / "package.json"
    source_path = package_dir / "lib" / "index.js"
    _regular_file(manifest)
    metadata = _regular_file(source_path)
    # Do not follow a redirected lib directory into another installation.
    if source_path.resolve().parent != package_dir / "lib" or (package_dir / "lib").is_symlink():
        raise PatchError("refusing a symlinked lib directory")
    info = json.loads(manifest.read_text(encoding="utf-8"))
    if info.get("name") != PACKAGE_NAME:
        raise PatchError(f"wrong package name: {info.get('name')!r}")
    source = source_path.read_bytes()
    patched = patch_source(source, info.get("version"))
    return source_path, source, patched, metadata


def check_or_apply(package_dir: Path, *, apply: bool = False) -> dict:
    source_path, source, patched, metadata = inspect_package(package_dir)
    report = {"patch": PATCH_ID, "version": VERSION, "path": str(source_path),
              "upstream_sha256": sha256(source), "patched_sha256": sha256(patched),
              "applied": False}
    if not apply:
        return report
    # The backup is exclusive and fsynced before a temporary replacement exists.
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    backup = source_path.with_name(f"index.js.{PATCH_ID}.{stamp}.bak")
    with backup.open("xb") as handle:
        handle.write(source)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(backup, stat.S_IMODE(metadata.st_mode))
    if backup.read_bytes() != source:
        raise PatchError(f"backup verification failed: {backup}")
    temp_path = None
    try:
        descriptor, name = tempfile.mkstemp(prefix=f".index.js.{PATCH_ID}.", dir=source_path.parent)
        temp_path = Path(name)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(patched)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp_path, stat.S_IMODE(metadata.st_mode))
        if hasattr(os, "chown"):
            os.chown(temp_path, metadata.st_uid, metadata.st_gid)
        # Revalidate all package/source guards immediately before atomic replace.
        current_path, current, current_patched, current_metadata = inspect_package(package_dir)
        if (current_path != source_path or current != source or current_patched != patched
                or current_metadata.st_ino != metadata.st_ino
                or current_metadata.st_mtime_ns != metadata.st_mtime_ns):
            raise PatchError("package changed during patch preparation; backup retained")
        os.replace(temp_path, source_path)
        temp_path = None
        if source_path.read_bytes() != patched:
            raise PatchError(f"post-write verification failed; restore backup {backup}")
        report.update(applied=True, backup=str(backup))
        return report
    finally:
        if temp_path is not None and temp_path.exists():
            temp_path.unlink()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-dir", required=True, type=Path,
                        help="explicit local compaction-basic package directory")
    parser.add_argument("--apply", action="store_true", help="back up and atomically apply (default: check only)")
    options = parser.parse_args(argv)
    try:
        report = check_or_apply(options.package_dir, apply=options.apply)
    except (PatchError, OSError, ValueError) as exc:
        parser.exit(2, f"refusing patch: {exc}\n")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
