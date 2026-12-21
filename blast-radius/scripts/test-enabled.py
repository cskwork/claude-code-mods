#!/usr/bin/env python3
"""Run the checks with the enabled option on, in an isolated plugin copy, never user settings."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

source = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='blast-radius-enabled-') as scratch:
    fixture = Path(scratch)
    shutil.copytree(source / 'hooks', fixture / 'hooks')
    manifest = json.loads((source / '.claude-plugin/plugin.json').read_text())
    manifest['userConfig']['enabled']['default'] = True
    (fixture / '.claude-plugin').mkdir()
    (fixture / '.claude-plugin/plugin.json').write_text(json.dumps(manifest))
    (fixture / 'tests').mkdir()
    shutil.copyfile(source / 'tests/enabled.fixture.ts', fixture / 'tests/enabled.test.ts')
    result = subprocess.run(['claude', 'plugin', 'test', str(fixture)], timeout=120)
    raise SystemExit(result.returncode)
