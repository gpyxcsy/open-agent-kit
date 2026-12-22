#!/usr/bin/env python3
"""Offline SHA-locked v3 -> v4 upgrade. Default: check only. No network/process calls.

Only the exact inspected compaction module is accepted; token-meter stays intact.
A successful apply preserves an exclusive .bak and atomically replaces the file.
"""
from __future__ import annotations
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile

V3_SHA256 = '6315e14cae5c10fb5e56e09fef21c1c55f777f9d78f178744470327245074271'
PATCH_ID = 'oak-compaction-input-budget-v4'

HELPERS = r'''
// OAK v4: price exactly the replay, never the unrelated retained tail. Keep
// provider-calibrated density (including CJK/attachments) and tool schema cost.
const OAK_COMPACTION_INSTRUCTION = "Act only as a compaction engine. Produce one concise checkpoint, at most 600 words and preferably under 1000 tokens. Use short bullets: Intent and Constraints; Current State; Next Action. Preserve essential instructions, exact paths and identifiers, decisions, unresolved errors and pending jobs. Merge prior checkpoints without transcripts or tool logs. Output checkpoint text only; do not call tools.";
function oakCompactionBudget(ctx, input, agent, target, info) {
	const header = agent.session.requestHeader();
	if (header === void 0 || !Number.isInteger(info.context?.contextWindow) || info.context.contextWindow <= 0) throw new Error("near-reset summarizer requires a routed envelope and explicit contextWindow");
	const priced = ctx.tokenMeter.measure(agent.session, { ...header, config: { ...header.config, provider: target.provider, model: target.model } });
	let scale = 1;
	for (const node of priced.nodes) {
		if (!Number.isFinite(node.tokens) || !Number.isFinite(node.heuristicTokens) || node.tokens < 0 || node.heuristicTokens < 0) throw new Error("invalid compaction node pricing; original history preserved");
		if (node.heuristicTokens === 0 && node.tokens > 0) throw new Error("unpriceable compaction node; original history preserved");
		if (node.heuristicTokens > 0) scale = Math.max(scale, node.tokens / node.heuristicTokens);
	}
	const surface = priced.nodes.reduce((sum, node) => sum + node.tokens, 0);
	// TokenMeter v3 prices only tools outside the surface. Never subtract a
	// provider sample as if it were an immutable full-session request cost.
	const tools = input.tools === void 0 ? 0 : Math.max(0, priced.totalTokens - surface);
	const inputTokens = tools + Math.ceil(input.messages.reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0) * scale);
	const instructionTokens = Math.ceil(ctx.tokenMeter.estimateMessage({ role: "user", content: [{ type: "text", text: OAK_COMPACTION_INSTRUCTION }] }) * scale);
	const safetyTokens = Math.max(1024, Math.ceil(info.context.contextWindow * .02));
	const available = info.context.contextWindow - inputTokens - instructionTokens - safetyTokens;
	if (![scale, tools, inputTokens, instructionTokens, available].every(Number.isFinite)) throw new Error("non-finite compaction budget; original history preserved");
	return { inputTokens, instructionTokens, safetyTokens, available, fullSessionTokens: priced.totalTokens, scale };
}
function oakCompactionCap(config, info) {
	return Math.floor(Math.min(8192, config.maxTokens, info.defaultMaxTokens ?? 8192));
}
function oakSafePrefix(ctx, config, agent, range, target, info) {
	const session = agent.session;
	const selected = validateSurfaceRegion(session, range.start, range.end);
	const reserve = oakCompactionCap(config, info);
	if (reserve < 256) throw new Error("compaction configured output cap below 256; original history preserved");
	// Longest old-history balanced prefix fitting actual auxiliary input.
	for (let i = selected.endIdx; i >= selected.startIdx; i--) {
		const end = session.surface.nodes[i];
		if (!toolPairingBalancedAfter(session, end)) continue;
		const candidate = validateSurfaceRegion(session, range.start, end);
		const budget = oakCompactionBudget(ctx, buildSummarizationInput(session, candidate.shadowedSeqs), agent, target, info);
		if (budget.available >= reserve) return { start: range.start, end, budget };
	}
	throw new Error(`near-reset compaction: no balanced old-history unit fits summarizer contextWindow=${info.context.contextWindow} with output reserve=${reserve}; original history preserved`);
}
'''

