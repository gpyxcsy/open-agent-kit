#!/usr/bin/env python3
"""Offline fail-closed patch regression; VM source copies are explicit inputs."""
import argparse
from pathlib import Path
import dsh_compaction_live_patch as patch
p=argparse.ArgumentParser();p.add_argument('--meter-source',type=Path,required=True);p.add_argument('--engine-source',type=Path,required=True);a=p.parse_args()
cases=[(a.meter_source,patch.METER_REPLACEMENTS+patch.WIRE_REPLACEMENTS,'oak-provider-surface-calibration-v3','447aefdb012210de73dc6292e76fa3cff44cda5d599d68a4cc7f2734f3399542'),(a.engine_source,patch.ENGINE_REPLACEMENTS,'oak-live-near-reset-v3','6315e14cae5c10fb5e56e09fef21c1c55f777f9d78f178744470327245074271')]
for source,replacements,marker,expected in cases:
 data=source.read_bytes();result=patch.transform(data,replacements,marker);assert patch.sha(result)==expected
 for invalid in [result,data.replace(replacements[0][0].encode(),b'anchor changed',1)]:
  try:patch.transform(invalid,replacements,marker)
  except ValueError:pass
  else:raise AssertionError('must refuse already patched or modified anchor')
print('PASS: both source transforms reproduce deployed hashes; reapply and altered anchors refused')
