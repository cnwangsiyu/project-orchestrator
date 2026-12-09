import datetime as dt
from contextlib import redirect_stdout
import io
import runpy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest


RES = Path(__file__).resolve().parents[1] / 'res'
HOST = '192.0.2.8'
SETTING = 'DEVBOX_MAX_CLAIMS.' + HOST
ROW = f'devbox-host-box9\tremote\topen\t-\tworker@{HOST} caps=node\n'


class CapTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.board = self.root / 'orchestrator' / 'board.json'
        self.config = self.root / 'machine.conf'
        self.registry = self.root / 'resources.tsv'
        self.ledger = self.root / 'cap-records.json'
        self.registry.write_text(ROW + 'phone\tdevice\tnever\tserial\tfixture\n')
        self.config.write_text('BUILD_MAX_CONCURRENCY = 2\nDEVBOX_MAX_CLAIMS=8\nLOCAL_LOAD_LIMIT=12\n')
        self.env = {**os.environ, 'RES_DIR': str(self.root), 'RULES_SHARED': str(self.root)}

    def cli(self, *args, ok=True):
        result = subprocess.run([str(RES), *args], env=self.env, capture_output=True, text=True, timeout=15)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result.stdout + result.stderr

    def cap(self, target, assignment, when='+2d', **kwargs):
        return self.cli('cap', 'set', target, assignment, '--until', when,
                        '--lift-when', 'queue returns to baseline', '--note', 'fixture canary', **kwargs)

    def tasks(self):
        return json.loads(self.board.read_text())['tasks']

    def test_set_renew_lift_and_detect_direct_add_or_drift(self):
        baseline = self.config.read_text()
        self.config.write_text(baseline + SETTING + '=1\n')
        self.assertIn('UNTRACKED-LIMIT machine.conf:' + SETTING, self.cli('cap', 'list'))
        self.cap('devbox-host-box9', 'MAX_CLAIMS=2')
        self.assertEqual(self.config.read_text(), baseline + SETTING + '=2\n')
        task, = self.tasks()
        self.assertEqual(task['state'], 'blocked')
        record = json.loads(self.ledger.read_text())['machine.conf:' + SETTING]
        self.assertEqual(task['id'], record['task'])
        self.assertEqual(task['deadline'], (dt.date.fromisoformat(record['until']) + dt.timedelta(days=1)).isoformat() + 'T00:00:00Z')
        self.assertEqual(task['blocker'], 'resource:temporary cap review due ' + task['deadline'])
        self.assertIn('queue returns to baseline', task['next'])
        self.cap(HOST, 'MAX_CLAIMS=3', when='+3d')
        task_after, = self.tasks()
        self.assertEqual(task_after['id'], task['id'])
        self.assertNotEqual(task_after['deadline'], task['deadline'])
        self.config.write_text(baseline + SETTING + '=4\n')
        self.assertIn('UNTRACKED-LIMIT machine.conf:' + SETTING, self.cli('status'))
        self.cli('cap', 'lift', 'devbox-host-box9', 'MAX_CLAIMS')
        self.assertEqual(self.config.read_text(), baseline)
        self.assertEqual(self.tasks()[0]['state'], 'done')
        self.assertNotIn(SETTING, self.cli('cap', 'list'))
        self.config.write_text(baseline + SETTING + '=1\n')
        self.assertIn('UNTRACKED-LIMIT machine.conf:' + SETTING, self.cli('status'))

    def test_registry_policy_expiration_and_drift_do_not_change_admission(self):
        before = self.registry.read_text()
        self.cap('devbox-host-box9', 'policy=never')
        self.assertEqual(self.registry.read_text(), before.replace('\tremote\topen\t', '\tremote\tnever\t'))
        self.assertNotIn('UNTRACKED-LIMIT', self.cli('status'))
        records = json.loads(self.ledger.read_text())
        records['resources.tsv:devbox-host-box9']['until'] = '2025-01-01'
        self.ledger.write_text(json.dumps(records))
        self.assertIn('OVERDUE-LIMIT resources.tsv:devbox-host-box9 review-by=2025-01-01', self.cli('status'))
        self.assertIn('\tremote\tnever\t', self.registry.read_text())
        self.registry.write_text(before.replace('\tremote\topen\t', '\tremote\task-user\t'))
        self.assertIn('UNTRACKED-LIMIT resources.tsv:devbox-host-box9', self.cli('status'))
        self.cli('cap', 'lift', 'resources.tsv', 'devbox-host-box9.policy')
        self.assertEqual(self.registry.read_text(), before)
        self.assertNotIn('OVERDUE-LIMIT', self.cli('status'))

    def test_sampler_reports_drift_without_writing_config(self):
        self.config.write_text(self.config.read_text() + SETTING + '=1\n')
        before = self.config.read_bytes()
        sys.path.insert(0, str(RES.parent))
        try:
            cycle = runpy.run_path(str(RES.parent / 'host-sampler.py'))['cycle']
        finally:
            sys.path.pop(0)
        out = io.StringIO()
        with redirect_stdout(out):
            cycle(self.root, self.root / 'host-samples', threading.Event(), lambda *_: {})
        self.assertIn('UNTRACKED-LIMIT machine.conf:' + SETTING, out.getvalue())
        self.assertEqual(self.config.read_bytes(), before)

    def test_invalid_caps_never_write_and_board_failure_does_not_publish(self):
        before = self.config.read_bytes()
        self.assertIn('--until', self.cli('cap', 'set', 'main', 'BUILD_MAX_CONCURRENCY=1', '--lift-when', 'done', ok=False))
        self.cap('main', 'BUILD_MAX_CONCURRENCY=99', ok=False)
        self.cap('main', 'BUILD_MAX_CONCURRENCY=1', when='2025-02-29', ok=False)
        self.cap('phone', 'policy=open', ok=False)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse(self.ledger.exists())
        self.assertFalse((self.root / 'cap-pending.json').exists())
        self.board.parent.mkdir()
        self.board.mkdir()  # Fixture: board update cannot write.
        self.assertIn('could not update the rules-owner board', self.cap('main', 'BUILD_MAX_CONCURRENCY=1', ok=False))
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse(self.ledger.exists())
        self.assertIn("CAP-UPDATE-PENDING machine.conf:BUILD_MAX_CONCURRENCY", self.cli("cap", "list"))
        self.board.rmdir()
        self.cap('main', 'BUILD_MAX_CONCURRENCY=1')
        self.assertEqual(len(self.tasks()), 1)
        self.cli('cap', 'lift', 'main', 'BUILD_MAX_CONCURRENCY')
        self.assertEqual(self.config.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