OLD_BUDGET = '''	// Reprice the full current envelope on the auxiliary route. This is a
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
	const assembler = new BlockAssembler();'''
NEW_BUDGET = '''	const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal);
	const budget = oakCompactionBudget(ctx, input, agent, target, info);
	const instruction = OAK_COMPACTION_INSTRUCTION;
	// Generation budget includes provider reasoning; checkpoint text is still
	// independently bounded by the existing maxFramedTokens commit guard.
	const maxTokens = Math.floor(Math.min(oakCompactionCap(config, info), budget.available));
	if (maxTokens < 256) throw new Error(`near-reset summarizer cannot fit actual input: window=${info.context.contextWindow}, input=${budget.inputTokens}, instruction=${budget.instructionTokens}, safety=${budget.safetyTokens}, available=${budget.available}; original history preserved`);
	let assembler;'''
OLD_STREAM = '''	for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk);
	const error = finishError(assembler.finish);
	if (error !== void 0) throw error;'''
NEW_STREAM = '''	for (let attempt = 0; attempt < 2; attempt++) {
		signal?.throwIfAborted();
		assembler = new BlockAssembler();
		let terminal = false;
		try {
			for await (const chunk of ctx.llm.stream(options)) {
				if (chunk.type === "finish") terminal = true;
				assembler.push(chunk);
			}
			// BlockAssembler defaults missing terminal to stop: do not rely on it.
			if (!terminal) throw new Error("compaction stream missing explicit terminal finish; original history preserved");
			const error = finishError(assembler.finish);
			if (error !== void 0) throw error;
			if (assembler.finish.kind !== "stop") throw new Error("compaction requires stop finish; original history preserved");
			break;
		} catch (error) {
			signal?.throwIfAborted();
			const message = error instanceof Error ? error.message : String(error);
			// Fresh bounded retry, never salvage the interrupted first checkpoint.
			const retryable = message === "Stream ended without finish_reason" || error?.code === "MAX_TOKENS";
			const usage = assembler.usage;
			const diagnostic = `compaction auxiliary attempt=${attempt + 1}, cap=${maxTokens}, input=${budget.inputTokens}, terminal=${terminal}, inputTokens=${usage?.inputTokens ?? "unknown"}, outputTokens=${usage?.outputTokens ?? "unknown"}; ${message}`;
			ctx.logger.warn(diagnostic);
			if (attempt !== 0 || !retryable) throw new Error(diagnostic + "; original history preserved", { cause: error });
		}
	}'''

OLD_PRESSURE = '''		const range = selectCompactableRange(agent.session, measurement, retainTokens);'''
NEW_PRESSURE = '''		let range = selectCompactableRange(agent.session, measurement, retainTokens);
		if (range === null) throw new Error("near-reset compaction: no safe old-history prefix; original history preserved");
		const originalEnd = range.end;
		const summaryTarget = policy.summarizationProvider.length === 0 ? target : { provider: policy.summarizationProvider, model: policy.summarizationModel };
		const summaryInfo = await this.ctx.llm.resolveModelInfo(summaryTarget.provider, summaryTarget.model, signal);
		let finalResult;
		for (let chunk = 0; chunk < 8; chunk++) {
		const remaining = selectCompactableRange(agent.session, measurement, retainTokens);
		if (remaining === null || !agent.session.surface.nodes.includes(originalEnd)) return finalResult;
		range = oakSafePrefix(this.ctx, policy, agent, { start: remaining.start, end: originalEnd }, summaryTarget, summaryInfo);
		const completePrefix = range.end === originalEnd;'''
