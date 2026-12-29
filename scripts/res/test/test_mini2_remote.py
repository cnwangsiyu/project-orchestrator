import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
sys.dont_write_bytecode = True
import tempfile
import unittest
from unittest.mock import patch
import uuid
from contextlib import ExitStack

spec=importlib.util.spec_from_file_location("mini2_remote",Path(__file__).resolve().parents[2]/"lib/mini2_remote.py")
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

class RemoteTests(unittest.TestCase):
    def test_cancel_request_matches_the_owned_run_and_slot(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            data=dict(runId=str(uuid.uuid4()),slot="mini2-exec-1")
            run=m.location(data["runId"])
            run.mkdir(parents=True)
            m.atomic(run/"intent.json",data)
            with contextlib.redirect_stdout(io.StringIO()): m.request_cancel(data)
            marker=run/"yield-requested"
            self.assertTrue(marker.is_file())
            self.assertEqual(marker.stat().st_mode & 0o777,0o600)
            marker.unlink()
            with self.assertRaisesRegex(RuntimeError,"identity mismatch"): m.request_cancel({**data,"slot":"mini2-exec-2"})
            self.assertFalse(marker.exists())
            outside=Path(temp)/"outside"; outside.write_text("fixture")
            marker.symlink_to(outside)
            with self.assertRaises(OSError): m.request_cancel(data)
            self.assertEqual(outside.read_text(),"fixture")
    def test_aborted_recovery_without_terminal_requires_complete_absence(self):
        for state in ("gone", "live", "reused", "unknown", "reboot", "open", "artifact"):
            with self.subTest(state=state), tempfile.TemporaryDirectory() as temp, patch.object(m,"ROOT",Path(temp)/"runner"):
                run_id=str(uuid.uuid4())
                run=m.location(run_id); run.mkdir(parents=True)
                (run/"work").mkdir(); (run/"work"/"output").write_text("fixture")
                (run/"launched").touch(); (run/"build.log").write_text("retained diagnostic\n")
                row=dict(pid=42,ppid=1,pgid=42,uid=os.getuid(),start=[10,0],version=42,originalParentVersion=1)
                supervisor={**row,"pid":43,"pgid":43,"version":43}
                m.atomic(run/"intent.json",dict(runId=run_id,slot="mini2-exec-1",dynamic=True,uploads={}))
                m.atomic(run/"baseline.json",dict(boot="fixture",capturedAtUsec=10000000,processes={}))
                m.atomic(run/"process.json",dict(boot="fixture",leader=row,supervisor=supervisor))
                data=dict(runId=run_id,slot="mini2-exec-1",artifactRequestEmpty=state!="artifact")
                identity={**row,"version":99 if state=="reused" else 42} if state in ("live","reused") else None
                current={99:{**row,"pid":99,"version":99,"start":[20,0],"originalParentVersion":98}} if state=="unknown" else {}
                with patch.object(m,"command",return_value="changed" if state=="reboot" else "fixture"),\
                     patch.object(m,"stable_identity",return_value=identity),patch.object(m,"processes",return_value=current),\
                     patch.object(m,"prove_no_open_files",side_effect=RuntimeError("open") if state=="open" else None),\
                     patch.object(m.os,"kill") as kill,contextlib.redirect_stdout(io.StringIO()) as output:
                    if state=="gone":
                        m.recover_aborted(data)
                        receipt=json.loads(output.getvalue())
                        self.assertTrue(receipt["clean"])
                        self.assertTrue(receipt["abortedWithoutTerminal"])
                        self.assertIsNone(receipt["terminalExit"])
                        self.assertFalse((run/"work").exists())
                        self.assertTrue((run/"build.log").exists())
                        self.assertFalse((run/"receipt.json").exists(),"unknown exit is never fabricated")
                    else:
                        with self.assertRaises(RuntimeError): m.recover_aborted(data)
                        self.assertTrue((run/"work").exists())
                        self.assertFalse((run/"clean.json").exists())
                    kill.assert_not_called()

    def test_read_only_scratch_cleanup_on_prelaunch_normal_and_reconcile_paths(self):
        for launched, reconciled in ((False, False), (True, False), (True, True)):
            with self.subTest(launched=launched, reconciled=reconciled),\
                 tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"),patch.object(m,"disk_gate"):
                data=dict(runId=str(uuid.uuid4()),diskGiB=1,uploads={},artifactsVerified=True)
                with contextlib.redirect_stdout(io.StringIO()): m.prepare(data)
                run=m.location(data["runId"])
                outside=Path(temp)/"outside"; outside.mkdir()
                keep=outside/"keep"; keep.write_text("fixture"); keep.chmod(0o400); outside.chmod(0o500)
                for name in m.SCRATCH:
                    nested=run/name/"nested"/"input"; nested.mkdir(parents=True)
                    file=nested/"input.mp4"; file.write_text("fixture"); file.chmod(0o400)
                    (nested/"outside").symlink_to(outside,target_is_directory=True)
                    nested.chmod(0o500); nested.parent.chmod(0o500); (run/name).chmod(0o500)
                if launched:
                    (run/"launched").touch()
                    m.atomic(run/"receipt.json",dict(cleanupReady=not reconciled))
                    m.atomic(run/"baseline.json",dict(boot="fixture",processes={}))
                    m.atomic(run/"tracked.json",[])
                try:
                    with patch.object(m,"command",return_value="fixture"),\
                         patch.object(m,"processes",return_value={}),\
                         patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),\
                         contextlib.redirect_stdout(io.StringIO()):
                        if reconciled: m.reconcile(data)
                        else: m.clean(data)
                    self.assertFalse(any((run/name).exists() for name in m.SCRATCH))
                    self.assertTrue(json.loads((run/"clean.json").read_text())["clean"])
                    self.assertEqual(outside.stat().st_mode & 0o777,0o500)
                    self.assertEqual(keep.stat().st_mode & 0o777,0o400)
                    self.assertEqual(keep.read_text(),"fixture")
                finally:
                    outside.chmod(0o700)

    def test_scratch_cleanup_refuses_foreign_entries_and_top_level_symlinks(self):
        for kind in ("root", "directory", "file", "symlink"):
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
                run=m.location(str(uuid.uuid4())); nested=run/"home"/"nested"; nested.mkdir(parents=True)
                file=nested/"keep"; file.write_text("fixture"); file.chmod(0o400)
                outside=Path(temp)/"outside"; outside.mkdir()
                (nested/"link").symlink_to(outside,target_is_directory=True)
                nested.chmod(0o500); (run/"home").chmod(0o500)
                target={"root":"home","directory":"nested","file":"keep","symlink":"link"}[kind]
                real_stat=os.stat
                def foreign_stat(name,*args,**kwargs):
                    info=real_stat(name,*args,**kwargs)
                    if os.fspath(name)==target:
                        fields=list(info); fields[4]=os.geteuid()+1; return os.stat_result(fields)
                    return info
                with patch.object(os,"stat",side_effect=foreign_stat),self.assertRaisesRegex(RuntimeError,"owner mismatch"):
                    m.remove_owned_scratch(run,"home")
                if kind=="symlink": self.assertTrue((nested/"link").is_symlink())
                else:
                    self.assertTrue(file.exists()); self.assertEqual(file.stat().st_mode & 0o777,0o400)
                if kind in ("root","directory"):
                    folder=run/"home" if kind=="root" else nested
                    self.assertEqual(folder.stat().st_mode & 0o777,0o500)
                (run/"tmp").symlink_to(outside,target_is_directory=True)
                with self.assertRaisesRegex(RuntimeError,"symlink or non-directory"):
                    m.remove_owned_scratch(run,"tmp")
                self.assertTrue((run/"tmp").is_symlink()); self.assertTrue(outside.is_dir())

    def test_scratch_cleanup_restores_inaccessible_directories(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run=m.location(str(uuid.uuid4())); nested=run/"tmp"/"nested"; nested.mkdir(parents=True)
            (nested/"keep").write_text("fixture")
            nested.chmod(0); (run/"tmp").chmod(0)
            m.remove_owned_scratch(run,"tmp")
            self.assertFalse((run/"tmp").exists())

    def test_metrics_do_not_read_usage_or_credit_mid_sample_materialization(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)):
            actual={"available":24}
            def measured(command):
                if command[0]=="/usr/sbin/sysctl":
                    return {"hw.memsize":str(32*2**30),"hw.ncpu":"10",
                            "kern.memorystatus_vm_pressure_level":"1","vm.swapusage":"used = 0M"}[command[-1]]
                if command[0]=="/usr/bin/vm_stat":
                    return ("Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
                            "Pages occupied by compressor: 0.\nPages stored in compressor: 0.\n")
                if command[0]=="/bin/df": actual["available"]-=8
                return "fixture"
            with patch.object(m.sys,"platform","darwin"),patch.object(m,"command",side_effect=measured),\
                 patch.object(m.subprocess,"run",return_value=subprocess.CompletedProcess([],0,"75\n","")),\
                 patch.object(m.os,"getloadavg",return_value=(0,0,0)),\
                 patch.object(Path,"glob",side_effect=AssertionError("metric sampling must not collect lease usage")):
                sample=m.metrics()
            self.assertEqual(sample["availableGiB"],24)
            self.assertEqual(actual["available"],16)
            self.assertNotIn("leaseUsage",sample)
            self.assertLess(sample["availableGiB"]-2*8-8,4,"full reservations reject a third heavy peak")

    def test_dynamic_launch_uses_resolved_config_instead_of_legacy_limits(self):
        data=dict(dynamic=True,limits=dict(loadLimit=10,memoryFloorGiB=4,diskFloorGiB=30))
        sample=dict(load5=7,availableGiB=14,pressure=1,freeGiB=40)
        m.launch_gate(sample,data)
        with self.assertRaisesRegex(RuntimeError,"launch admission"): m.launch_gate(sample,{})
        with self.assertRaisesRegex(RuntimeError,"missing"): m.launch_gate(sample,dict(dynamic=True))
        for change in (dict(load5=10.1),dict(availableGiB=3.9),dict(pressure=2)):
            with self.assertRaisesRegex(RuntimeError,"launch admission"): m.launch_gate({**sample,**change},data)
        with patch.object(m,"metrics",return_value=sample):
            m.disk_gate(10,m.launch_limits(data)["diskFloorGiB"])
            with self.assertRaisesRegex(RuntimeError,"disk gate"): m.disk_gate(10.1,30)

    def test_rejected_prelaunch_cleans_owned_workspace_without_receipt(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"),patch.object(m,"disk_gate"):
            data=dict(runId=str(uuid.uuid4()),diskGiB=1,uploads={})
            with contextlib.redirect_stdout(io.StringIO()): m.prepare(data)
            run=m.location(data["runId"])
            for name in m.SCRATCH: (run/name).mkdir()
            with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),contextlib.redirect_stdout(io.StringIO()): m.clean(data)
            self.assertFalse(any((run/name).exists() for name in m.SCRATCH))
            self.assertTrue(json.loads((run/"clean.json").read_text())["neverLaunched"])

    def test_idle_launch_rechecks_short_load_and_declared_cores(self):
        data=dict(dynamic=True,limits=dict(loadLimit=10,memoryFloorGiB=4,diskFloorGiB=20),loadBasis="load1-idle",cores=4)
        sample=dict(load5=110,load1=6,load1WindowSeconds=60,availableGiB=20,pressure=1)
        m.launch_gate(sample,data)
        for change in (dict(load1=6.01),dict(load1=None),dict(load1=True),dict(availableGiB=3.9),dict(pressure=2)):
            with self.assertRaisesRegex(RuntimeError,"launch admission"): m.launch_gate({**sample,**change},data)
        with self.assertRaisesRegex(RuntimeError,"launch admission"): m.launch_gate(sample,{**data,"loadBasis":"load5"})

    def test_quiet_boot_launch_rechecks_the_same_quiet_rule(self):
        data=dict(dynamic=True,limits=dict(loadLimit=10,memoryFloorGiB=4,diskFloorGiB=20),loadBasis="load1-quiet-boot",cores=8)
        sample=dict(load5=12,load1=3.9,load1WindowSeconds=60,availableGiB=20,pressure=1)
        m.launch_gate(sample,data)
        for change in (dict(load1=4),dict(load1=None),dict(load1WindowSeconds=None),dict(availableGiB=3.9),dict(pressure=2)):
            with self.assertRaisesRegex(RuntimeError,"launch admission"): m.launch_gate({**sample,**change},data)

    def test_concurrent_guards_isolate_runs_and_respect_legacy_lock(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            runs=[m.location(str(uuid.uuid4())) for _ in range(3)]
            for run in runs: run.mkdir()
            with ExitStack() as stack:
                for run in runs: stack.enter_context(m.execution_guard(run,True))
                with self.assertRaises(BlockingIOError):
                    with m.execution_guard(runs[0],True): pass
                with self.assertRaises(BlockingIOError):
                    with m.execution_guard(runs[0],False): pass
            with m.execution_guard(runs[0],False):
                with self.assertRaises(BlockingIOError):
                    with m.execution_guard(runs[1],True): pass

    def test_every_mutable_compiler_path_is_distinct(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            environments=[]
            for _ in range(3):
                run=m.location(str(uuid.uuid4())); run.mkdir()
                env=m.isolation(run); environments.append(env)
                self.assertNotIn("MAKEFLAGS",env)
                wrapper=(run/"bin"/"xcodebuild").read_text()
                self.assertIn('-derivedDataPath "$MINI2_DERIVED_DATA"',wrapper)
                self.assertIn('CLANG_MODULE_CACHE_PATH="$MINI2_MODULE_CACHE"',wrapper)
            for name in ("MINI2_TASK_HOME","TMPDIR","CCACHE_DIR","MINI2_DERIVED_DATA","MINI2_MODULE_CACHE","XDG_CACHE_HOME","MINI2_TASK_BIN"):
                self.assertEqual(len({env[name] for env in environments}),3,name)

    def test_simulator_modes_select_the_right_remote_host_lock(self):
        for fields, shared in (({}, True), ({"idleOnly": True}, False),
                               ({"maxBootedSimulators": 1}, False),
                               ({"maxBootedSimulators": 1, "isolatedSimulators": True}, True)):
            with self.subTest(fields=fields):
                self.assertEqual(m.shared_execution({"dynamic": True, **fields}), shared)
        self.assertFalse(m.shared_execution({"dynamic": False}))

    def test_xcrun_wrapper_injects_only_the_owned_set(self):
        with tempfile.TemporaryDirectory(prefix="mini2 simulator ") as temp:
            run = Path(temp)
            env = {**os.environ, **m.isolation(run, isolated_simulators=True),
                   "MINI2_SIM_DEVICE_SET": str(run / m.SIMULATOR_SET)}
            tool = run / "bin" / "xcrun"
            fake = run / "fake-xcrun"
            fake.write_text('#!/bin/bash\nprintf "%s\\0" "$@"\n')
            fake.chmod(0o700)
            tool.write_text(tool.read_text().replace("/usr/bin/xcrun", shlex.quote(str(fake))))
            def invoke(*args):
                return subprocess.check_output([tool, *args], env=env).decode().split("\0")[:-1]
            self.assertEqual(invoke("simctl", "list", "devices"),
                             ["simctl", "--set", env["MINI2_SIM_DEVICE_SET"], "list", "devices"])
            self.assertEqual(invoke("--find", "clang"), ["--find", "clang"])
            for override in (("--set", "/other"), ("--set=/other",)):
                result = subprocess.run([tool, "simctl", *override, "list"], env=env, capture_output=True)
                self.assertEqual(result.returncode, 64)
                self.assertEqual(result.stdout, b"")

    def test_declared_compile_only_run_cannot_boot_a_simulator(self):
        with tempfile.TemporaryDirectory(prefix="mini2 refuse ") as temp:
            run = Path(temp)
            env = {**os.environ, **m.isolation(run, refuse_simulators=True)}
            fake = run / "fake-tool"
            fake.write_text('#!/bin/bash\nprintf "%s\\0" "$@"\n')
            fake.chmod(0o700)
            for name in ("xcrun", "xcodebuild"):
                tool = run / "bin" / name
                tool.write_text(tool.read_text().replace("/usr/bin/"+name, shlex.quote(str(fake))))
            simulator = ["-destination", "platform=iOS Simulator,id=FIXTURE"]
            def invoke(args):
                (run/m.REFUSED_BOOT).unlink(missing_ok=True)
                result = subprocess.run([run/"bin"/args[0], *args[1:]], env=env, capture_output=True)
                return result, (run/m.REFUSED_BOOT).exists()
            for args in (["xcrun", "simctl", "boot", "FIXTURE"], ["xcrun", "simctl", "--set", "/other", "boot", "FIXTURE"],
                         ["xcrun", "simctl", "bootstatus", "FIXTURE", "-b"],
                         ["xcodebuild", "-scheme", "App", *simulator, "test"],
                         ["xcodebuild", "-scheme", "App", "-destination", "id=FIXTURE", "test"],
                         ["xcodebuild", "-xctestrun", "a.xctestrun", *simulator, "test-without-building"],
                         ["xcrun", "xcodebuild", "-scheme", "App", *simulator, "test"]):
                with self.subTest(args=args):
                    result, refused = invoke(args)
                    self.assertEqual((result.returncode, result.stdout, refused), (64, b"", True))
                    self.assertIn(b"sim-boot none", result.stderr)
            for args in (["xcrun", "simctl", "list", "devices"], ["xcrun", "simctl", "bootstatus", "FIXTURE"],
                         ["xcrun", "--find", "clang"], ["xcrun", "xcodebuild", "-scheme", "App", *simulator, "build"],
                         ["xcodebuild", "-scheme", "App", *simulator, "build"],
                         ["xcodebuild", "-scheme", "App", *simulator, "build-for-testing"],
                         ["xcodebuild", "-project", "iphonesimulator.xcodeproj", "-destination", "platform=macOS", "test"]):
                with self.subTest(args=args):
                    result, refused = invoke(args)
                    self.assertEqual((result.returncode, refused), (0, False), result.stderr)
                    received = result.stdout.decode().split("\0")[:-1]
                    self.assertEqual(received[:len(args)-1], args[1:])
            for other in (run/"default", run/"isolated"):
                other.mkdir()
            m.isolation(run/"default")
            m.isolation(run/"isolated", isolated_simulators=True)
            self.assertFalse((run/"default/bin/xcrun").exists())
            for file in ("default/bin/xcodebuild", "isolated/bin/xcodebuild", "isolated/bin/xcrun"):
                self.assertNotIn("refuse", (run/file).read_text())

    @unittest.skipUnless(sys.platform == "darwin", "the supervisor reads Darwin process identities")
    def test_supervisor_fails_a_run_that_ignored_the_refused_boot(self):
        handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)}
        sample = dict(at=0, load1=1)
        for refuse, command, code in ((True, "xcrun simctl boot kit-fixture-device || true", 1), (True, "true", 0), (False, "true", 0)):
            with self.subTest(refuse=refuse, command=command), tempfile.TemporaryDirectory() as temp, \
                 patch.object(m, "ROOT", Path(temp)/"runner"), patch.dict(os.environ, HOME=temp), \
                 patch.object(m, "metrics", return_value=sample), patch.object(m, "disk_gate", return_value=sample), \
                 patch.object(m, "launch_limits", return_value=dict(diskFloorGiB=0)), patch.object(m, "launch_gate"):
                (Path(temp)/".mini2-env.sh").touch()
                run = m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir()
                data = dict(runId=run.name, slot="mini2-exec-1", dynamic=True, cores=1, limits={}, diskGiB=1, timeoutSec=30,
                            commit="fixture", command=command, uploads={}, **({"refuseSimBoot": True} if refuse else {}))
                m.atomic(run/"intent.json", data)
                try:
                    with patch.object(m, "checkout_source", return_value=run/"work"), contextlib.redirect_stdout(io.StringIO()):
                        m.execute_owned(data)
                finally:
                    for sig, handler in handlers.items(): signal.signal(sig, handler)
                receipt = json.loads((run/"receipt.json").read_text())
                self.assertEqual((receipt["exit"], receipt.get("simBootRefused", False)), (code, code == 1),
                                 (run/"build.log").read_text())
                self.assertEqual("refused simctl boot" in (run/"build.log").read_text(), code == 1)

    def test_xcodebuild_only_adds_isolation_flags_to_build_actions(self):
        with tempfile.TemporaryDirectory(prefix="mini2 wrapper ") as temp:
            run = Path(temp)
            env = m.isolation(run)
            wrapper = run / "bin" / "xcodebuild"
            fake = run / "fake-xcodebuild"
            fake.write_text('#!/bin/bash\nprintf "%s\\0" "$@"\n')
            fake.chmod(0o700)
            script = wrapper.read_text()
            self.assertEqual(script.count("exec /usr/bin/xcodebuild "), 2)
            wrapper.write_text(script.replace("/usr/bin/xcodebuild", shlex.quote(str(fake))))

            cases = [
                ["-version"], ["-showsdks"], ["-list", "-json"],
                ["-downloadPlatform", "iOS"],
                ["-downloadAllPlatforms"], ["-importPlatform", "runtime image.dmg"],
                ["-checkFirstLaunchStatus"],
            ]
            def invoke(args):
                result = subprocess.check_output([str(wrapper), *args], env={**os.environ, **env})
                return result.decode().split("\0")[:-1]

            for args in cases:
                with self.subTest(args=args):
                    self.assertEqual(invoke(args), args)
            explicit=["-scheme","Fixture App","build","OTHER_SWIFT_FLAGS=-DFIXTURE -j64"]
            received=invoke(explicit)
            self.assertEqual(received[:len(explicit)], explicit)
            self.assertEqual(sum(arg.startswith("OTHER_SWIFT_FLAGS=") for arg in received), 1)
            # Build-settings queries keep the isolation flags so reported paths match the real build.
            for build in (["-scheme", "Fixture App", "build"],
                          ["-workspace", "Fixture App.xcworkspace", "-scheme", "Fixture App", "-showBuildSettings"],
                          ["-showBuildSettingsForIndex"],
                          ["-scheme", "Fixture App", "-showdestinations"],
                          ["-list", "-scheme", "Fixture App"],
                          ["-scheme", "Fixture App", "-list"]):
                with self.subTest(args=build):
                    self.assertEqual(invoke(build), [
                        *build, "-derivedDataPath", env["MINI2_DERIVED_DATA"],
                        "CLANG_MODULE_CACHE_PATH=" + env["MINI2_MODULE_CACHE"],
                    ])

            jobs=["-scheme", "Fixture", "build", "-parallelizeTargets", "-jobs", "18", "-jobs=24"]
            self.assertEqual(invoke(jobs)[:len(jobs)], jobs)
            env["MINI2_MAX_BOOTED_SIMULATORS"] = "1"
            values=invoke(["-scheme", "Fixture", "test", "-parallel-testing-enabled", "YES",
                           "-parallel-testing-worker-count", "12"])
            self.assertEqual(values[values.index("-parallel-testing-enabled") + 1], "NO")
            self.assertNotIn("-parallel-testing-worker-count", values)
            self.assertEqual(values[values.index("-maximum-concurrent-test-simulator-destinations") + 1], "1")

            env["MINI2_SIM_DEVICE_SET"] = str(run / m.SIMULATOR_SET)
            denied = subprocess.run([wrapper, "test"], env={**os.environ, **env}, capture_output=True)
            self.assertEqual(denied.returncode, 64)
            self.assertIn(b"must use simctl", denied.stderr)

            for action in ("-runFirstLaunch", "-license"):
                with self.subTest(action=action):
                    result = subprocess.run(
                        [str(wrapper), "-version", action], env={**os.environ, **env},
                        capture_output=True, text=True,
                    )
                    self.assertEqual(result.returncode, 64)
                    self.assertEqual(result.stdout, "")
                    self.assertIn(action + " changes host-wide state", result.stderr)

    def test_snapshot_build_settings_are_literal_xcode_arguments(self):
        with tempfile.TemporaryDirectory(prefix="mini2 settings ") as temp:
            run = Path(temp)
            flags = "-DNAME=a=b -I/path with spaces 'quoted' $(printf fixture)"
            settings = {"GCC_TREAT_WARNINGS_AS_ERRORS": "NO", "OTHER_CFLAGS": flags, "WARNING_CFLAGS": ""}
            env = m.isolation(run, offline=True, build_settings=settings)
            wrapper = run / "bin" / "xcodebuild"
            fake = run / "fake-xcodebuild"
            fake.write_text('#!/bin/bash\nprintf "%s\\0" "$@"\n')
            fake.chmod(0o700)
            wrapper.write_text(wrapper.read_text().replace("/usr/bin/xcodebuild", shlex.quote(str(fake))))

            def invoke(args):
                output = subprocess.check_output([wrapper, *args], env={**os.environ, **env})
                return output.decode().split("\0")[:-1]

            self.assertEqual(invoke(["-version"]), ["-version"])
            build = ["-scheme", "Fixture App", "build"]
            self.assertEqual(invoke(build), [
                *build, "GCC_TREAT_WARNINGS_AS_ERRORS=NO", f"OTHER_CFLAGS={flags}", "WARNING_CFLAGS=",
                "-derivedDataPath", env["MINI2_DERIVED_DATA"],
                "CLANG_MODULE_CACHE_PATH=" + env["MINI2_MODULE_CACHE"],
                "CODE_SIGNING_ALLOWED=NO", "CODE_SIGNING_REQUIRED=NO", "CODE_SIGN_IDENTITY=",
                "PROVISIONING_PROFILE=", "PROVISIONING_PROFILE_SPECIFIER=",
            ])

    def test_cleanup_checks_cache_files_and_excludes_its_guard(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run=m.location(str(uuid.uuid4())); run.mkdir()
            for name in m.SCRATCH: (run/name).mkdir()
            (run/"launched").touch()
            m.atomic(run/"receipt.json",dict(cleanupReady=True))
            m.atomic(run/"baseline.json",dict(boot="fixture"))
            m.atomic(run/"tracked.json",[])
            m.atomic(run/"intent.json",dict(runId=run.name,uploads={}))
            def opened(args,**_):
                path=Path(args[args.index("+D")+1])
                return subprocess.CompletedProcess(args,0 if path.name=="ModuleCache" else 1,"p42\n" if path.name=="ModuleCache" else "","")
            with patch.object(m,"command",return_value="fixture"),patch.object(subprocess,"run",side_effect=opened):
                with self.assertRaisesRegex(RuntimeError,"open-file"): m.clean(dict(runId=run.name,artifactsVerified=True))
            self.assertTrue((run/"work").exists())
            with m.execution_guard(run,True),self.assertRaises(BlockingIOError):
                m.clean(dict(runId=run.name,artifactsVerified=True))
            with patch.object(m,"command",return_value="fixture"),patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")) as lsof,contextlib.redirect_stdout(io.StringIO()):
                m.clean(dict(runId=run.name,artifactsVerified=True))
            self.assertEqual(len(lsof.call_args_list),len(m.SCRATCH))
            self.assertFalse(any((run/name).exists() for name in m.SCRATCH))

    def test_protected_reused_pid_needs_readable_different_birth_second(self):
        row={"pid":42,"start":[1,500]}
        with patch.object(m,"stable_identity",side_effect=PermissionError),patch.object(subprocess,"run") as ps,patch.object(m.time,"sleep"):
            ps.return_value=subprocess.CompletedProcess([],0,"Thu Jan  1 00:00:02 1970\n","")
            self.assertFalse(m.recorded_process_present(row))
            for status,text in ((0,"Thu Jan  1 00:00:01 1970"),(0,"unreadable"),(1,"")):
                ps.return_value=subprocess.CompletedProcess([],status,text,"")
                with self.assertRaises(PermissionError): m.recorded_process_present(row)

    @unittest.skipUnless(sys.platform == "darwin" and os.getuid(), "Darwin process identity, not as root")
    def test_finish_after_another_users_process_took_a_recorded_pid(self):
        # The kernel refuses the identity of launchd, as of every process of another user.
        with self.assertRaisesRegex(RuntimeError,"process identity unreadable: pid 1, EPERM, state "): m.stable_identity(1)
        born=m.process_birth_second(1)
        self.assertGreater(born,0)
        for reused in (True,False):
            with self.subTest(reused=reused),tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
                run,row,data=self.retained_run()
                m.atomic(run/"receipt.json",dict(runId=run.name,cleanupReady=True))
                m.atomic(run/"tracked.json",[{**row,"pid":1,"start":[born-60 if reused else born,0]}])
                with patch.object(m,"command",return_value="fixture"),patch.object(m,"prove_no_open_files"),\
                     patch.object(m.time,"sleep"),patch.object(m,"signal_owned") as stop,\
                     contextlib.redirect_stdout(io.StringIO()) as output:
                    if reused: m.finish(data)
                    else:
                        with self.assertRaisesRegex(RuntimeError,"identity unreadable"): m.finish(data)
                    stop.assert_not_called()
                self.assertEqual((run/"clean.json").exists(),reused)
                self.assertEqual((run/"work").exists(),not reused)
                if reused: self.assertTrue(json.loads(output.getvalue())["clean"])

    @unittest.skipUnless(sys.platform == "darwin", "Darwin process identity")
    def test_a_recorded_process_that_exits_during_the_check_is_gone(self):
        for _ in range(int(os.environ.get("MINI2_EXIT_RACES","10"))):
            # Freeing this memory keeps the process in the exiting state for some milliseconds.
            child=subprocess.Popen([sys.executable,"-c","b=bytearray(200<<20);b[::4096]=b'x'*len(b[::4096]);print(1,flush=True);import time;time.sleep(60)"],
                                   stdout=subprocess.PIPE)
            try:
                child.stdout.readline(); row=m.identity(child.pid)
                self.assertTrue(m.recorded_process_present(row))
                child.kill()
                while m.recorded_process_present(row): pass  # Never raises.
            finally: child.kill(); child.wait(); child.stdout.close()
            self.assertFalse(m.recorded_process_present(row))

    def test_unreadable_read_of_an_exiting_process_is_repeated(self):
        row={"pid":42,"start":[1,500]}
        gone=[m.IdentityUnreadable("exiting")]*4+[None]
        with patch.object(m,"stable_identity",side_effect=gone),patch.object(m,"process_birth_second",return_value=1),patch.object(m.time,"sleep"):
            self.assertFalse(m.recorded_process_present(row))
        with patch.object(m,"stable_identity",side_effect=m.IdentityUnreadable("live")),patch.object(m,"process_birth_second",return_value=1),patch.object(m.time,"sleep"):
            with self.assertRaises(m.IdentityUnreadable): m.recorded_process_present(row)

    def test_inspect_missing_is_read_only_and_rejects_foreign_slot(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run_id=str(uuid.uuid4())
            self.assertEqual(m.inspect_run(run_id,"mini2-exec-1",probe=False),dict(runId=run_id,state="missing"))
            self.assertFalse(m.ROOT.exists())
            run=m.location(run_id); run.mkdir(); (run/"work").mkdir()
            m.atomic(run/"intent.json",dict(runId=run_id,slot="mini2-exec-1",uploads={}))
            with self.assertRaisesRegex(RuntimeError,"identity mismatch"):
                m.inspect_run(run_id,"mini2-exec-2",probe=False)
            self.assertEqual(m.inspect_run(run_id,"mini2-exec-1",probe=False)["scratch"],["work"])
            self.assertFalse((run/"execution.lock").exists())

    def test_finish_retries_open_files_and_reconciles_once_after_exhaustion(self):
        for busy_count, expected_clean in ((1, True), (4, True), (5, False)):
            with self.subTest(busy_count=busy_count), tempfile.TemporaryDirectory() as temp, \
                 patch.object(m, "ROOT", Path(temp)/"runner"):
                run, _, data = self.retained_run()
                m.atomic(run/"receipt.json", dict(runId=run.name, cleanupReady=True))
                busy = subprocess.CompletedProcess([], 0, "p42\ncfixture-helper\n", "")
                clear = subprocess.CompletedProcess([], 1, "", "")
                with patch.object(m, "command", return_value="fixture"), \
                     patch.object(m, "processes", return_value={}), \
                     patch.object(subprocess, "run", side_effect=[busy]*busy_count+[clear]), \
                     patch.object(m.time, "sleep") as sleep, patch.object(m.os, "kill") as kill, \
                     contextlib.redirect_stdout(io.StringIO()) as output:
                    m.finish(data)
                receipt = json.loads(output.getvalue())
                evidence = "clean.json" if expected_clean else "cleanup-attempts.json"
                self.assertEqual(receipt, json.loads((run/evidence).read_text()))
                self.assertEqual(receipt["clean"], expected_clean)
                self.assertEqual((run/"work").exists(), not expected_clean)
                self.assertEqual((run/"clean.json").exists(), expected_clean)
                self.assertGreater(sleep.call_count, 0)
                probes = [attempt for attempt in receipt["attempts"] if attempt["status"] == "open-files"]
                self.assertEqual(len(probes), busy_count)
                self.assertTrue(all(probe["holders"] == [{"pid": 42, "comm": "fixture-helper"}]
                                    for probe in probes))
                self.assertEqual(any(attempt["phase"] == "reconcile" for attempt in receipt["attempts"]),
                                 busy_count >= 4)
                self.assertEqual(receipt.get("autoReconciled", False), busy_count == 4)
                kill.assert_not_called()

    def test_finish_refuses_unverified_artifacts_before_cleanup(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, "ROOT", Path(temp)/"runner"):
            run, _, data = self.retained_run()
            with patch.object(m, "execution_guard") as guard, patch.object(m, "reconcile_owned") as reconcile:
                with self.assertRaisesRegex(RuntimeError, "artifact retention not confirmed"):
                    m.finish({**data, "artifactsVerified": False})
            guard.assert_not_called()
            reconcile.assert_not_called()
            self.assertTrue((run/"work").exists())
            self.assertFalse((run/"clean.json").exists())

    def test_finish_reconciles_when_a_recorded_survivor_exits(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, "ROOT", Path(temp)/"runner"):
            run, _, data = self.retained_run()
            with patch.object(m, "command", return_value="fixture"), \
                 patch.object(m, "processes", return_value={}), \
                 patch.object(m, "stable_identity", return_value=None), \
                 patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "")), \
                 contextlib.redirect_stdout(io.StringIO()) as output:
                m.finish(data)
            receipt = json.loads(output.getvalue())
            self.assertTrue(receipt["clean"])
            self.assertTrue(receipt["autoReconciled"])

    def test_device_facts_require_pinned_sdk(self):
        versions = {
            "cmake": "cmake version 4.4.5", "ninja": "1.13.2", "ccache": "ccache version 4.14.3",
            "/usr/bin/clang": "Apple clang (clang-2100.3.34.2)",
            "/usr/bin/xcodebuild": "Xcode 27.1\nBuild version 27A9275",
            "/bin/hostname": "Bytedances-Mac-mini.local",
        }
        for sdk in ("27.1", "27.0", None):
            with self.subTest(sdk=sdk):
                def version(args):
                    if args[0] == "/usr/bin/xcrun":
                        if args[2] == "iphonesimulator":
                            return "27.1"
                        self.assertEqual(args[2:], ["iphoneos", "--show-sdk-version"])
                        if sdk is None:
                            raise subprocess.CalledProcessError(1, args)
                        return sdk
                    return versions[args[0]]

                with patch.object(m, "command", side_effect=version):
                    facts = m.facts()
                self.assertEqual(facts["tools"]["deviceSDK"], sdk)
                caps = ["cmake-native", "xcode-ios-sim-compile"]
                if sdk == "27.1":
                    caps.append("xcode-ios-device-compile-unsigned")
                self.assertEqual(facts["caps"], caps)

    def test_collect_checks_signing_files_even_if_they_are_not_retained(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, "ROOT", Path(temp).resolve()/"runner"):
            run = m.location(str(uuid.uuid4()))
            relative = "Fixture.app/Info.plist"
            plist = run/"work"/relative
            plist.parent.mkdir(parents=True)
            plist.touch()
            m.atomic(run/"receipt.json", {})
            signing_entries = [plist.parent/"_CodeSignature", plist.parent/"embedded.mobileprovision"]
            for entry in signing_entries:
                with self.subTest(entry=entry):
                    entry.touch()
                    with contextlib.redirect_stdout(io.StringIO()):
                        m.collect(dict(runId=run.name, artifacts=[relative]))
                    self.assertIs(json.loads((run/"artifacts.json").read_text())[0]["unsignedApp"], False)
                    entry.unlink()
            with contextlib.redirect_stdout(io.StringIO()):
                m.collect(dict(runId=run.name, artifacts=[relative]))
            self.assertIs(json.loads((run/"artifacts.json").read_text())[0]["unsignedApp"], True)

    @unittest.skipUnless(sys.platform == "darwin", "Darwin kernel identity acceptance")
    def test_kernel_original_parent_survives_reparenting(self):
        module=str(Path(__file__).resolve().parents[2]/"lib/mini2_remote.py")
        script='''import importlib.util,json,os,sys,time
spec=importlib.util.spec_from_file_location("remote",sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.identity(os.getpid())),flush=True)
pid=os.fork()
if pid:
 print(pid,flush=True); os._exit(0)
os.setsid(); os.close(1); os.close(2); time.sleep(5); os._exit(0)
'''
        parent=subprocess.Popen([sys.executable,"-B","-c",script,module],stdout=subprocess.PIPE,text=True)
        child=None
        try:
            original=json.loads(parent.stdout.readline())
            child=int(parent.stdout.readline())
            parent.wait(timeout=3)
            row=m.identity(child)
            self.assertIsNotNone(row)
            self.assertEqual(row["originalParentVersion"],original["version"])
            self.assertEqual(row["ppid"],1)
            self.assertEqual(set(m.attributed({child:row},{original["version"]:True})),{child})
        finally:
            if child:
                row=m.identity(child)
                if row: m.signal_owned(row,signal.SIGTERM)
            if parent.poll() is None: parent.terminate(); parent.wait(timeout=3)
            parent.stdout.close()

    def test_interactive_and_indexing_processes_are_ignored_but_escaped_child_is_owned(self):
        ownership={1:False,10:True}
        # Chrome and Spotlight can start during the run; a detached browser
        # helper can also start afterwards with an already-exited parent.
        rows={20:dict(pid=20,version=20,originalParentVersion=1,ppid=1,label="Chrome during"),
              21:dict(pid=21,version=21,originalParentVersion=10,ppid=1),
              22:dict(pid=22,version=22,originalParentVersion=999,ppid=1,label="Chrome after"),
              23:dict(pid=23,version=23,originalParentVersion=1,ppid=1,label="Spotlight during")}
        self.assertEqual(set(m.attributed(rows,ownership)),{21})
        self.assertFalse(ownership[20]); self.assertTrue(ownership[21]); self.assertNotIn(22,ownership)

    def test_cleanup_settles_exiting_children_but_retains_survivors(self):
        row=dict(pid=42,ppid=1,pgid=42,uid=1,start=[10,22],version=42,originalParentVersion=10)
        for exits_at,expected in ((0,{}),(59,{}),(61,{42:row})):
            with self.subTest(exits_at=exits_at):
                clock=[0]
                def processes(): return {42:row} if clock[0]<exits_at else {}
                def sleep(seconds): clock[0]+=seconds
                with patch.object(m,"processes",side_effect=processes),patch.object(m,"stable_identity",return_value=None),\
                     patch.object(m.time,"monotonic",side_effect=lambda:clock[0]),patch.object(m.time,"sleep",side_effect=sleep):
                    self.assertEqual(m.settle({10:True}),(expected,False))
                if not exits_at: self.assertLess(clock[0],5)
                else: self.assertGreaterEqual(clock[0],59); self.assertLessEqual(clock[0],60)
        reused={**row,"version":43}
        with patch.object(m,"processes",side_effect=[{42:row},{42:reused}]),patch.object(m.time,"sleep"):
            self.assertEqual(m.settle({10:True}),({42:row},True))
        with patch.object(m,"identity",return_value={**row,"comm":"fixture"}) as identity:
            self.assertEqual(m.describe_survivors([row]),[{**row,"comm":"fixture"}])
            identity.assert_called_once_with(42,include_comm=True)

    def test_post_exit_signals_only_attributed_children_by_recorded_identity(self):
        owned = dict(pid=42, ppid=1, pgid=42, uid=1, start=[10,22], version=42, originalParentVersion=10)
        unrelated = {**owned, "pid": 90, "version": 90, "originalParentVersion": 1}
        rows = {42: owned, 90: unrelated}
        tracked, signals, stopped = {}, {}, []
        def stop(children):
            m.stop_recorded_children(children, tracked, signals, stopped)

        clock = [0]
        delivered = []
        def send(row, sig):
            self.assertEqual(tracked[row["pid"]], row)
            delivered.append((row["pid"], sig))
            if sig == signal.SIGKILL: rows.pop(row["pid"])
        def sleep(seconds):
            clock[0] += seconds

        with patch.object(m, "processes", side_effect=lambda: dict(rows)), \
             patch.object(m, "stable_identity", side_effect=rows.get), \
             patch.object(m, "identity", return_value={**owned, "comm": "fixture-helper"}), \
             patch.object(m, "signal_owned", side_effect=send), \
             patch.object(m.time, "monotonic", side_effect=lambda: clock[0]), \
             patch.object(m.time, "sleep", side_effect=sleep):
            self.assertEqual(m.settle({10: True, 1: False}, stop_owned=stop), ({}, False))
        self.assertEqual(delivered, [(42, signal.SIGTERM), (42, signal.SIGKILL)])
        self.assertEqual(stopped, [dict(pid=42, comm="fixture-helper", signal=sig.name)
                                   for _, sig in delivered])

    def retained_run(self):
        row=dict(pid=42,ppid=1,pgid=42,uid=os.getuid(),start=[10,22],version=42,originalParentVersion=10)
        run=m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir(); (run/"launched").touch()
        m.atomic(run/"baseline.json",dict(boot="fixture",processes={},capturedAtUsec=10_000_000))
        m.atomic(run/"receipt.json",dict(runId=run.name,boot="fixture",exit=0,cleanupReady=False,
                                         failure="new-surviving-processes",remaining=[{**row,"comm":"fixture"}]))
        m.atomic(run/"tracked.json",[])
        m.atomic(run/"ownership.json",{1:False,42:True})
        m.atomic(run/"intent.json",dict(uploads={}))
        return run,row,dict(runId=run.name,artifactsVerified=True,automatic=True)

    def test_automatic_reconcile_requires_absence_and_retains_reused_pid(self):
        for reuse in (False,True):
            with self.subTest(reuse=reuse),tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
                run,row,data=self.retained_run()
                live={**row,"version":43} if reuse else row
                with patch.object(m,"command",return_value="fixture"),patch.object(m,"processes",return_value={}),\
                     patch.object(m,"identity",side_effect=[live,None,None]),patch.object(m.os,"kill") as kill,\
                     patch.object(m,"execution_guard",wraps=m.execution_guard) as guard,\
                     patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),\
                     contextlib.redirect_stdout(io.StringIO()) as output:
                    with self.assertRaisesRegex(RuntimeError,"identity changed" if reuse else "still present"): m.reconcile(data)
                    guard.assert_not_called()
                    self.assertTrue((run/"work").exists())
                    self.assertFalse((run/"clean.json").exists())
                    if reuse:
                        with self.assertRaisesRegex(RuntimeError,"identity changed"): m.reconcile(data)
                        self.assertTrue((run/"work").exists())
                    else:
                        m.reconcile(data); m.reconcile(data)
                        self.assertFalse((run/"work").exists())
                        self.assertTrue(all(json.loads(line)["autoReconciled"] for line in output.getvalue().splitlines()))
                    kill.assert_not_called()

    def test_automatic_reconcile_rechecks_under_execution_guard(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run,row,data=self.retained_run()
            locked=False
            @contextlib.contextmanager
            def guard(*_):
                nonlocal locked
                locked=True
                try: yield
                finally: locked=False
            checked=[]
            def identity(pid):
                self.assertEqual(pid,row["pid"])
                checked.append(locked)
                return row if locked else None
            with patch.object(m,"command",return_value="fixture"),patch.object(m,"execution_guard",guard),\
                 patch.object(m,"stable_identity",side_effect=identity),patch.object(m,"processes") as processes:
                with self.assertRaisesRegex(RuntimeError,"still present"): m.reconcile(data)
                processes.assert_not_called()
            self.assertEqual(checked,[False,True])
            self.assertFalse((run/"clean.json").exists())

    def test_terminal_identity_retry_requires_absent_pids_and_original_boot(self):
        for failure, state in ((failure,state) for failure in ("process-identity-changed", "process-or-metric-evidence-unavailable")
                               for state in ("gone","live","reused","unknown","reboot")):
            with self.subTest(failure=failure,state=state),tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
                run,row,data=self.retained_run()
                receipt=json.loads((run/"receipt.json").read_text())
                m.atomic(run/"receipt.json",{**receipt,"exit":1,"failure":failure,"remaining":[]})
                m.atomic(run/"tracked.json",[row])
                current={99:{**row,"pid":99,"version":99,"start":[20,0]}} if state=="unknown" else {}
                identity=None if state in ("gone","unknown","reboot") else {**row,"version":43 if state=="reused" else 42}
                with patch.object(m,"command",return_value="changed" if state=="reboot" else "fixture"),\
                     patch.object(m,"stable_identity",return_value=identity),patch.object(m,"processes",return_value=current),\
                     patch.object(m,"recorded_process_present",return_value=False),\
                     patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),\
                     patch.object(m.os,"kill") as kill,contextlib.redirect_stdout(io.StringIO()):
                    if state=="gone":
                        m.reconcile({**data,"retryTerminal":True})
                        self.assertTrue((run/"clean.json").exists())
                    else:
                        with self.assertRaises(RuntimeError): m.reconcile({**data,"retryTerminal":True})
                        self.assertTrue((run/"work").exists())
                        self.assertFalse((run/"clean.json").exists())
                    kill.assert_not_called()

    def test_automatic_reconcile_retains_double_fork_with_missing_parent(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run,row,data=self.retained_run()
            # The recorded survivor and its first child exited; the remaining
            # child was reparented, with the intermediate generation unknown.
            grandchild={**row,"pid":43,"version":43,"start":[11,0],"originalParentVersion":99}
            independent={**grandchild,"pid":44,"version":44,"originalParentVersion":1}
            before={**grandchild,"pid":45,"version":45,"start":[9,0]}
            rows={item["pid"]:item for item in (grandchild,independent,before)}
            with patch.object(m,"command",return_value="fixture"),patch.object(m,"identity",return_value=None),\
                 patch.object(m,"processes",return_value=rows),\
                 patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),\
                 contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(RuntimeError,"unresolved process ancestry"): m.reconcile(data)
                self.assertTrue((run/"work").exists())
                self.assertFalse((run/"clean.json").exists())
                m.reconcile({**data,"automatic":False})
                self.assertTrue((run/"clean.json").exists(),"manual path keeps its original rules")

    def test_pid_identity_and_reuse(self):
        row=dict(pid=42,ppid=1,pgid=42,uid=1,start=[10,22])
        with patch.object(m,"identity",return_value={**row,"start":[10,23]}),patch.object(m.os,"kill") as kill:
            with self.assertRaises(RuntimeError): m.signal_owned(row,signal.SIGTERM)
            kill.assert_not_called()
        self.assertFalse(m.same_process({**row,"version":42},{**row,"version":42,"start":[11,1]}))
        with patch.object(m,"identity",side_effect=RuntimeError("unreadable")),patch.object(m.os,"kill") as kill:
            with self.assertRaises(RuntimeError): m.signal_owned(row,signal.SIGTERM)
            kill.assert_not_called()

    def test_partial_upload_cleanup_and_no_replay(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"),patch.object(m,"disk_gate"):
            data=dict(runId=str(uuid.uuid4()),diskGiB=1,uploads={"source.bundle":"fixture"})
            with contextlib.redirect_stdout(io.StringIO()): m.prepare(data)
            with self.assertRaises(FileExistsError): m.prepare(data)
            run=m.location(data["runId"]); (run/"source.bundle").write_text("partial")
            with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")),contextlib.redirect_stdout(io.StringIO()): m.clean(data)
            self.assertFalse((run/"source.bundle").exists())
            self.assertTrue(json.loads((run/"clean.json").read_text())["neverLaunched"])

    @unittest.skipUnless(Path("/usr/sbin/lsof").is_file(),"Darwin lsof required")
    def test_real_guard_and_lsof_clean_prepared_run_but_not_open_upload(self):
        for scoped in (False,True):
            with self.subTest(scoped=scoped),tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
                run=m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir()
                upload=run/"source.bundle"; upload.write_text("fixture")
                data=dict(runId=run.name,slot="mini2-exec-1",artifactsVerified=False)
                m.atomic(run/"intent.json",{**data,"uploads":{"source.bundle":"fixture"}})
                if scoped: data["neverLaunchedOnly"]=True
                with upload.open(),self.assertRaisesRegex(m.CleanupUnproved,"still open"):
                    m.clean(data)
                self.assertTrue(upload.exists())
                with contextlib.redirect_stdout(io.StringIO()) as output: m.clean(data)
                self.assertTrue(json.loads(output.getvalue())["neverLaunched"])
                self.assertFalse(upload.exists()); self.assertFalse((run/"work").exists())
                self.assertTrue((run/"execution.lock").exists())

    def test_cleanup_fails_closed_on_open_files_or_missing_receipt(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"),patch.object(m,"disk_gate"):
            data=dict(runId=str(uuid.uuid4()),diskGiB=1,uploads={})
            with contextlib.redirect_stdout(io.StringIO()): m.prepare(data)
            run=m.location(data["runId"]); (run/"work").mkdir()
            with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],0,"p42\n","")):
                with self.assertRaises(RuntimeError): m.clean(data)
            (run/"launched").touch()
            with self.assertRaisesRegex(RuntimeError,"launched run"): m.clean({**data,"neverLaunchedOnly":True})
            with self.assertRaises(FileNotFoundError): m.clean(data)
            self.assertTrue((run/"work").exists()); self.assertFalse((run/"clean.json").exists())

    def test_directory_artifact_retains_terminal_run(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp).resolve()/"runner"):
            run=m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir(); (run/"work/result").mkdir()
            m.atomic(run/"receipt.json",dict(runId=run.name,exit=0,cleanupReady=True))
            with self.assertRaisesRegex(RuntimeError,"artifact-rejected:directory"):
                m.collect(dict(runId=run.name,artifacts=["result"]))
            self.assertTrue((run/"work/result").is_dir()); self.assertFalse((run/"clean.json").exists())

    def test_waiver_checks_terminal_boot_and_survivors_before_cleanup(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run=m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir(); (run/"launched").touch()
            ident=dict(runId=run.name,slot="mini2-exec-1",boot="fixture")
            m.atomic(run/"intent.json",{**ident,"uploads":{}})
            m.atomic(run/"baseline.json",dict(boot="fixture"))
            m.atomic(run/"tracked.json",[]); m.atomic(run/"ownership.json",{})
            row=dict(pid=42,start=[1,2]); m.atomic(run/"process.json",dict(boot="fixture",leader=row,supervisor=row))
            waiver={**ident,"generation":str(uuid.uuid4()),"approver":"9850afbb-edd7-492b-b885-913ccbf40020",
                    "at":"2026-12-07T00:00:00Z","reason":"fixture approval"}
            data={**ident,"waiver":waiver}
            receipt=dict(runId=run.name,boot="fixture",exit=0,cleanupReady=True,failure=None,remaining=[])
            with patch.object(m,"command",return_value="fixture"),patch.object(m,"processes",return_value={}), \
                 patch.object(m,"recorded_process_present",return_value=False) as alive,contextlib.redirect_stdout(io.StringIO()):
                for override in (dict(boot="other"),dict(cleanupReady=False),dict(remaining=[row]),dict(runId=str(uuid.uuid4()))):
                    m.atomic(run/"receipt.json",{**receipt,**override})
                    with self.assertRaisesRegex(RuntimeError,"clean terminal"): m.waive_cleanup(data)
                    self.assertTrue((run/"work").exists())
                m.atomic(run/"receipt.json",receipt)
                alive.return_value=True
                with self.assertRaisesRegex(RuntimeError,"does not prove exit"): m.waive_cleanup(data)
                self.assertTrue((run/"work").exists())
                alive.return_value=False
                with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],1,"","")):
                    m.waive_cleanup(data)
                    m.waive_cleanup(data)  # Lost command reply can be retried with the same audit record.
                self.assertFalse((run/"work").exists())
                self.assertEqual(json.loads((run/"clean.json").read_text())["artifactWaiver"],waiver)

    def test_artifact_symlinks_are_not_followed(self):
        with tempfile.TemporaryDirectory() as temp,patch.object(m,"ROOT",Path(temp)/"runner"):
            run=m.location(str(uuid.uuid4())); run.mkdir(); (run/"work").mkdir()
            m.atomic(run/"receipt.json",{})
            outside=Path(temp)/"outside"; outside.write_text("fixture")
            (run/"work"/"artifact").symlink_to(outside)
            with self.assertRaises(RuntimeError): m.collect(dict(runId=run.name,artifacts=["artifact"]))
            self.assertEqual(outside.read_text(),"fixture")

