#!/usr/bin/env python3
"""Fail-closed VM135 v3 upgrade of installed near-reset v2 and token meter.
Preserves provider usage as facts; calibrates route surface prices rather than
misclassifying tokenizer/attachment undercount as uncompressible fixed overhead.
No SSH, service operation, public tool, or log mutation occurs in this patcher.
"""
import argparse, hashlib, json, os, tempfile
from pathlib import Path
from datetime import datetime, timezone


def sha(data): return hashlib.sha256(data).hexdigest()

METER_REPLACEMENTS = [
('''			const usage = anchor.usage;
			baseline = usage !== null && usageTokens(usage) >= estimatedAnchorTokens ? {''', '''			const usage = anchor.usage;
			// OAK: provider counts calibrate the routed surface, not a fictitious
			// fixed envelope. Tools stay separately priced. A replacement cannot
			// reuse the old absolute provider sample, but keeps its conservative
			// per-route calibration until a new real request settles.
			const toolTokens = estimateToolsTokens(header);
			const scale = usage !== null && anchorSurfaceTokens > 0
				? Math.max(1, (usageTokens(usage) - toolTokens) / anchorSurfaceTokens) : 1;
			if (!Number.isFinite(scale)) throw new Error("token meter: provider surface calibration must be finite");
			if (scale > 1) {
				for (const node of surface.nodes) node.tokens = Math.ceil(node.tokens * scale);
				surface.surfaceTokens = surface.nodes.reduce((sum, node) => sum + node.tokens, 0);
			}
			if (state.anchorSurfaceReplaced === true) {
				baseline = { kind: "estimated", tokens: toolTokens + surface.surfaceTokens };
				surfaceDeltaTokens = 0;
			} else {
			baseline = usage !== null && usageTokens(usage) >= estimatedAnchorTokens ? {'''),
('''			surfaceDeltaTokens = surface.surfaceTokens - anchorSurfaceTokens;
		} else if''', '''			surfaceDeltaTokens = surface.surfaceTokens - Math.ceil(anchorSurfaceTokens * scale);
			}
		} else if'''),
('''		if (event.type === "assistant/message") {
			state.anchorNodes = [...state.surface];''', '''		if (event.type === "assistant/message") {
			state.anchorSurfaceReplaced = false;
			state.anchorNodes = [...state.surface];'''),
('''		if (plan !== void 0) commitSurfaceTokens(state.surface, plan);''', '''		if (plan !== void 0) {
			if (plan.target !== "append") state.anchorSurfaceReplaced = true;
			commitSurfaceTokens(state.surface, plan);
		}'''),
]
WIRE_REPLACEMENTS = [
('''const contextPressureStateSchema = z$1.object({
''','''const contextPressureStateSchema = z$1.object({
	routePrices: z$1.any(),
	measurement: z$1.any(),
'''),
('''	key: "contextPressure",
	stateVersion: 5,''','''	key: "contextPressure",
	stateVersion: 6,'''),
('''	init: () => ({ surfaceTokens: 0 }),
	apply: (state, event) => {
		const fold = foldSurfaceProjection(state.claim, event);
		let next = state;''','''	init: () => ({ surfaceTokens: 0, routePrices: { surface: [], anchorNodes: [] }, measurement: measurementProjectionDefinition.init() }),
	apply: (state, event) => {
		const fold = foldSurfaceProjection(state.claim, event);
		// OAK: same pricing implementation as automatic compaction. Retain
		// only current/anchor node descriptors, never transcripts or secrets.
		const routePrices = { ...state.routePrices, surface: [...state.routePrices.surface] };
		TokenMeter.prototype._foldEvent(routePrices, event);
		const measurement = measurementProjectionDefinition.apply(state.measurement, event);
		let next = { ...state, routePrices, measurement };'''),
('''		view: ({ contextWindow, pressureTokens, surfaceTokens, sampledSurfaceTokens }) => ({
			...contextWindow === void 0 ? {} : { contextWindow },
			...pressureTokens === void 0 ? {} : { pressureTokens },
			...pressureTokens === void 0 || sampledSurfaceTokens === void 0 ? {} : { projectedTokens: Math.max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens) }
		}),''','''		view: (state) => {
			const meter = Object.create(TokenMeter.prototype);
			meter.ctx = { get: () => void 0 };
			meter._sync = () => ({ prices: state.routePrices, measurement: state.measurement });
			const projectedTokens = meter.measure({}).totalTokens;
			return {
				...state.contextWindow === void 0 ? {} : { contextWindow: state.contextWindow },
				...state.pressureTokens === void 0 ? {} : { pressureTokens: state.pressureTokens },
				projectedTokens
			};
		},'''),
]

