import json
import os
import shutil
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mini2_control as mini
import test_local_control as fixture


class PlacementTests(unittest.TestCase):
    setUp = fixture.LocalCapacityTests.setUp
    cli = fixture.LocalCapacityTests.cli
    write = fixture.LocalCapacityTests.write

    def configure(self):
        cap = "xcode-ios-device-compile-unsigned"
        (self.root / "resources.tsv").write_text(
            f"heavy-build\tslot\topen\t-\tdynamic-local caps={cap},ios-sign os=darwin arch=arm64\n" +
            mini.ROW.replace("\tnever\t", "\topen\t").rstrip() + f" dynamic-host caps={cap}\n")
        now = time.time()
        self.write("mini2-config.json", dict(mini.DEFAULT, enabled=True))
        self.write("mini2-link.json", dict(at=now, link="UP", maintenance=False))
        self.write("mini2-facts.json", dict(at=now, host=mini.HOST, caps=[cap]))
        self.write("mini2-metrics.json", dict(self.sample, at=now, host=mini.HOST, cores=10,
                                             load5=1.7, totalGiB=32, arch="arm64"))
        self.write("sample.json", dict(self.sample, load5=13.5, cpuIdleFraction=0.1, at=now))
        for i in (1, 2):
            self.write(f"locks/heavy-lane-{i}.d/lease.json", dict(weights=[1, 2, 2], start=now-600))
        return cap

    def place(self, *options):
        p = self.cli("place", "--json", *options)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout)

    def test_unknown_capability_names_the_known_ones(self):
        self.configure()
        for operation in ("place", "claim-any"):
            result = self.cli(operation, "--need", "node,android")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("unknown capability android; known: cmake-native, cxx, ios-sign, node, ", result.stderr)
        self.assertEqual(self.place("--need", "cxx")["chosen"], None)

    def test_replay_and_constraints(self):
        cap = self.configure()
        before = {p:p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        replay = self.place("--need", cap)
        self.assertEqual(replay["chosen"], "mini2")
        self.assertAlmostEqual(replay["candidates"][0]["spareCores"], 4.3)
        self.assertEqual(replay["candidates"][1]["reason"], "load")
        self.assertEqual(self.place("--need", "ios-sign")["chosen"], "main")
        self.assertEqual(self.place("--need", cap, "--os", "linux")["chosen"], None)
        self.assertEqual(self.place("--need", cap, "--pin", "main")["chosen"], "main")
        self.assertEqual(self.place("--must-local-reason", "attached phone")["chosen"], "main")
        self.assertEqual(before, {p:p.read_bytes() for p in self.root.rglob("*") if p.is_file()})

    def test_devbox_tiers_and_stale_facts(self):
        import datetime
        self.configure()
        hosts = ["10.1.0.1", "10.1.0.2"]
        with (self.root/"resources.tsv").open("a") as registry:
            for i, host in enumerate(hosts):
                registry.write(f"devbox-host-box{i}\tremote\topen\t-\tworker@{host} caps=node os=linux arch=x86_64" +
                               (" prefer=node" if i else "") + "\n")
                self.write(f"devbox-metrics/{host}.json", dict(at=time.time(),host=host,
                           cores=32-i*8,load5=1,memAvailableGiB=100,freeGiB=1000))
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        facts = {host:dict(probedAt=now) for host in hosts}
        self.write("devbox-hosts.json", facts)
        ranked = self.place("--need","node","--os","linux")
        self.assertEqual(ranked["chosen"],"devbox:"+hosts[1], ranked)
        facts.pop(hosts[1])
        self.write("devbox-hosts.json", facts)
        ranked = self.place("--need","node")
        self.assertEqual(ranked["chosen"],"devbox:"+hosts[0], ranked)
        self.assertIn("facts-stale", [r["reason"] for r in ranked["candidates"]])

    def test_employee_disk_reserve_closes_placement_and_claims(self):
        import datetime
        self.configure()
        full, spare, legacy = '192.0.2.1', '192.0.2.2', '192.0.2.3'
        with (self.root/'resources.tsv').open('a') as registry:
            registry.write(f'devbox-host-full\tremote\topen\t-\trunner@{full} caps=node,vak,chromium prefer=vak root=/fixture\n'
                           f'devbox-host-spare\tremote\topen\t-\trunner@{spare} caps=node,vak,chromium root=/other\n'
                           f'devbox-cn-1\tremote\topen\t-\trunner@{legacy} caps=node,vak,chromium\n')
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        facts = {host: dict(probedAt=now) for host in (full, spare, legacy)}
        facts[full].update(root='/fixture', totalGiB=1200)  # legacy sampler compatibility
        self.write('devbox-hosts.json', facts)

        def sample(host, free, **extra):
            self.write(f'devbox-metrics/{host}.json', dict(at=time.time(), cores=64, load5=1,
                       memAvailableGiB=100, freeGiB=free, **extra))

        sample(full, 120)
        sample(spare, 130, diskTotalGiB=1200)
        sample(legacy, 119, diskTotalGiB=1200)
        options = ('--pin', 'devbox', '--need', 'node,vak,chromium', '--disk-gib', '0')
        placement = self.place(*options)
        self.assertEqual(placement['chosen'], 'devbox:'+spare)
        for host in (full, legacy):
            row = next(row for row in placement['candidates'] if row['machine'] == 'devbox:'+host)
            self.assertFalse(row['eligible'])
            self.assertEqual(row['reason'], 'employee-disk-reserve')
        owner = ('--by', 'reserve-fixture', '--project', 'fixture', '--task', 'disk',
                 '--for', 'fixture', '--pid', str(os.getpid()))
        denied = self.cli('take', 'devbox-cn-1', *owner)
        self.assertEqual(denied.returncode, 2, denied.stderr)
        self.assertIn('employee-disk-reserve', denied.stderr)
        grant = self.cli('claim-any', *options, *owner, '--timeout', '0')
        self.assertEqual(grant.returncode, 0, grant.stderr)
        self.assertIn('machine=devbox:'+spare, grant.stdout)
        slot = grant.stdout.split(' lease=', 1)[1].splitlines()[0]
        self.assertEqual(self.cli('return', slot, '--by', 'reserve-fixture').returncode, 0)
        capacity = self.cli('pool-capacity', 'devbox-cn', '--cores', '1', '--mem-gib', '1', '--disk-gib', '5')
        self.assertEqual(capacity.returncode, 0, capacity.stderr)
        self.assertEqual(json.loads(capacity.stdout), {full: {'claims': 0, 'gate': 'employee-disk-reserve'},
                                                       spare: {'claims': 1, 'gate': 'headroom'}})
        # The preferred host is usable above the floor, but an incoming task
        # that would consume all remaining margin cannot take it.
        sample(full, 121, diskTotalGiB=1200)
        self.assertEqual(self.place(*options)['chosen'], 'devbox:'+full)
        self.assertEqual(self.place(*options[:-2], '--disk-gib', '1')['chosen'], 'devbox:'+spare)

    def test_claim_retains_queue_until_mini2_opens(self):
        import subprocess
        cap = self.configure()
        link = dict(at=time.time(), link="DOWN", maintenance=False)
        self.write("mini2-link.json", link)
        args = ["--by","test","--project","p","--task","t","--for","fixture","--pid",str(os.getpid())]
        with subprocess.Popen([self.res,"claim-any","--need",cap,"--timeout","0.12",*args],
                              env=self.env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True) as proc:
            limit = time.monotonic()+4
            while not list((self.root/"local-waiters").glob("*.json")) and time.monotonic()<limit:
                time.sleep(.02)
            self.assertTrue(list((self.root/"local-waiters").glob("*.json")))
            self.write("mini2-link.json", dict(link, link="UP"))
            out, err = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode,0,err)
        self.assertIn("machine=mini2 lease=mini2-exec-1",out)
        events = [json.loads(line) for line in (self.root/"host-samples/admission.ndjson").read_text().splitlines()]
        choices = [e for e in events if e.get("type")=="placement"]
        self.assertEqual([e["chosen"] for e in choices],["main","mini2"])
        self.assertEqual(choices[0]["candidates"][1]["reason"],"link-stale-or-down")
        self.assertFalse(list((self.root/"local-waiters").glob("*.json")))

    def test_hint_for_lane_and_build(self):
        cap = self.configure()
        for action in ("wait-build","wait-lane"):
            result = self.cli(action,"--by","hint","--project","p","--task","t","--for","fixture",
                              "--pid",str(os.getpid()),"--need",cap,"--timeout","0.025")
            self.assertNotEqual(result.returncode,0)
            self.assertEqual(result.stderr.count("main mini busy; mini2 can take this now:"),1,result.stderr)

    def test_auto_wrapper_dispatch(self):
        import subprocess
        cap = self.configure()
        env = dict(self.env, RES_COMMAND=str(self.res),
                   HEAVY_BUILD_BY="wrapper",HEAVY_BUILD_PROJECT="fixture",HEAVY_BUILD_TASK="placement",
                   HEAVY_BUILD_TIMEOUT="0", HEAVY_BUILD_NEED=cap)
        wrapper = self.res.parent.parent / "heavy-build.sh"
        cmd = [str(wrapper),"--","touch",str(self.root/"local-built")]
        result = subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,2)  # no recipe is not a main pin
        self.assertIn("portable builds require",result.stderr)
        self.assertFalse((self.root/"local-built").exists())
        node = self.root/"node"
        node.write_text("#!/bin/sh\nset -eu\n[ \"$2\" = --parent-lease ]\n[ -d \"$RES_DIR/locks/$3.d\" ]\nprintf '%s\\n' \"$@\" > \"$RES_DIR/runner-args\"\n")
        node.chmod(0o755)
        env.update(PATH=str(self.root)+":"+env["PATH"],HEAVY_BUILD_MINI2_REPO=str(self.root),
                   HEAVY_BUILD_MINI2_REF="HEAD",HEAVY_BUILD_MINI2_COMMAND="make fixture",
                   HEAVY_BUILD_MINI2_ALLOWLIST="inputs.json",HEAVY_BUILD_MINI2_ARTIFACT="fixture.a",
                   HEAVY_BUILD_MINI2_OUT=str(self.root/"out"))
        result = subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertIn("machine=mini2 lease=mini2-exec-1",result.stdout)
        self.assertIn("--artifact\nfixture.a\n",(self.root/"runner-args").read_text())
        self.assertNotIn("\ttake\theavy-build",(self.root/"log.tsv").read_text())
        self.assertFalse((self.root/"locks/mini2-exec-1.d").exists())
        self.assertFalse((self.root/"local-built").exists())
        snapshot = dict(env, HEAVY_BUILD_MINI2_SNAPSHOT=str(self.root/"snapshot.json"),
                        HEAVY_BUILD_MINI2_SNAPSHOT_SHA256="a"*64)
        conflict = subprocess.run(cmd,env=snapshot,capture_output=True,text=True,timeout=10)
        self.assertIn("snapshot is exclusive",conflict.stderr)
        for field in ("REPO", "REF", "ALLOWLIST"):
            del snapshot["HEAVY_BUILD_MINI2_"+field]
        result = subprocess.run(cmd,env=snapshot,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        runner_args = (self.root/"runner-args").read_text().splitlines()
        self.assertEqual(runner_args[runner_args.index("--snapshot")+1],snapshot["HEAVY_BUILD_MINI2_SNAPSHOT"])
        self.assertEqual(runner_args[runner_args.index("--snapshot-sha256")+1],"a"*64)
        self.assertNotIn("--repo",runner_args)
        self.assertFalse((self.root/"locks/mini2-exec-1.d").exists())
        self.write("sample.json",dict(self.sample,at=time.time(),load5=0))
        self.write("mini2-link.json",dict(at=time.time(),link="DOWN",maintenance=False))
        result = subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertTrue((self.root/"local-built").exists())
        self.assertFalse((self.root/"locks/heavy-build.d").exists())

    def configure_simulators(self):
        cap = self.configure()
        registry = self.root/"resources.tsv"
        registry.write_text(registry.read_text().replace(cap, mini.SIM_CAP))
        self.write("mini2-facts.json", dict(at=time.time(), host=mini.HOST, caps=[mini.SIM_CAP]))
        self.write("mini2-metrics.json", dict(self.sample, at=time.time(), host=mini.HOST, cores=10, load1=5,
                                              load5=5, load1WindowSeconds=60, totalGiB=32, arch="arm64"))
        self.write("sample.json", dict(self.sample, at=time.time()))
        return ("--need", mini.SIM_CAP, "--cores", "2", "--mem-gib", "2", "--disk-gib", "2")

    def test_place_prices_a_simulator_boot_like_the_claim(self):
        need = self.configure_simulators()
        owner = ("--by", "boot", "--project", "p", "--task", "t", "--for", "fixture", "--pid", str(os.getpid()), "--timeout", "0")
        def rows(*options):
            return {r["machine"]: r for r in self.place(*options)["candidates"]}
        def claimed(host, *options):
            action = ("wait-pool", "mini2") if host == "mini2" else ("wait-build",)
            return self.cli(*action, *need, *options, *owner)
        # Eight boot cores do not fit beside a load of five; two compile cores do.
        # The two fixture lanes keep the main mini from being empty.
        for options, mini2, main in (((), "load", "simulator-boot-exclusive"), (("--sim-boot", "warm"), "load", "simulator-boot-exclusive"),
                                     (("--sim-boot", "cold"), "load", "simulator-boot-exclusive"), (("--sim-boot", "none"), "open", "open")):
            with self.subTest(options=options):
                found = rows(*need, *options)
                self.assertEqual((found["mini2"]["reason"], found["main"]["reason"]), (mini2, main))
                self.assertTrue(found["main"]["eligible"])
                for host, reason in (("mini2", mini2), ("main", main)):
                    self.assertEqual("--sim-boot" in found[host]["command"], bool(options))
                    if reason != "open": self.assertIn(reason, claimed(host, *options).stderr)
        result = self.cli("claim-any", *need, "--sim-boot", "none", *owner)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("notice", result.stderr)

    def test_default_notice_is_one_line_per_request(self):
        need = self.configure_simulators()
        owner = ("--by", "boot", "--project", "p", "--task", "t", "--for", "fixture", "--pid", str(os.getpid()), "--timeout", "0")
        for command in (("place",), ("claim-any", *owner), ("wait-build", *owner), ("wait-pool", "mini2", *owner)):
            with self.subTest(command=command[0]):
                text = self.cli(*command, *need).stderr
                self.assertEqual(text.count("the default will change to none"), 1, text)
                self.assertNotIn("the default will change", self.cli(*command, *need, "--sim-boot", "cold").stderr)

    def test_boot_without_the_capability_stays_on_the_main_mini(self):
        self.configure_simulators()
        found = {r["machine"]: r for r in self.place("--sim-boot", "cold")["candidates"]}
        self.assertEqual(found["mini2"]["reason"], "missing-cap:"+mini.SIM_CAP)
        self.assertEqual(found["main"]["reason"], "simulator-boot-exclusive")

    def test_heavy_build_passes_its_simulator_setting_to_both_minis(self):
        import subprocess
        self.configure_simulators()
        for lane in (1, 2): shutil.rmtree(self.root/f"locks/heavy-lane-{lane}.d")
        self.write("mini2-metrics.json", dict(self.sample, at=time.time(), host=mini.HOST, cores=10, load1=1,
                                              load5=1, load1WindowSeconds=60, totalGiB=32, arch="arm64"))
        node = self.root/"node"
        node.write_text('#!/bin/sh\nset -eu\ncp "$RES_DIR/locks/$3.d/lease.json" "$RES_DIR/seen.json"\nprintf "%s\\n" "$@" > "$RES_DIR/runner-args"\n')
        node.chmod(0o755)
        env = dict(self.env, RES_COMMAND=str(self.res), PATH=str(self.root)+":"+self.env["PATH"], HEAVY_BUILD_BY="wrapper",
                   HEAVY_BUILD_PROJECT="fixture", HEAVY_BUILD_TASK="simulator", HEAVY_BUILD_TIMEOUT="0", HEAVY_BUILD_NEED=mini.SIM_CAP,
                   HEAVY_BUILD_CORES="2", HEAVY_BUILD_MEM_GIB="2", HEAVY_BUILD_DISK_GIB="2",
                   HEAVY_BUILD_MINI2_REPO=str(self.root), HEAVY_BUILD_MINI2_REF="HEAD", HEAVY_BUILD_MINI2_COMMAND="fixture",
                   HEAVY_BUILD_MINI2_ALLOWLIST="inputs.json", HEAVY_BUILD_MINI2_ARTIFACT="a", HEAVY_BUILD_MINI2_OUT=str(self.root/"out"))
        wrapper = self.res.parent.parent/"heavy-build.sh"
        def build(*options, **changes):
            for name in ("seen.json", "runner-args"): (self.root/name).unlink(missing_ok=True)
            command = ["/bin/sh", "-c", 'cp "$RES_DIR/locks/$RES_CLAIM_ID.d/lease.json" "$RES_DIR/seen.json"']
            result = subprocess.run([str(wrapper), *options, "--", *command], env={**env, **changes}, capture_output=True, text=True, timeout=20)
            seen = self.root/"seen.json"
            return result, json.loads(seen.read_text()) if seen.exists() else None
        for host in ("mini2", "main"):
            if host == "main": self.write("mini2-link.json", dict(at=time.time(), link="DOWN", maintenance=False))
            for setting in (None, "none", "warm", "cold"):
                with self.subTest(host=host, setting=setting):
                    self.write("sample.json", dict(self.sample, at=time.time()))
                    result, lease = build(**({} if setting is None else dict(HEAVY_BUILD_SIM_BOOT=setting)))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("machine="+host+" ", result.stdout)
                    self.assertEqual((lease.get("simBoot") or {}).get("kind", "none"), setting or "warm")
                    self.assertEqual(result.stderr.count("the default will change to none"), int(setting is None))
                    if host == "mini2":
                        args = (self.root/"runner-args").read_text().splitlines()
                        self.assertEqual(args[args.index("--sim-boot")+1] if "--sim-boot" in args else None, setting)
        local = {name: "" for name in env if name.startswith("HEAVY_BUILD_MINI2_")}
        self.write("sample.json", dict(self.sample, at=time.time()))
        result, lease = build("--needs", "simulator-gui", HEAVY_BUILD_NEED="", HEAVY_BUILD_SIM_BOOT="cold", **local)
        self.assertEqual((result.returncode, lease["simBoot"]["kind"]), (0, "cold"), result.stderr)
        for changes, message in ((dict(HEAVY_BUILD_SIM_BOOT="hot"), "HEAVY_BUILD_SIM_BOOT=none|warm|cold"),
                                 (dict(HEAVY_BUILD_SIM_BOOT=""), "HEAVY_BUILD_SIM_BOOT=none|warm|cold"),
                                 (dict(HEAVY_BUILD_SIM_BOOT="cold", HEAVY_BUILD_NEED="cmake-native"), "requires HEAVY_BUILD_NEED=xcode-ios-sim-compile")):
            result, lease = build(**changes)
            self.assertEqual((result.returncode, lease), (2, None))
            self.assertIn(message, result.stderr)

    def test_portable_build_prefers_devbox_then_mini2_then_main(self):
        import datetime
        import subprocess
        cap = self.configure()
        host = "10.1.0.1"
        with (self.root/"resources.tsv").open("a") as registry:
            registry.write(f"devbox-host-box9\tremote\topen\t-\tworker@{host} caps=cmake-native os=linux arch=x86_64\n")
        registry = self.root/"resources.tsv"
        registry.write_text(registry.read_text().replace(cap, "cmake-native"))
        self.write("mini2-facts.json",dict(at=time.time(),host=mini.HOST,caps=["cmake-native"]))
        self.write("sample.json",dict(self.sample,at=time.time(),load5=0))
        self.write(f"devbox-metrics/{host}.json",dict(at=time.time(),host=host,cores=8,load5=0,
                   memAvailableGiB=100,freeGiB=1000,io_some_avg60=0,io_full_avg10=0))
        self.write("devbox-hosts.json",{host:dict(probedAt=datetime.datetime.now(datetime.timezone.utc).isoformat())})
        rows = self.place("--build-runners","devbox,mini2","--need","cmake-native")["candidates"]
        self.assertEqual([(r["machine"],r["reason"]) for r in rows],
                         [("devbox:"+host,"open"),("mini2","open"),("main","open")])
        self.assertNotIn("--disk-gib", rows[0]["command"])
        self.assertIn("--disk-gib 16", rows[1]["command"])
        node = self.root/"node"
        node.write_text('''#!/bin/sh
set -eu
case "$1" in */devbox-run.mjs) ;; *) exit 44 ;; esac
[ "$2" = --parent-slot ]
[ -d "$RES_DIR/locks/$3.d" ]
[ ! -d "$RES_DIR/locks/heavy-build.d" ]
printf '%s\\n' "$3" > "$RES_DIR/devbox-ran"
''')
        node.chmod(0o755)
        env = dict(self.env, RES_COMMAND=str(self.res), PATH=str(self.root)+":"+self.env["PATH"],
                   HEAVY_BUILD_BY="portable",HEAVY_BUILD_PROJECT="fixture",HEAVY_BUILD_TASK="placement",
                   HEAVY_BUILD_TIMEOUT="0",HEAVY_BUILD_NEED="cmake-native",HEAVY_BUILD_DEVBOX_REPO=str(self.root),
                   HEAVY_BUILD_DEVBOX_COMMAND="make fixture",HEAVY_BUILD_DEVBOX_OUT=str(self.root/"out"))
        wrapper = self.res.parent.parent / "heavy-build.sh"
        result = subprocess.run([str(wrapper),"--","false"],env=env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        slot = (self.root/"devbox-ran").read_text().strip()
        self.assertIn(f"machine=devbox:{host} lease={slot}",result.stdout)
        self.assertFalse((self.root/f"locks/{slot}.d").exists())
        self.assertNotIn("\ttake\theavy-build",(self.root/"log.tsv").read_text())

        # A cancelled wrapper keeps the runner's "lease still held" exit code.
        for kept, expected in ((76, 76), (143, 143)):
            (self.root/"devbox-ran").unlink()
            node.write_text(f'''#!/bin/bash
trap 'exit {kept}' TERM
: > "$7"
printf '%s\\n' "$3" > "$RES_DIR/devbox-ran"
for _ in $(seq 100); do sleep 0.1; done
''')
            child = subprocess.Popen([str(wrapper),"--","false"],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            try:
                deadline = time.monotonic()+10
                while not (self.root/"devbox-ran").exists():
                    self.assertLess(time.monotonic(),deadline)
                    self.assertIsNone(child.poll())
                    time.sleep(.05)
                child.terminate()
                self.assertEqual(child.wait(timeout=10),expected)
            finally:
                if child.poll() is None: child.kill(); child.wait()
            slot = (self.root/"devbox-ran").read_text().strip()
            self.assertTrue((self.root/f"locks/{slot}.d").exists())
            shutil.rmtree(self.root/f"locks/{slot}.d")

        # Bash can reap the runner and lose its status to the cancelling signal,
        # and a signal can also land while the finished runner's log is copied.
        lost = self.root/"lost-runner.sh"
        lost.write_text('''wait() {
  case "$0" in */heavy-build.sh) ;; *) builtin wait "$@"; return ;; esac
  [ -n "${LOSE_RUNNER:-}" ] && [ "$remote_running" = 1 ] && [ "$1" = "$child" ] || { builtin wait "$@"; return; }
  [ -z "${lost_once:-}" ] || return 127
  lost_once=1; builtin wait "$1"; kill -TERM "$$"; return 127
}
''')
        copy = self.root/"cp"
        copy.write_text('#!/bin/sh\n[ -z "${SIGNAL_COPY:-}" ] || kill -TERM "$PPID"\nexec /bin/cp "$@"\n')
        copy.chmod(0o755)
        (self.root/"out").mkdir(exist_ok=True)
        (self.root/"out/shard-1.log").write_text("fixture\n")
        for name, kept, handoff, extra, expected in (
                ("lost, lease kept", True, True, dict(LOSE_RUNNER="1"), 76),
                ("lost, lease returned", False, True, dict(LOSE_RUNNER="1"), 143),
                ("lost before handoff", True, False, dict(LOSE_RUNNER="1"), 143),
                ("signal during log copy", True, True, dict(SIGNAL_COPY="1", HEAVY_BUILD_LOG=str(self.root/"copy.log")), 76)):
            with self.subTest(name):
                node.write_text(f'''#!/bin/bash
case "$1" in */devbox-run.mjs) ;; *) exit 0 ;; esac
[ {int(handoff)} = 0 ] || : > "$7"
printf '%s\\n' "$3" > "$RES_DIR/devbox-ran"
[ {int(kept)} = 1 ] || rm -r "$RES_DIR/locks/$3.d"
exit {76 if kept and handoff else 0}
''')
                result = subprocess.run([str(wrapper),"--","false"],env={**env,"BASH_ENV":str(lost),**extra},
                                        capture_output=True,text=True,timeout=20)
                self.assertEqual(result.returncode,expected,result.stderr)
                slot = (self.root/"devbox-ran").read_text().strip()
                self.assertEqual((self.root/f"locks/{slot}.d").exists(),kept and handoff)
                shutil.rmtree(self.root/f"locks/{slot}.d",ignore_errors=True)

    def test_signing_and_device_pins_record_the_reason(self):
        import subprocess
        self.configure()
        self.write("sample.json",dict(self.sample,at=time.time(),load5=0))
        env = dict(self.env, RES_COMMAND=str(self.res), HEAVY_BUILD_BY="main-only",
                   HEAVY_BUILD_PROJECT="fixture",HEAVY_BUILD_TASK="placement",HEAVY_BUILD_TIMEOUT="0")
        wrapper = self.res.parent.parent / "heavy-build.sh"
        for reason in ("signing", "device"):
            result = subprocess.run([str(wrapper),"--needs",reason,"--","true"],env=env,capture_output=True,text=True,timeout=10)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertIn("build-id=",result.stdout)
            self.assertIn("needs="+reason,(self.root/"log.tsv").read_text())
        result = subprocess.run([str(wrapper),"--","true"],env={**env,"HEAVY_BUILD_PLACE":"local"},
                                capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,2)
        self.assertIn("--needs signing|device",result.stderr)

    def test_registry_capabilities_in_memory(self):
        import runpy
        migrate = runpy.run_path(str(self.source/"place-registry.py"))["migrated"]
        original = b"heavy-build\tslot\topen\t-\tdynamic-local caps=custom\r\nother row\r\n"
        migrated = migrate(original)
        self.assertIn(b"device:iphone8",migrated)
        self.assertIn(b"custom",migrated)
        self.assertTrue(migrated.endswith(b"\r\nother row\r\n"))
        self.assertEqual(migrated,migrate(migrated))

    def test_main_node_after_registry_migration(self):
        import runpy
        migrate = runpy.run_path(str(self.source/"place-registry.py"))["migrated"]
        registry = self.root/"resources.tsv"

        def main_candidate(cap):
            result = self.place("--pin", "main", "--need", cap)
            main = next(row for row in result["candidates"] if row["machine"] == "main")
            return result["chosen"], main["eligible"], main["reason"]

        self.assertEqual(main_candidate("node"), (None, False, "missing-cap:node"))
        registry.write_bytes(migrate(registry.read_bytes()))
        self.assertEqual(main_candidate("node"), ("main", True, "open"))
        unknown = self.cli("place", "--need", "unknown-fixture-cap")
        self.assertEqual(unknown.returncode, 1)
        self.assertIn("unknown capability unknown-fixture-cap; known: ", unknown.stderr)

    def test_independent_controller_failure(self):
        cap = self.configure()
        with (self.root/"resources.tsv").open("a") as f:
            f.write("devbox-host-fault\tremote\topen\t-\tworker@10.1.0.2 caps=node\n")
        (self.root/"box-health.json").write_text("invalid")
        result = self.place("--need",cap)
        self.assertEqual(result["chosen"],"mini2")
        unavailable = self.place("--need","node")
        self.assertIsNone(unavailable["chosen"])
        self.assertIn(("devbox:10.1.0.2","invalid-pool-state"), [(r["machine"],r["reason"]) for r in unavailable["candidates"]])

    def test_main_headroom_preference(self):
        cap = self.configure()
        for load, chosen in [(6, "mini2"), (0, "main")]:
            self.write("sample.json", dict(self.sample, at=time.time(), load5=load, cpuIdleFraction=1-load/14))
            self.assertEqual(self.place("--need", cap)["chosen"], chosen)


if __name__ == "__main__": unittest.main()