class TransientIdentityTests(unittest.TestCase):
    def test_permanently_unreadable_pid_stays_unknown_without_stopping_supervision(self):
        def fake_identity(pid):
            if pid == 2: raise RuntimeError("process identity unreadable")
            if pid == 3: raise PermissionError()
            if pid == 4: return None
            return dict(pid=pid, ppid=1, pgid=pid, uid=501, start=[1, 0], version=pid, originalParentVersion=1)
        with patch.object(m, "command", return_value="1\n2\n3\n4\n"), patch.object(m, "identity", fake_identity), patch.object(m.time, "sleep"):
            with self.assertRaises(RuntimeError): m.processes()
            for _ in range(10):
                unknown = set()
                self.assertEqual(set(m.processes(tolerant=True, unknown=unknown)), {1})
                self.assertEqual(unknown, {2, 3})

    def test_settle_with_unknown_never_signals_or_claims_absence(self):
        with patch.object(m, "stop_recorded_children") as stop:
            self.assertEqual(m.settle({}, timeout=0, stop_owned=lambda rows: [stop(r) for r in rows],
                                      scan=lambda: ({}, {}, {71})), ({}, "unknown"))
            stop.assert_not_called()

    def test_retry_recovers_a_briefly_unreadable_pid(self):
        state = {"n": 0}
        def flaky(pid):
            state["n"] += 1
            if state["n"] == 1: raise RuntimeError("process identity unreadable")
            return dict(pid=pid, ppid=1, pgid=pid, uid=501, start=[1, 0], version=pid, originalParentVersion=1)
        with patch.object(m, "command", lambda *a, **k: "7\n"), patch.object(m, "identity", flaky), patch.object(m.time, "sleep", lambda s: None):
            self.assertEqual(set(m.processes()), {7})


if __name__ == "__main__": unittest.main()
