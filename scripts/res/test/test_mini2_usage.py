import importlib.util
import json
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
                                       'simulatorProcessCount': 1, 'simulatorCpuPercent': 59,
                                        'rssBytes': 36 * 1024, 'simulatorRssBytes': 4 * 1024})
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

    def test_boot_window_does_not_seed_a_later_owner_warning(self):
        frames=[]
        priced={'simBoot':control.sim_boot('warm',10)}
        priced=control.sim_begin(priced,100)
        usage=remote.TreeUsage('run',2,emit=frames.append,
                              alert_suppressed=lambda at:remote.sim_alert_suppressed(priced,at))
        rows=[dict(pid=1,cpu=800,command='fixture',rss=0)]
        for t in range(100,460,5):
            usage.sample(rows,20,lambda row:[],now=t,at=t)
        self.assertIsNone(usage.warning)
        usage.sample(rows,20,lambda row:[],now=460,at=460)
        self.assertEqual(usage.warning,dict(at=460,cpuPercent=800,seconds=30))
        self.assertEqual(usage.peak['cpuPercent'],800)

    def test_pending_cold_price_keeps_usage_but_does_not_warn(self):
        priced={'simBoot':control.sim_boot('cold',10)}
        usage=remote.TreeUsage('run',2,emit=lambda row:None,
                              alert_suppressed=lambda at:remote.sim_alert_suppressed(priced,at))
        for t in (100,1000,10000):
            usage.sample([dict(pid=1,cpu=900,command='fixture',rss=0)],20,lambda row:[],now=t,at=t)
        self.assertEqual(usage.summary()['peak']['cpuPercent'],900)
        self.assertIsNone(usage.warning)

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

    def test_managed_custom_set_is_counted_and_shutdown_in_its_own_set(self):
        udid='AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA'
        row=dict(udid=udid,state='Booted',set='/fixture/KitSimulators.noindex/project/devices')
        with patch.object(remote,'command',return_value='{"devices":{}}'), \
             patch.object(remote,'managed_simulators',return_value=[row]):
            self.assertEqual(remote.active_simulators('fixture'),{udid})
        with patch.object(remote,'run_file',return_value=dict(limit=1,baseline=[],owned=[udid],managedProject='fixture')), \
             patch.object(remote,'managed_simulators',return_value=[row]), \
             patch.object(remote,'active_simulators',side_effect=[{udid},set()]), \
             patch.object(remote,'command') as command:
            self.assertEqual(remote.clean_simulators(Path('/fixture'))['remaining'],[])
            command.assert_called_once_with(['/usr/bin/xcrun','simctl','--set',row['set'],'shutdown',udid],timeout=8)

    def test_legacy_set_stays_exclusive_until_remote_lock_and_lease_are_released(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(control.time,'time',return_value=400):
            root=Path(tmp)
            lease=dict(simBoot=control.sim_boot('warm',10),maxBootedSimulators=1,weights=[2,8,16])
            lease=control.sim_begin(lease,100)
            control.atomic(root/'locks/mini2-exec-1.d/lease.json',lease)
            self.assertEqual(control.exclusive_gate(root), 'exclusive-mini2-run')
            (root/'locks/mini2-exec-1.d/lease.json').unlink()
            self.assertIsNone(control.exclusive_gate(root))

    def test_build_tools_keep_native_or_caller_selected_parallelism(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp)
            env = remote.isolation(run)
            for name in ('MINI2_JOBS', 'MAKEFLAGS', 'NINJAFLAGS', 'CMAKE_BUILD_PARALLEL_LEVEL',
                         'UV_THREADPOOL_SIZE', 'npm_config_jobs', 'RAYON_NUM_THREADS', 'GOMAXPROCS',
                         'OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'CARGO_BUILD_JOBS', 'NODE_TEST_WORKERS'):
                self.assertNotIn(name, env)
            real = run/'ninja'
            real.write_text('#!/bin/bash\nprintf "%s\\n" "$@"\n')
            real.chmod(0o700)
            child_env = {**os.environ, **env, 'PATH': f"{env['MINI2_TASK_BIN']}:{run}:{os.environ['PATH']}"}
            for args in (['app'], ['-j', '64', 'app'], ['-j1', 'app'], ['-j0', 'app']):
                self.assertEqual(subprocess.check_output(['ninja', *args], env=child_env, text=True).splitlines(), args)

    def test_isolated_run_attributes_and_cleans_only_its_exact_set(self):
        ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
        with tempfile.TemporaryDirectory() as tmp:
            runs = [Path(tmp)/str(index) for index in range(2)]
            devices = {}
            for run in runs:
                folder = run/remote.SIMULATOR_SET
                folder.mkdir(parents=True)
                devices[str(folder)] = {}
            calls = []
            def simctl(argv, **_):
                self.assertEqual(argv[:3], ['/usr/bin/xcrun','simctl','--set'])
                _, _, _, folder, action, *args = argv
                table = devices[folder]
                if action == 'list':
                    return json.dumps({'devices': {'fake-runtime': [dict(udid=u,state=s) for u,s in table.items()]}})
                calls.append((folder, action, *args))
                if action == 'shutdown': table[args[0]] = 'Shutdown'
                if action == 'delete': del table[args[0]]
                return ''
            with patch.object(remote, 'command', side_effect=simctl):
                observations = [remote.RunSimulators(run, 1, isolated=True) for run in runs]
                first, second = devices.values()
                first[ids[0]] = second[ids[1]] = 'Booted'
                self.assertEqual(observations[0].refresh(), {ids[0]})
                self.assertEqual(observations[1].refresh(), {ids[1]})
                self.assertEqual(remote.clean_private_simulators(runs[0])['deleted'], [ids[0]])
                self.assertEqual(observations[1].refresh(), {ids[1]})
                self.assertEqual(calls, [(str(runs[0]/remote.SIMULATOR_SET), action, ids[0])
                                         for action in ('shutdown','delete')])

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