ENGINE_REPLACEMENTS = [
('\t\tthis.config = resolveConfig(config);', '\t\tthis.config = resolveConfig(config);\n\t\tctx.logger.info(`oak-live-near-reset-v3 mounted: auto=${this.config.auto}, thresholdRatio=${this.config.thresholdRatio}, retainRatio=${this.config.retainRatio}`);'),
('\t\tconst summaryBudget = Math.min(4352, Math.max(1, Math.floor(selectedTokens * .25)));', '\t\tconst summaryBudget = Math.min(2048, Math.max(1, Math.floor(selectedTokens * .25)));'),
('''		const destinationBudget = fixedCost + tailTokens + summaryBudget;''', '''		const selectedHeuristicTokens = measurement.nodes.slice(selected.startIdx, selected.endIdx + 1).reduce((sum, node) => sum + node.heuristicTokens, 0);
		const summaryPriceScale = Math.max(1, selectedTokens / Math.max(1, selectedHeuristicTokens));
		const destinationBudget = fixedCost + tailTokens + Math.ceil(summaryBudget * summaryPriceScale) + measurement.nodes.length;'''),
]


def transform(data, replacements, marker):
    text=data.decode('utf-8')
    for old,new in replacements:
        if text.count(old)!=1: raise ValueError('patch anchor mismatch: '+old[:80])
        text=text.replace(old,new,1)
    return ('// '+marker+'\n'+text).encode()


def main():
    p=argparse.ArgumentParser();p.add_argument('--install-dir',required=True,type=Path);p.add_argument('--meter-sha',required=True);p.add_argument('--apply',action='store_true');a=p.parse_args()
    root=a.install_dir/'node_modules/@deepseek-ai'
    targets=[(root/'dsh-token-meter/lib/index.js',a.meter_sha,METER_REPLACEMENTS+WIRE_REPLACEMENTS,'oak-provider-surface-calibration-v3'),(root/'dsh-compaction-basic/lib/index.js','f50fde8a3a876961602c2a275af2e940a8bc71896f5324a18ce790b4f9410f0d',ENGINE_REPLACEMENTS,'oak-live-near-reset-v3')]
    planned=[]
    for path,expected,replacements,marker in targets:
        if path.is_symlink() or not path.is_file():raise ValueError('not a regular file')
        data=path.read_bytes()
        if sha(data)!=expected:raise ValueError('unsupported source hash '+str(path))
        planned.append((path,data,transform(data,replacements,marker),path.stat()))
    reports=[]
    for path,before,after,st in planned:
        report={'path':str(path),'beforeSha256':sha(before),'afterSha256':sha(after),'applied':a.apply}
        if a.apply:
            backup=path.with_name(path.name+'.oak-live-v3.'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')+'.bak')
            with backup.open('xb') as f:f.write(before);f.flush();os.fsync(f.fileno())
            os.chmod(backup,st.st_mode & 0o777);os.chown(backup,st.st_uid,st.st_gid)
            if backup.read_bytes()!=before:raise ValueError('backup mismatch')
            fd,tmp=tempfile.mkstemp(prefix='.oak-live-v3.',dir=path.parent)
            with os.fdopen(fd,'wb') as f:f.write(after);f.flush();os.fsync(f.fileno())
            os.chmod(tmp,st.st_mode & 0o777);os.chown(tmp,st.st_uid,st.st_gid)
            if path.read_bytes()!=before:raise ValueError('source changed')
            os.replace(tmp,path);report['backup']=str(backup)
        reports.append(report)
    print(json.dumps(reports,indent=2))
if __name__=='__main__':main()
