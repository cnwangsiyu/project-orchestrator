import concurrent.futures
import fcntl
import json
import os
from pathlib import Path
import subprocess
import shutil
import sys
sys.dont_write_bytecode = True
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import local_control as local


class LocalCapacityTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.res=Path(__file__).resolve().parents[1]/"res"
        self.source=self.res.parent.parent
        self.original=("heavy-build\tslot\topen\t-\tFull build\n"+"".join(f"heavy-lane-{i}\tslot\topen\t-\tLocal lane\n" for i in range(1,4))).encode()
        (self.root/"resources.tsv").write_bytes(self.original.replace(b"Full build",b"Full build dynamic-local"))
        (self.root/"machine.conf").write_text("# fixture\n")
        self.sample=dict(at=time.time(),host=os.uname().nodename,cores=14,totalGiB=64,load5=0,cpuIdleFraction=1,
                         availableGiB=64,pressure=1,freeGiB=1000,swapGiB=0,compressorGiB=0)
        self.write("sample.json",self.sample)
        self.env={**os.environ,"RES_DIR":str(self.root),"RULES_SHARED":str(self.root),
                  "PYTHONDONTWRITEBYTECODE":"1","RES_TEST_LOCAL_SAMPLE":str(self.root/"sample.json")}
        if sys.platform == "linux":
            # Legacy-holder return still uses the Darwin shlock contract. The
            # res harness already provides this same isolated compatibility fixture.
            binary=self.root/"bin"; binary.mkdir()
            shutil.copy2(self.res.parent/"test/fixtures/shlock",binary/"shlock")
            (binary/"shlock").chmod(0o755)
            self.env["PATH"]=str(binary)+os.pathsep+self.env["PATH"]
            self.env["RES_TEST_ROOT"]=str(self.root)

    def write(self,name,value):
        (self.root/name).parent.mkdir(parents=True,exist_ok=True)
        (self.root/name).write_text(json.dumps(value))

    def cli(self,*args,env=None):
        return subprocess.run([str(self.res),*args],env={**self.env,**(env or {})},capture_output=True,text=True,timeout=10)

    def args(self,by,profile=None):
        checkout=self.root/by; checkout.mkdir(exist_ok=True); (checkout/".git").mkdir(exist_ok=True)
        values=["--by",by,"--project",by,"--task","local","--for","fixture","--pid",str(os.getpid()),"--checkout",str(checkout)]
        if profile: values += ["--profile",profile]
        return values

    def take(self,by,profile=None,*extra):
        sample=json.loads((self.root/"sample.json").read_text())
        self.write("sample.json",{**sample,"at":time.time()})
        result=self.cli("take-build",*self.args(by,profile),*extra)
        self.assertEqual(result.returncode,0,result.stderr)
        values=dict(line.split("=",1) for line in result.stdout.splitlines() if "=" in line)
        return values

    def release(self,by):
        result=self.cli("return-build","--by",by,"--pid",str(os.getpid()))
        self.assertEqual(result.returncode,0,result.stderr)

    def capacity(self,pool="local"):
        result=self.cli("pool-capacity",pool)
        self.assertEqual(result.returncode,0,result.stderr)
        return json.loads(result.stdout)[os.uname().nodename]

    def test_concurrent_heavy_and_light_claims_exceed_numbered_lanes(self):
        requests=[self.args("job-"+str(i)) for i in range(6)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results=list(pool.map(lambda args:self.cli("wait-build",*args,"--timeout","0.05"),requests))
        self.sample["at"]=time.time(); self.write("sample.json",self.sample)
        successful=[i for i,result in enumerate(results) if result.returncode==0]
        self.assertEqual(len(successful),3)
        value=self.capacity(); self.assertEqual(value["memoryFloorGiB"],7.68)
        self.assertEqual(value["loadLimit"],14); self.assertEqual(value["reserved"],[12,24,48])
        fourth=self.take("fourth","light")
        self.assertEqual(fourth["build-lane"],"heavy-lane-4")
        self.assertEqual(self.cli("slot-host","heavy-lane-4").returncode,0)
        self.assertEqual(self.capacity("local-light")["claims"],0)
        for i in successful: self.release("job-"+str(i))
        self.release("fourth")
        self.assertFalse(list((self.root/"locks").glob("*.d")))

    def test_short_window_admits_after_load_spike_and_reports_busy_headroom(self):
        self.write("sample.json",{**self.sample,"load5":30,"cpuIdleFraction":0.8})
        self.take("idle-after-spike","heavy","--wrapper")
        self.take("parallel","heavy","--wrapper")
        self.write("sample.json",{**self.sample,"at":time.time(),"load5":0,"cpuIdleFraction":0.25})
        refused=self.cli("take-build",*self.args("busy"))
        self.assertNotEqual(refused.returncode,0)
        self.assertIn("load (idle_cores=3.5 requested_cores=4 margin_cores=1",refused.stderr)
        self.assertIn("reserved_cores=8 starting_cores=8 admitted_builds=2",refused.stderr)
        self.release("idle-after-spike"); self.release("parallel")

    def test_stale_or_missing_cpu_window_closes(self):
        for changes in ({"cpuWindowAt":time.time()-10},{"cpuIdleFraction":None},{"cpuIdleFraction":1.1}):
            self.write("sample.json",{**self.sample,"at":time.time(),**changes})
            value=self.capacity()
            self.assertEqual(value["gate"],"METRICS_UNAVAILABLE")
            self.assertIn("CPU idle window",value["reason"])

    def test_real_memory_boundary_pressure_and_stale_close(self):
        for changes,reason in (({"availableGiB":15.67},"memory"),({"pressure":2},"pressure"),
                               ({"pressure":4},"pressure"),({"at":time.time()-5},"stale"),
                               ({"host":"foreign"},"foreign"),({"freeGiB":35.99},"disk"),
                               ({"availableGiB":float("nan")},"invalid-metrics")):
            self.write("sample.json",{**self.sample,"at":time.time(),**changes})
            result=self.cli("take-build",*self.args("closed"))
            self.assertNotEqual(result.returncode,0)
            self.assertIn(reason,result.stderr)
        self.write("sample.json",{**self.sample,"at":time.time(),"availableGiB":15.68,"freeGiB":36})
        self.take("boundary"); self.release("boundary")

    def test_kind_defaults_derive_from_hardware(self):
        for profile,expected in (("heavy",3),("medium",6),("light",13)):
            result=self.cli("pool-capacity","local","--profile",profile)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)[os.uname().nodename]["claims"],expected)
        self.write("sample.json",{**self.sample,"cores":8,"totalGiB":32,"availableGiB":32})
        value=self.capacity(); self.assertEqual(value["claims"],3)
        self.assertEqual(value["memoryFloorGiB"],4)
        self.assertEqual(value["loadLimit"],8)

    def test_status_lists_claims_not_registry_rows_with_or_without_devices(self):
        registry=self.root/"resources.tsv"
        for extra in (b"",b"fixture-phone\tdevice\tnever\tunused-fixture\tfixture\n"):
            registry.write_bytes(self.original.replace(b"Full build",b"Full build dynamic-local")+extra)
            self.write("sample.json",{**self.sample,"at":time.time()})
            empty=self.cli("status")
            self.assertEqual(empty.returncode,0,empty.stderr)
            self.assertIn("No active local claims.",empty.stdout)
            self.assertNotIn("heavy-lane-",empty.stdout)
            build=self.take("builder","light")
            take=self.cli("wait-lane",*self.args("laneuser","medium"),"--lane","heavy-lane-12")
            self.assertEqual(take.returncode,0,take.stderr)
            result=self.cli("status")
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertIn('Local capacity:',result.stdout)
            self.assertIn('"gate": "headroom"',result.stdout)
            self.assertIn('"reserved": [3, 6, 10]',result.stdout)
            self.assertRegex(result.stdout,r'(?m)^heavy-build +slot .*builder \(builder/local\).*profile=light cores=1 mem_gib=2 lane=heavy-lane-1')
            self.assertRegex(result.stdout,r'(?m)^heavy-lane-12 +slot .*laneuser \(laneuser/local\).*profile=medium cores=2 mem_gib=4')
            self.assertNotRegex(result.stdout,r'(?m)^heavy-lane-[123]\s')
            self.assertIn("build=heavy-build",self.cli("status",build["build-lane"]).stdout)
            self.assertNotIn("laneuser",self.cli("status",build["build-lane"]).stdout)
            self.release("builder")
            self.assertEqual(self.cli("return","heavy-lane-12","--by","laneuser").returncode,0)

    def test_prune_is_guarded_exact_and_idempotent(self):
        registry=self.root/"resources.tsv"
        host=b"heavy-build\tslot\topen\t-\tFull build dynamic-local\n"
        unrelated=b"# preserve CRLF\r\nheavy-lane-12\tslot\topen\t-\tUnrelated\nother\tcheckout\topen\t-\tUnterminated"
        original=host+self.original.split(b"\n",1)[1]+unrelated
        registry.write_bytes(original); registry.chmod(0o640)
        backup=self.root/"backup.tsv"
        journal=self.root/"log.tsv"
        def migrate(*args):
            return subprocess.run([sys.executable,"-B",str(Path(__file__).with_name("migration_fixture.py")),
                str(self.source/"local-host-migrate.py"),"--registry",str(registry),"--backup",str(backup),
                "--prune-legacy-lanes",*args],env=self.env,capture_output=True,text=True,timeout=10)
        preview=migrate(); self.assertEqual(preview.returncode,0,preview.stderr)
        self.assertIn("Would remove only heavy-lane-1, heavy-lane-2, heavy-lane-3",preview.stdout)
        self.assertFalse(backup.exists()); self.assertEqual(registry.read_bytes(),original)
        self.assertFalse(journal.exists())
        with (self.root/".local-allocator-switch.guard").open("a") as allocator:
            fcntl.flock(allocator,fcntl.LOCK_SH)
            busy=migrate("--apply"); self.assertEqual(busy.returncode,2,busy.stderr)
            self.assertIn("allocator selection/transaction active",busy.stderr)
        partial=self.root/"locks/heavy-lane-3.d"
        partial.mkdir(parents=True)
        self.assertIn("return these holds",migrate("--apply").stderr)
        self.assertFalse(backup.exists()); self.assertEqual(registry.read_bytes(),original)
        partial.rmdir()
        duplicate=self.original.split(b"\n",2)[1]+b"\n"
        registry.write_bytes(original+ b"\n"+duplicate)
        self.assertIn("duplicate or unexpected",migrate("--apply").stderr)
        self.assertFalse(backup.exists())
        registry.write_bytes(original)
        build=self.take("before-migration","light","--wrapper")
        busy=migrate("--apply"); self.assertEqual(busy.returncode,2,busy.stderr)
        self.assertIn("return these holds",busy.stderr); self.assertFalse(backup.exists())
        self.assertEqual(registry.read_bytes(),original)
        self.assertEqual(self.cli("return",build["build-lane"],"--by","before-migration").returncode,0)
        self.release("before-migration")
        backup.write_bytes(b"preserve existing backup")
        refused=migrate("--apply"); self.assertEqual(refused.returncode,2,refused.stderr)
        self.assertEqual(backup.read_bytes(),b"preserve existing backup"); self.assertEqual(registry.read_bytes(),original)
        backup.unlink()
        registry.write_bytes(original.replace(b" dynamic-local",b""))
        self.assertIn("must already be dynamic",migrate("--apply").stderr)
        registry.write_bytes(original)
        journal_before=journal.read_bytes()
        applied=migrate("--apply"); self.assertEqual(applied.returncode,0,applied.stderr)
        self.assertIn("Verified removed only",applied.stdout)
        self.assertEqual(backup.read_bytes(),original)
        self.assertEqual(backup.stat().st_mode & 0o777,0o600)
        self.assertEqual(registry.read_bytes(),host+unrelated)
        self.assertEqual(registry.stat().st_mode & 0o777,0o640)
        inode=registry.stat().st_ino
        self.assertIn("no legacy local lane rows remain",migrate("--apply").stdout)
        self.assertEqual(registry.stat().st_ino,inode)
        self.assertTrue(journal.read_bytes().startswith(journal_before))
        rows=journal.read_bytes()[len(journal_before):].decode().splitlines()
        self.assertEqual(len(rows),1)
        _,event,resource,owner,detail=rows[0].split("\t")
        self.assertEqual((event,resource,detail),("registry-prune","heavy-lane-1..3","removed=heavy-lane-1, heavy-lane-2, heavy-lane-3"))
        self.assertTrue(owner)
        self.write("sample.json",{**self.sample,"at":time.time()})
        build=self.take("after-migration","light","--wrapper")
        self.assertEqual(build["build-lane"],"heavy-lane-1")
        holder=self.cli("holder",build["build-lane"],"--by","after-migration")
        self.assertEqual(holder.returncode,0,holder.stderr)
        self.assertEqual(json.loads(holder.stdout)["by"],"after-migration")
        self.assertEqual(self.cli("bind",build["build-lane"],"--by","after-migration").returncode,0)
        self.assertEqual(self.cli("return",build["build-lane"],"--by","after-migration").returncode,0)
        self.release("after-migration")

    def test_local_rollback_refuses_pruned_lanes_until_restored(self):
        for custom in (False,True):
            with self.subTest(custom_prune_backup=custom):
                root=self.root/str(custom); root.mkdir()
                registry=root/"resources.tsv"; registry.write_bytes(self.original)
                config=root/"machine.conf"; config.write_bytes(b"# fixture\n")
                prune_backup=root/("custom-lanes.tsv" if custom else "resources.tsv.pre-local-lane-prune")
                def migrate(*args):
                    return subprocess.run([sys.executable,"-B",str(Path(__file__).with_name("migration_fixture.py")),
                        str(self.source/"local-host-migrate.py"),"--registry",str(registry),*args],
                        env=self.env,capture_output=True,text=True,timeout=10)
                result=migrate("--apply"); self.assertEqual(result.returncode,0,result.stderr)
                migrated=registry.read_bytes(); migrated_config=config.read_bytes()
                extra=["--backup",str(prune_backup)] if custom else []
                result=migrate("--prune-legacy-lanes","--apply",*extra); self.assertEqual(result.returncode,0,result.stderr)
                pruned=registry.read_bytes()
                if not custom:
                    result=migrate("--rollback","--backup",str(root/"absent-migration-backup"))
                    self.assertEqual(result.returncode,2,result.stderr)
                    self.assertIn(str(prune_backup),result.stderr)
                for current in (pruned,pruned+self.original.splitlines(keepends=True)[1]):
                    registry.write_bytes(current)
                    result=migrate("--rollback"); self.assertEqual(result.returncode,2,result.stderr)
                    self.assertIn("rollback would leave legacy lane rows missing",result.stderr)
                    self.assertIn("the prune's --backup path" if custom else str(prune_backup),result.stderr)
                    self.assertEqual(registry.read_bytes(),current)
                    self.assertEqual(config.read_bytes(),migrated_config)
                self.assertEqual(prune_backup.read_bytes(),migrated)
                registry.write_bytes(migrated)
                result=migrate("--rollback"); self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual(registry.read_bytes(),self.original)
                self.assertEqual(config.read_bytes(),b"# fixture\n")

    def test_force_return_only_reclaims_an_unpublished_unpaired_dynamic_lane(self):
        registry=self.root/"resources.tsv"
        registry.write_bytes(registry.read_bytes().splitlines(keepends=True)[0])
        hold=self.root/"locks/heavy-lane-1.d"; hold.mkdir(parents=True)
        args=("return","heavy-lane-1","--by","owner")
        force=("--force","--note","interrupted publication")
        for flags in ((),("--force",)):
            result=self.cli(*args,*flags); self.assertEqual(result.returncode,2,result.stderr)
            self.assertTrue(hold.is_dir())
        self.assertEqual(self.capacity()["gate"],"legacy-or-incomplete-hold")
        result=self.cli(*args,*force); self.assertEqual(result.returncode,0,result.stderr)
        self.assertFalse(hold.exists())
        self.assertEqual(self.capacity()["gate"],"headroom")
        self.assertIn("\treclaim\theavy-lane-1\towner\tincomplete lane hold: interrupted publication\n",(self.root/"log.tsv").read_text())

        build=self.take("builder","light")
        self.assertEqual(build["build-lane"],"heavy-lane-1")
        result=self.cli(*args,*force); self.assertIn("owned by another wrapper",result.stderr)
        for name in ("lease.json","info"): (hold/name).unlink()
        result=self.cli(*args,*force); self.assertIn("belongs to a build pair",result.stderr)
        self.assertTrue(hold.is_dir())

    def test_invalid_config_never_uses_last_good_for_admission(self):
        (self.root/"machine.conf").write_text("LOCAL_MIN_AVAILABLE_GIB=40\n")
        self.write("sample.json",{**self.sample,"availableGiB":47.99})
        result=self.cli("take-build",*self.args("reserve"))
        self.assertNotEqual(result.returncode,0); self.assertIn("memory",result.stderr)
        (self.root/"machine.conf").write_text("LOCAL_MIN_AVAILABLE_GIB=NaN\n")
        result=self.cli("take-build",*self.args("invalid"))
        self.assertNotEqual(result.returncode,0)
        self.assertEqual(self.capacity()["claims"],0)

    def test_publication_failure_has_no_partial_pair_or_reservation(self):
        result=self.cli("take-build",*self.args("fail"),env={"RES_TEST_LOCAL_FAIL_AFTER_HOLD":"1"})
        self.assertNotEqual(result.returncode,0); self.assertIn("injected",result.stderr)
        self.assertFalse(list((self.root/"locks").glob("*.d")))
        self.assertFalse(list((self.root/"local-waiters").glob("*.json")))
        self.assertEqual(self.capacity()["reserved"],[0,0,0])

    def test_bounded_bypass_and_fitting_head(self):
        self.write("local-waiters/0000-head.json",dict(pid=os.getpid(),controller=os.getpid(),cost=[8,16,16],bypasses=0))
        self.write("sample.json",{**self.sample,"load5":9,"cpuIdleFraction":0.4})
        for count in range(1,4):
            self.take("small-"+str(count),"light"); self.release("small-"+str(count))
            self.assertEqual(json.loads((self.root/"local-waiters/0000-head.json").read_text())["bypasses"],count)
        self.write("sample.json",{**self.sample,"at":time.time(),"load5":9,"cpuIdleFraction":0.4})
        result=self.cli("take-build",*self.args("fourth","light"))
        self.assertNotEqual(result.returncode,0); self.assertIn("fifo",result.stderr)
        self.write("sample.json",{**self.sample,"at":time.time()})
        result=self.cli("take-build",*self.args("fitting","light"))
        self.assertNotEqual(result.returncode,0); self.assertIn("fifo",result.stderr)

    def test_checkout_collision_and_legacy_holder_compatibility(self):
        # This case tests holder compatibility, not the five-second sample TTL.
        (self.root/"machine.conf").write_text("LOCAL_METRICS_TTL_SECONDS=30\n")
        self.take("same")
        args=self.args("other"); args[-1]=str(self.root/"same")
        result=self.cli("take-build",*args)
        self.assertNotEqual(result.returncode,0); self.assertIn("checkout-held",result.stderr)
        self.release("same")
        old=self.root/"locks/heavy-build.d"; old.mkdir()
        (old/"info").write_text(f"by\tlegacy\npid\t{os.getpid()}\nhost\t{os.uname().nodename}\n")
        result=self.cli("take-build",*self.args("new"))
        self.assertNotEqual(result.returncode,0); self.assertIn("legacy-or-incomplete-hold",result.stderr)
        result=self.cli("wait-lane",*self.args("new-light","light"),"--lane","heavy-lane-90")
        self.assertNotEqual(result.returncode,0); self.assertIn("legacy-or-incomplete-hold",result.stderr)
        self.assertEqual(self.capacity("local-light")["claims"],0)
        result=self.cli("return-build","--by","legacy")
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertFalse(old.exists())
        self.take("after-legacy-return","light"); self.release("after-legacy-return")

    def test_dead_unbound_reclaim_and_bound_work_keeps_its_reservation(self):
        dead=subprocess.Popen(["/usr/bin/true"]); dead.wait()
        values=self.take("dead","light","--wrapper")
        file=self.root/"locks"/(values["build-id"]+".d")/"lease.json"
        lease=json.loads(file.read_text()); self.write(str(file.relative_to(self.root)),{**lease,"pid":dead.pid})
        metadata=file.parent/"info"
        metadata.write_text(metadata.read_text().replace("pid\t"+str(os.getpid())+"\n","pid\t"+str(dead.pid)+"\n"))
        self.take("successor","light"); self.release("successor")
        self.assertFalse(file.exists())
        values=self.take("busy","heavy","--wrapper")
        self.assertEqual(self.cli("bind",values["build-id"],"--by","busy").returncode,0)
        file=self.root/"locks"/(values["build-id"]+".d")/"lease.json"
        lease=json.loads(file.read_text()); self.write(str(file.relative_to(self.root)),{**lease,"pid":dead.pid})
        metadata=file.parent/"info"
        metadata.write_text(metadata.read_text().replace("pid\t"+str(os.getpid())+"\n","pid\t"+str(dead.pid)+"\n"))
        child=subprocess.Popen([sys.executable,"-B","-c","import time; time.sleep(10)"],cwd=self.root/"busy")
        try:
            self.take("parallel","light")
            self.assertTrue(file.exists())
            self.assertTrue(json.loads(file.read_text())["pending"])
            self.assertEqual(self.capacity()["reserved"],[5,10,18])
            self.release("parallel")
        finally: child.terminate(); child.wait(timeout=5)
        self.take("after-cleanup","light"); self.release("after-cleanup")
        self.assertFalse(file.exists())

    def test_materialized_claim_retains_its_full_declared_reservation(self):
        values=self.take("visible","heavy","--wrapper")
        self.assertEqual(self.cli("bind",values["build-id"],"--by","visible").returncode,0)
        self.write("sample.json",{**self.sample,"load5":4,"availableGiB":56})
        self.assertEqual(self.capacity()["reserved"],[4,8,16])
        self.release("visible")

    def test_interrupted_wait_has_no_holds_or_queue_leak(self):
        self.write("sample.json",{**self.sample,"pressure":2})
        child=subprocess.Popen([str(self.res),"wait-build",*self.args("waiting"),"--timeout","1"],env=self.env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            deadline=time.time()+5
            while not list((self.root/"local-waiters").glob("*.json")) and time.time()<deadline: time.sleep(0.02)
            with (self.root/"kit-suites"/"builds-waiting.lock").open("a") as marker:
                with self.assertRaises(BlockingIOError): fcntl.flock(marker,fcntl.LOCK_EX|fcntl.LOCK_NB)
                child.terminate(); child.communicate(timeout=5)
                fcntl.flock(marker,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.assertFalse(list((self.root/"locks").glob("*.d")))
            self.assertFalse(list((self.root/"local-waiters").glob("*.json")))
        finally:
            if child.poll() is None: child.kill(); child.communicate(timeout=5)

    def test_two_migrations_can_roll_back_in_either_order(self):
        mini="mini2-exec-1\tremote\topen\t-\tSecond Mac mini bytedance@Bytedances-Mac-mini.local caps=cmake-native\n"
        (self.root/"resources.tsv").write_bytes(self.original+mini.encode())
        config=dict(enabled=True,maintenance=False,load5Limit=6,minAvailableGiB=16,minFreeGiB=20,owner="fixture",generation=0)
        self.write("mini2-config.json",config)
        for first in ("mini2","local"):
            # Each order starts from the same exact original data and uses
            # separate named backups, without removing any other's artifacts.
            backups={kind:self.root/(kind+"-"+first+".backup") for kind in ("mini2","local")}
            def migration(kind,action):
                return subprocess.run([sys.executable,"-B",str(Path(__file__).with_name("migration_fixture.py")),str(self.source/(kind+"-host-migrate.py")),"--registry",str(self.root/"resources.tsv"),"--backup",str(backups[kind]),action],capture_output=True,text=True)
            for kind in ("mini2","local"):
                result=migration(kind,"--apply"); self.assertEqual(result.returncode,0,result.stderr)
            self.take("during-"+first,"light")
            result=migration(first,"--rollback"); self.assertEqual(result.returncode,0,result.stderr)
            other="local" if first=="mini2" else "mini2"
            content=(self.root/"resources.tsv").read_text()
            self.assertIn("dynamic-local" if other=="local" else "dynamic-host",content)
            self.release("during-"+first)
            result=migration(other,"--rollback"); self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual((self.root/"resources.tsv").read_bytes(),self.original+mini.encode())
            self.assertEqual(json.loads((self.root/"mini2-config.json").read_text()),config)
            self.assertEqual((self.root/"machine.conf").read_text(),"# fixture\n")

    def test_wrapper_accepts_fourth_lane_and_returns_its_exact_pair(self):
        for index in range(3): self.take("hold-"+str(index),"light")
        wrapper=self.source/"heavy-build.sh"
        env={**self.env,"RES_COMMAND":str(self.res),"HEAVY_BUILD_BY":"wrapped","HEAVY_BUILD_PROJECT":"wrapped","HEAVY_BUILD_TASK":"local","HEAVY_BUILD_PROFILE":"light","HEAVY_BUILD_TIMEOUT":"0"}
        result=subprocess.run(["/bin/bash",str(wrapper),"--needs","private-inputs","--","/usr/bin/true"],env=env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        self.assertIn("build-lane=heavy-lane-4",result.stdout)
        self.assertFalse((self.root/"locks/heavy-lane-4.d").exists())
        for index in range(3): self.release("hold-"+str(index))

    def lane(self,by,*extra):
        self.write("sample.json",{**self.sample,"at":time.time()})
        return self.cli("wait-lane",*self.args(by,"light"),"--timeout","0",*extra)

    def test_cold_boot_phase_commands_end_the_exclusive_hold(self):
        granted=self.lane("sim","--sim-boot","cold")
        self.assertEqual(granted.returncode,0,granted.stderr)
        lease=json.loads(self.cli("holder","heavy-lane-1").stdout)
        def blocked():
            refused=self.lane("other")
            self.assertEqual(refused.returncode,2)
            self.assertIn("simulator-boot-exclusive",refused.stderr)
            return refused.stderr
        self.assertIn("heavy-lane-1 (by sim) holds a cold simulator boot, not started; the host stays exclusive until"
                      " it runs res sim-boot-start and it runs res sim-boot-complete, or it returns the lease",blocked())
        owner=["heavy-lane-1","--by","sim","--generation",lease["generation"]]
        started=self.cli("sim-boot-start",*owner)
        self.assertEqual(started.returncode,0,started.stderr)
        self.assertRegex(blocked(),r"cold simulator boot, started \d+ s ago; .* until it runs res sim-boot-complete, or")
        receipt=dict(generation=lease["generation"],runId=lease["runId"],settled=True,bootStatusExit=0,load1=2)
        self.write("receipt.json",receipt)
        early=self.cli("sim-boot-complete",*owner,"--receipt",str(self.root/"receipt.json"))
        self.assertEqual(early.returncode,2,"a boot settles after at least 180 s")
        file=self.root/"locks/heavy-lane-1.d/lease.json"
        value=json.loads(file.read_text()); value["simBoot"]["startedAt"]-=181; file.write_text(json.dumps(value))
        done=self.cli("sim-boot-complete",*owner,"--receipt",str(self.root/"receipt.json"))
        self.assertEqual(done.returncode,0,done.stderr)
        self.assertEqual(self.lane("other").returncode,0)

    def test_unstarted_boot_blocks_until_return(self):
        self.assertEqual(self.lane("sim","--sim-boot","warm").returncode,0)
        file=self.root/"locks/heavy-lane-1.d/lease.json"
        value=json.loads(file.read_text()); value["start"]-=7200; file.write_text(json.dumps(value))
        self.assertIn("warm simulator boot, not started",self.lane("other").stderr)
        value["simBoot"]["startedAt"]=time.time()-301; file.write_text(json.dumps(value))
        self.assertEqual(self.lane("other").returncode,0)
        self.release("other")
        value["simBoot"]["startedAt"]=None; file.write_text(json.dumps(value))
        self.release("sim")
        self.assertEqual(self.lane("other").returncode,0)

    def test_code_backup_bundles_helpers_for_runnable_rollback(self):
        backup=self.root/"code-backup"; backup.mkdir()
        for name in ("res","host_records.py","host_samples.py","dynamic_capacity.py","devbox_disk.py","sim_boot_cost.py","simulator-costs.json","mini2_control.py","mini2_link.py","mini2_monitor.py","local_control.py"):
            shutil.copy2(self.res.parent/name,backup/name)
        result=subprocess.run([str(backup/"res"),"pool-capacity","local"],env=self.env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout)[os.uname().nodename]["claims"],3)
        result=subprocess.run([str(backup/"res"),"devbox-registry"],env=self.env,capture_output=True,text=True,timeout=10)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertIsInstance(json.loads(result.stdout),list)

    def test_partial_sample_refreshes_for_preflight_and_admission(self):
        self.write("sample.json",{**self.sample,"compressorGiB":None})
        self.write("retry.json",{**self.sample,"at":time.time()})
        env={"RES_TEST_LOCAL_REFRESH_SAMPLE":str(self.root/"retry.json")}
        checked=self.cli("pool-capacity","local-light",env=env)
        self.assertEqual(checked.returncode,0,checked.stderr)
        self.assertEqual(json.loads(checked.stdout)[os.uname().nodename]["gate"],"headroom")
        result=self.cli("wait-lane",*self.args("qr-refresh","light"),env=env)
        self.assertEqual(result.returncode,0,result.stderr)
        self.release("qr-refresh")

    def test_refresh_failure_and_bad_configuration_are_distinct(self):
        self.write("sample.json",{**self.sample,"freeGiB":None})
        value=self.capacity()
        self.assertEqual(value["gate"],"METRICS_UNAVAILABLE")
        self.assertIn("freeGiB; refresh: fixture refresh unavailable",value["reason"])
        result=self.cli("wait-lane",*self.args("qr-closed","light"))
        self.assertEqual(result.returncode,2)
        self.assertIn("METRICS_UNAVAILABLE: invalid-metrics field freeGiB; refresh:",result.stderr)
        self.assertFalse(list((self.root/"locks").glob("*.d")))
        self.assertFalse(list((self.root/"local-waiters").glob("*.json")))
        (self.root/"machine.conf").write_text("LOCAL_LIGHT_CORES=invalid\n")
        value=self.capacity()
        self.assertEqual(value["gate"],"invalid-config")
        self.assertIn("machine.conf:",value["reason"])
        self.assertIn("LOCAL_LIGHT_CORES",value["reason"])
        self.assertNotIn("refresh",value["reason"])

    def test_light_cost_fits_with_2_2_idle_and_heavy_does_not(self):
        self.take("existing","heavy")
        hold=self.root/"locks/heavy-build.d/lease.json"
        self.write(str(hold.relative_to(self.root)),{**json.loads(hold.read_text()),"start":time.time()-60})
        self.write("sample.json",{**self.sample,"at":time.time(),"cpuIdleFraction":2.2/14,"load5":24.6})
        heavy=self.cli("wait-lane",*self.args("unpriced"))
        self.assertEqual(heavy.returncode,2)
        self.assertIn("undeclared claim cost: wait-lane by=unpriced project=unpriced task=local; using heavy",heavy.stderr)
        self.assertIn("busy: load (idle_cores=2.2 requested_cores=4 margin_cores=1",heavy.stderr)
        self.assertIn('holders=[{"id":"heavy-build","by":"existing","cores":4}]',heavy.stderr)
        light=self.cli("wait-lane",*self.args("qr","light"),"--cores","1","--mem-gib","2")
        self.assertEqual(light.returncode,0,light.stderr)
        self.assertNotIn("undeclared",light.stderr)
        self.assertEqual(self.capacity("local-light")["reserved"],[5,10,18])
        blocked=self.cli("wait-lane",*self.args("qr-second","light"))
        self.assertEqual(blocked.returncode,2)
        self.assertIn("busy: load (idle_cores=2.2 requested_cores=1 margin_cores=1",blocked.stderr)
        self.assertIn('"by":"qr","cores":1',blocked.stderr)
        self.assertNotIn("waiting:",blocked.stderr)
        waited=self.cli("wait-lane",*self.args("qr-third","light"),"--timeout","0.05")
        lines=[line for line in waited.stderr.splitlines() if line.startswith("res local: waiting: ")]
        self.assertEqual(len(lines),1,waited.stderr)
        self.assertIn("waiting: load (idle_cores=2.2 requested_cores=1 margin_cores=1",lines[0])
        self.release("qr")
        self.release("existing")


class CpuRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.now=0
        self.delays=[]
        wall=lambda: 1800000000+self.now
        clock=SimpleNamespace(monotonic=lambda:self.now,time=wall,time_ns=lambda:int(wall()*1e9),sleep=self.advance)
        (self.root/"resources.tsv").write_text("heavy-build\tslot\topen\t-\tdynamic-local\n")
        (self.root/"machine.conf").write_text("# fixture\n")
        (self.root/"locks").mkdir()
        (self.root/"host-samples").mkdir()
        self.host=os.uname().nodename
        row=dict(at=wall(),host=self.host,ok=True,schema=1,arch="arm64",cores=14,totalGiB=64,load1=1,load5=3,load15=1,
                 memAvailableGiB=42,pressure=1,freeGiB=100,swapGiB=0,compressorGiB=0,compressedLogicalGiB=0,freeInactiveGiB=28)
        (self.root/"host-samples/latest.json").write_text(json.dumps(dict(schema=1,hosts={self.host:row})))
        self.cfg=local.DEFAULTS
        self.decision=self.stub(patch.object(local,"decision"))
        self.stub(patch.object(local,"helpers",return_value={"memory_probe":lambda *a,**k:dict(memory="NORMAL")}))
        self.stub(patch.object(local,"time",clock))
        self.stub(patch.object(local,"fixture_file",return_value=None))
        self.stub(patch.object(local,"configuration",return_value=(self.cfg,{})))
        self.stub(patch.object(local,"process_start",return_value="fixture"))
        self.stub(patch.object(local,"reap"))
        self.stub(patch.dict(os.environ,{"RES_PLACEMENT_REQUEST":""}))

    def stub(self,patcher):
        mocked=patcher.start()
        self.addCleanup(patcher.stop)
        return mocked

    def advance(self,delay):
        self.delays.append(delay)
        self.now+=delay

    def wait_build(self,budget):
        args=SimpleNamespace(action="wait-build",resource="",timeout=budget/60,by="fixture",project="fixture",task="cpu",
                             purpose="fixture",pid=os.getpid(),checkout=str(self.root),profile="medium",cores=None,
                             mem_gib=None,disk_gib=None,lane="",wrapper=True,need="")
        local.acquire(self.root,args)

    def test_fresh_shared_host_sample_without_cpu_uses_native_deltas(self):
        ticks=[(900,0,100,0),(910,0,190,0),(940,0,260,0),(960,0,340,0)]
        slow=subprocess.TimeoutExpired("/usr/bin/top",8)
        with patch.object(local,"cpu_ticks",side_effect=ticks),patch.object(local.subprocess,"check_output",side_effect=slow) as top:
            sample=local.sample_with_refresh(self.root,self.cfg,{})
        top.assert_not_called()
        self.assertEqual(sample["cpuIdleFraction"],0.7)
        self.assertEqual(sample["cpuWindowAt"]-sample["cpuWindowStart"],3)
        self.assertEqual((sample["sampleSource"],sample["cpuWindowSource"]),("shared","mach"))
        self.assertEqual([sample[k] for k in ("load5","availableGiB","pressure","freeGiB")],[3,42,1,100])

    def test_slow_top_then_native_recovery_admits_within_wait_budget(self):
        def slow_top(command,*,timeout,**kwargs):
            self.assertEqual(command[0],"/usr/bin/top")
            self.advance(timeout)
            raise subprocess.TimeoutExpired(command,timeout)
        unready=ValueError("native CPU counters unavailable")
        ticks=[unready,unready,(0,0,0,0),(10,0,90,0),(20,0,180,0),(30,0,270,0)]
        with patch.object(local,"cpu_ticks",side_effect=ticks),patch.object(local.subprocess,"check_output",side_effect=slow_top) as top:
            self.wait_build(15)
        self.assertEqual([c.kwargs["timeout"] for c in top.call_args_list],[8,2])
        self.assertEqual(self.delays,[8,2,0.25,1,1,1])
        self.decision.assert_called_once()
        self.assertEqual(self.decision.call_args.args[6:8],("open",True))
        self.assertTrue((self.root/"locks/heavy-build.d/lease.json").exists())
        self.assertTrue((self.root/"locks/heavy-lane-1.d/lease.json").exists())
        self.assertFalse(list((self.root/"local-waiters").glob("*.json")))

    def test_missing_metrics_retry_with_backoff_until_budget_is_exhausted(self):
        with patch.object(local,"measured",return_value={}) as measured,patch.object(local,"refresh_metrics",side_effect=TimeoutError) as refresh:
            with self.assertRaisesRegex(local.MetricsUnavailable,r"wait budget exhausted after 3 .*missing or unreadable sample; refresh: probe timed out"):
                self.wait_build(1)
        self.assertEqual((measured.call_count,refresh.call_count),(3,3))
        self.assertEqual(self.delays,[0.25,0.5,0.25])
        self.decision.assert_called_once()
        self.assertEqual(self.decision.call_args.args[6:8],("METRICS_UNAVAILABLE",False))
        self.assertFalse(list((self.root/"locks").glob("*.d")))
        self.assertFalse(list((self.root/"local-waiters").glob("*.json")))

    def test_slow_top_cannot_overrun_the_positive_wait_budget(self):
        def timeout(command,*,timeout,**kwargs):
            self.advance(timeout)
            raise subprocess.TimeoutExpired(command,timeout)
        with patch.object(local,"cpu_ticks",side_effect=ValueError("native unavailable")),\
             patch.object(local.subprocess,"check_output",side_effect=timeout) as top:
            with self.assertRaisesRegex(local.MetricsUnavailable,r"wait budget exhausted .*top CPU: probe timed out"):
                self.wait_build(4)
        self.assertEqual(top.call_args.kwargs["timeout"],4)
        self.assertEqual(self.delays,[4])
        self.assertFalse(list((self.root/"locks").glob("*.d")))


if __name__=="__main__": unittest.main()