REPLACEMENTS = [
 ('async function summarizeWithLlm(ctx, config, input, agent, signal) {', HELPERS + '\nasync function summarizeWithLlm(ctx, config, input, agent, signal) {'),
 (OLD_BUDGET, NEW_BUDGET), (OLD_STREAM, NEW_STREAM),
 (OLD_PRESSURE, NEW_PRESSURE),
 ('\t\tif (destinationBudget >= spec.thresholdTokens) throw new Error(', '\t\tif (completePrefix && destinationBudget >= spec.thresholdTokens) throw new Error('),
 ('\t\t\treturn result;\n\t\t} finally {\n\t\t\tthis.nearResetBudgets.delete(agent.session);\n\t\t}\n\t}', '\t\t\tfinalResult = result;\n\t\t\tif (completePrefix) return result;\n\t\t\tthis.ctx.logger.info(`near-reset safe-prefix chunk=${chunk + 1}, remaining=${measurement.totalTokens}; original logs and retained tail preserved`);\n\t\t} finally {\n\t\t\tthis.nearResetBudgets.delete(agent.session);\n\t\t}\n\t\t}\n\t\tthrow new Error("near-reset bounded safe-prefix recovery reached 8 chunks; durable checkpoints and all original logs preserved; rerun idle maintenance");\n\t}'),
]

class PatchError(RuntimeError):
    pass

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def patch_source(source):
    if sha256(source) != V3_SHA256:
        raise PatchError('v3 SHA256 mismatch: unsupported, modified or already patched source')
    text = source.decode('utf-8')
    for old, new in REPLACEMENTS:
        if text.count(old) != 1:
            raise PatchError('anchor must occur exactly once: ' + old[:90])
        text = text.replace(old, new, 1)
    return ('// ' + PATCH_ID + '; before-sha256=' + V3_SHA256 + '\n' + text).encode('utf-8')

def check_or_apply(source_path, apply=False):
    path = Path(source_path).absolute()
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or path.is_symlink() or path.parent.is_symlink():
        raise PatchError('expected non-symlink regular source and parent')
    before = path.read_bytes()
    after = patch_source(before)
    report = dict(path=str(path), beforeSha256=sha256(before), afterSha256=sha256(after), applied=apply)
    if not apply:
        return report
    backup = path.with_name(path.name + '.oak-v4.' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ') + '.bak')
    with backup.open('xb') as stream:
        stream.write(before)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(backup, stat.S_IMODE(st.st_mode))
    if hasattr(os, 'chown'):
        os.chown(backup, st.st_uid, st.st_gid)
    if backup.read_bytes() != before:
        raise PatchError('backup verification failed')
    temporary = None
    try:
        fd, temporary = tempfile.mkstemp(prefix='.oak-v4.', dir=str(path.parent))
        with os.fdopen(fd, 'wb') as stream:
            stream.write(after)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, stat.S_IMODE(st.st_mode))
        if hasattr(os, 'chown'):
            os.chown(temporary, st.st_uid, st.st_gid)
        current = path.lstat()
        if (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns) != (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns) or path.is_symlink() or path.read_bytes() != before:
            raise PatchError('source changed after check')
        os.replace(temporary, path)
        temporary = None
        if sha256(path.read_bytes()) != sha256(after):
            raise PatchError('post-apply verification failed; restore verified backup')
        if os.name != 'nt':
            fd = os.open(str(path.parent), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    finally:
        if temporary is not None:
            Path(temporary).unlink()
    report['backup'] = str(backup)
    return report

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path, help='installed dsh-compaction-basic/lib/index.js')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        print(json.dumps(check_or_apply(args.source, args.apply), indent=2))
    except (OSError, ValueError, PatchError) as error:
        parser.exit(2, str(error) + '\n')

if __name__ == '__main__':
    main()
