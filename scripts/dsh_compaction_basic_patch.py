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
PATCH_ID = "oak-compaction-no-progress-v1"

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


class PatchError(RuntimeError):
    """An unsupported source or unsafe filesystem state; nothing is applied."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def patch_source(source: bytes, version: str = VERSION) -> bytes:
    """Transform the exact inspected build, or fail before any file mutation."""
    if version != VERSION:
        raise PatchError(f"unsupported package version: {version!r}; expected {VERSION}")
    if sha256(source) != UPSTREAM_SHA256:
        raise PatchError("source SHA256 mismatch: refusing unsupported or already patched code")
    try:
        text = source.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PatchError("source is not UTF-8") from exc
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
