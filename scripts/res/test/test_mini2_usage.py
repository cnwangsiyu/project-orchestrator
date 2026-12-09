import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

RES = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(RES))
import mini2_control as control

spec = importlib.util.spec_from_file_location('mini2_remote', RES.parent/'lib/mini2_remote.py')
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


class TreeUsageTests(unittest.TestCase):
    def test_flags_are_numeric_whitelist_only_and_argv_words_are_not_retokenized(self):
        self.assertEqual(remote.job_flags(['fixture', '-j8', '-jobs', '2', '-num-threads', '1',
                                           '-Wl,-thinlto-jobs=3', '--maxWorkers=50%', '-P', '64',
                                           '-j', '/not-a-number', 'example -j99', '--threads=-1',
                                           '-parallelizeTargets', '--something=35']),
                         ['-j=8', '-jobs=2', '-num-threads=1', '-Wl,-thinlto-jobs=3',
                          '--maxWorkers=50%', '-P=64', '-parallelizeTargets'])

    def test_bounded_statistics_warn_once_and_reset_after_missing_samples(self):
        listing = '\n'.join(f'{i} 1 4 {50+i}.0 R cmd{i}' for i in range(1, 10))
        table = remote.parse_tree_ps(listing + '\n10 7 0 100 Z zombie\n11 1 0 NaN R invalid')
        frames = []
        usage = remote.TreeUsage('run', 2, emit=frames.append)
        for t in [0, 5, 10, 15, 20, 25]:
            usage.sample(list(table.values()), 8, lambda r: [], now=t, at=t)
        usage.unavailable()
        for t in range(30, 66, 5):
            usage.sample(list(table.values()), 2, lambda r: [], now=t, at=t, simulators=["one"], simulator_pids={9})
        data = usage.summary()
        self.assertEqual(data['warning'], {'at': 60, 'cpuPercent': 495.0, 'seconds': 30})
        self.assertEqual(data['peak'], {'processCount': 9, 'cpuPercent': 495, 'load1': 8, 'simulatorCount': 1,
                                       'simulatorProcessCount': 1, 'simulatorCpuPercent': 59})
        self.assertEqual(data['avg']['processCount'], 9)
        self.assertEqual(data['missedSamples'], 1)
        self.assertEqual([r['command'] for r in data['topOffenders']], ['cmd9', 'cmd9', 'cmd8', 'cmd7', 'cmd6'])
        self.assertTrue(any(r['scope'] == 'simulator' for r in data['topOffenders']))
        self.assertNotIn('topOffenders', frames[-1])
        self.assertEqual({f['warning']['at'] for f in frames if f['warning']}, {60})

    def test_group_cpu_and_simulator_descendants_can_be_outside_original_pgid(self):
        a, b = 'A' * 36, 'B' * 36
        rows = remote.parse_tree_ps('4 4 1 3 S launchd_sim\n6 6 4 21 R mobile\n8 8 4 33 R worker\n'
                                    '10 10 1 1 S launchd_sim\n12 12 2 12 R outside')
        argv = {4: ['/sbin/launchd_sim', '/Devices/' + a + '/data'], 10: ['launchd_sim', '/Devices/' + b]}
        known = {}
        with patch.object(remote, 'command', return_value='4 1\n6 4\n8 6\n10 1\n12 10'), \
             patch.object(remote, 'process_argv', side_effect=argv.__getitem__):
            self.assertEqual(remote.simulator_families(rows, {a}, known), ({4, 6, 8}, {a}))
        self.assertEqual(known, {a: 4})

    def test_inventory_excludes_baseline_and_keeps_observed_boots_for_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(remote, 'active_simulators', side_effect=[
                {'already-up'}, {'already-up', 'boot-a'}, {'already-up', 'boot-a', 'boot-b'}, {'already-up'}]):
            sims = remote.RunSimulators(Path(tmp), 1)
            self.assertEqual(sims.refresh(), {'boot-a'})
            self.assertGreater(len(sims.refresh()), sims.limit)
            self.assertFalse(sims.refresh())
            self.assertEqual(remote.run_file(Path(tmp), 'simulators.json'),
                             {'baseline': ['already-up'], 'limit': 1, 'owned': ['boot-a', 'boot-b']})

    def test_cleanup_never_shuts_a_baseline_or_unobserved_device(self):
        with patch.object(remote, 'run_file', return_value={'limit': 1, 'baseline': ['a'], 'owned': ['a', 'b']}), \
             patch.object(remote, 'active_simulators', side_effect=[{'a', 'b', 'c'}, {'a', 'c'}]), \
             patch.object(remote, 'command') as command:
            with self.assertRaises(remote.CleanupUnproved):
                remote.clean_simulators(Path('/fixture'))
            command.assert_called_once_with(['/usr/bin/xcrun', 'simctl', 'shutdown', 'b'], timeout=8)

    def test_parallel_env_and_real_ninja_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp)
            env = remote.isolation(run, 2)
            for name in ('MINI2_JOBS', 'CMAKE_BUILD_PARALLEL_LEVEL', 'UV_THREADPOOL_SIZE', 'npm_config_jobs',
                         'RAYON_NUM_THREADS', 'GOMAXPROCS', 'OMP_NUM_THREADS', 'OMP_THREAD_LIMIT',
                         'OPENBLAS_NUM_THREADS', 'CARGO_BUILD_JOBS', 'NODE_TEST_WORKERS'):
                self.assertEqual(env[name], '2', name)
            self.assertEqual(env['MAKEFLAGS'], '-j2')
            self.assertEqual(env['NINJAFLAGS'], '-j2')
            real = run/'ninja'
            real.write_text('#!/bin/bash\nprintf "%s\\n" "$@"\n')
            real.chmod(0o700)
            for arguments, expected in ((['-j', '64', 'app'], ['-j', '2', 'app']),
                                        (['-j1', 'app'], ['-j', '1', 'app']),
                                        (['-j0'], ['-j', '2'])):
                child_env = {**os.environ, **env, 'PATH': f"{env['MINI2_TASK_BIN']}:{run}:{os.environ['PATH']}"}
                observed = subprocess.check_output(['ninja', *arguments], env=child_env, text=True).splitlines()
                self.assertEqual(observed, expected)

    def test_status_requires_a_live_matching_generation_and_recent_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out, hold = root/'out', root/'locks/mini2-exec-1.d'
            control.atomic(hold/'lease.json', dict(dispatch='bound', runId='run', weights=[2, 1, 8],
                                                  generation='gen', out=str(out), maxBootedSimulators=1))
            frame = dict(runId='run', generation='gen', cores=2, observedAt=10, cpuPercent=557,
                         processCount=20, simulatorCount=1, warning={})
            control.atomic(out/'tree-usage.json', frame)
            with patch.object(control, 'local_alive', return_value=True):
                self.assertEqual(control.live_runs(root, 20)[0]['treeCpuPercent'], 557)
                self.assertIsNone(control.live_runs(root, 30)[0]['treeCpuPercent'])
                control.atomic(out/'tree-usage.json', {**frame, 'generation': 'other'})
                self.assertIsNone(control.live_runs(root, 20)[0]['treeCpuPercent'])
            self.assertEqual(control.exclusive_gate(root), 'exclusive-mini2-run')


if __name__ == '__main__':
    unittest.main()
