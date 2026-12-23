#!/usr/bin/env python3
"""Stage, but do not install or load, the hourly cold archive LaunchAgent."""
import argparse
from pathlib import Path
import plistlib

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--out', required=True, type=Path)
p.add_argument('--shared', required=True, type=Path)
p.add_argument('--bin', required=True, type=Path, help='directory with the coordinator Node binary')
a = p.parse_args()
if not all(x.is_absolute() for x in (a.out, a.shared, a.bin)) or not (a.bin/'node').is_file():
    p.error('absolute paths and an existing Node bin directory are required')
sweep = Path.home()/'.agents/skills/project-orchestrator/scripts/devbox-archive-sweep.sh'
d = {'Label': 'dev.project-orchestrator.devbox-cold-archive', 'ProgramArguments': ['/bin/bash', str(sweep)],
     'EnvironmentVariables': {'RULES_SHARED': str(a.shared), 'DEVBOX_ARCHIVE_BIN': str(a.bin)},
     'StartInterval': 3600, 'RunAtLoad': False, 'ProcessType': 'Background',
     'StandardOutPath': str(a.shared/'archive/sweep.log'), 'StandardErrorPath': str(a.shared/'archive/sweep.err')}
with a.out.open('xb') as f:
    plistlib.dump(d, f)
