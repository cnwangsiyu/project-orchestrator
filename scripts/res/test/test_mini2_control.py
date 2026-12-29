import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
sys.dont_write_bytecode = True
import tempfile
import time
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import mini2_control as m
import mini2_monitor as monitor

class Mini2Tests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name); self.now=time.time()
        self.cfg={**m.DEFAULT,"enabled":True,"load5Limit":6,"minAvailableGiB":16}
        m.atomic(self.root/"mini2-config.json",self.cfg)
        (self.root/"resources.tsv").write_text(m.ROW.replace("\tnever\t","\topen\t").rstrip()+" caps=cmake-native\n")
        m.atomic(self.root/"mini2-link.json",dict(at=self.now,link="UP",maintenance=False))
        m.atomic(self.root/"mini2-metrics.json",dict(at=self.now,host=m.HOST,cores=10,totalGiB=32,load5=6,availableGiB=16,freeGiB=28,pressure=1,swapGiB=0,compressorGiB=0))
        m.atomic(self.root/"mini2-facts.json",dict(at=self.now,host=m.HOST,caps=["cmake-native"]))

    def test_admission_boundaries(self):
        self.assertEqual(m.admission(self.root,self.cfg,self.now,disk=8,need=["cmake-native"]),"open")
        self.assertEqual(m.admission(self.root,{**self.cfg,"enabled":False},self.now),"disabled")
        self.assertEqual(m.admission(self.root,{**self.cfg,"maintenance":True},self.now,qualification=True),"maintenance")
        self.assertEqual(m.admission(self.root,self.cfg,self.now,disk=8.01),"disk")
        self.assertEqual(m.admission(self.root,self.cfg,self.now,need=["ios-sim"]),"capability")
        for at in (self.now+1,self.now-m.METRICS_TTL):
            sample=m.read(self.root/"mini2-metrics.json"); sample["at"]=at
            m.atomic(self.root/"mini2-metrics.json",sample)
            self.assertEqual(m.admission(self.root,self.cfg,self.now),"metrics-stale-or-foreign")

    def test_idle_only_claim_rechecks_queue_and_owns_exclusive_lease(self):
        registry=self.root/"resources.tsv"
        registry.write_text(registry.read_text().rstrip()+" dynamic-host\n")
        m.atomic(self.root/"mini2-metrics.json",{**m.read(self.root/"mini2-metrics.json"),
                 "load5":0,"availableGiB":32,"freeGiB":100,"arch":"arm64"})
        args=argparse.Namespace(by="idle",project="fixture",task="fixture",purpose="fixture",pid=os.getpid(),
            timeout=0,qualification="",need="cmake-native",resource="mini2",profile="light",
            cores=1,mem_gib=1,disk_gib=2,idle_only=True)
        waiter=self.root/"mini2-waiters/0000.json"
        m.atomic(waiter,dict(pid=os.getpid(),controller=os.getpid(),cost=[1,1,2],need="cmake-native",bypasses=0))
        with self.assertRaisesRegex(ValueError,"mini2-not-idle"): m.acquire(self.root,args)
        self.assertEqual(m.status(self.root)["queued"],1)
        self.assertFalse(m.lease_holds(self.root))
        waiter.unlink()
        with contextlib.redirect_stdout(io.StringIO()): m.acquire(self.root,args)
        hold=m.lease_holds(self.root)[0]
        self.assertTrue(m.read(hold/"lease.json")["idleOnly"])
        ordinary=argparse.Namespace(**{**vars(args),"by":"ordinary","idle_only":False})
        with self.assertRaisesRegex(ValueError,"exclusive-mini2-run"): m.acquire(self.root,ordinary)
        self.assertTrue((hold/"yield-requested").is_file())
        self.assertEqual(len(m.lease_holds(self.root)),1)

    def test_metric_failures_and_pending(self):
        original=m.read(self.root/"mini2-metrics.json")
        for key,value,reason in [("load5",6.01,"load5"),("availableGiB",15.99,"memory"),("pressure",4,"pressure"),("load5",float("nan"),"invalid-metrics")]:
            m.atomic(self.root/"mini2-metrics.json",{**original,key:value})
            self.assertEqual(m.admission(self.root,self.cfg,self.now),reason)
        m.atomic(self.root/"mini2-metrics.json",original)
        m.atomic(self.root/"mini2-cleanup-pending.json",{})
        self.assertEqual(m.admission(self.root,self.cfg,self.now),"cleanup-pending")

    def test_decaying_load_requires_empty_pool_and_charges_new_peak(self):
        sample={**m.read(self.root/"mini2-metrics.json"),"load5":110,"load1":2,"load1WindowSeconds":60,"availableGiB":24,"freeGiB":100,"arch":"arm64"}
        m.atomic(self.root/"mini2-metrics.json",sample)
        details={}
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(4,2,8),details=details),"open")
        self.assertEqual(details["loadBasis"],"load1-idle")
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(4.01,2,8)),"load")
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(1,9,8)),"memory")
        for short in (None,True,-1,float("nan"),6.01):
            m.atomic(self.root/"mini2-metrics.json",{**sample,"load1":short})
            self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(1,1,8)),"load5")
        m.atomic(self.root/"mini2-metrics.json",sample)
        self.assertEqual(m.admission(self.root,self.cfg,self.now),"load5","legacy route cannot opt into recovery")
        hold=self.root/"locks"/(m.SLOT+".d");hold.mkdir(parents=True)
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(1,1,8)),"load5")
        hold.rmdir()
        m.atomic(self.root/"mini2-pending"/m.SLOT/"pending.json",{})
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(1,1,8)),"load5","uncertain reservations still close recovery")

    def test_session_sweep_uses_guarded_recovery_and_four_run_bound(self):
        candidates=[dict(slot=f"mini2-exec-{i}",runId=f"run-{i}",generation="fixture",out="/fixture",by="fixture") for i in range(1,7)]
        with patch.object(monitor,"pending_reconciles",return_value=candidates) as pending,\
             patch.object(monitor,"stored_lease",return_value=dict(project="fixture-project",task="fixture-task")),\
             patch.object(monitor,"recovery_attempt",side_effect=[None,"host-unreachable",None,"cleanup-not-ready"]) as recover,\
             patch.object(monitor,"record_retry") as retry:
            result=monitor.reconcile_retained(self.root,session_sweep=True)
        pending.assert_called_once_with(self.root,due_only=False)
        self.assertEqual(recover.call_count,4)
        self.assertEqual(retry.call_count,2)
        self.assertEqual(result["released"],2)
        self.assertEqual(result["deferred"],candidates[4:])
        self.assertEqual(result["failures"][0]["project"],"fixture-project")
        self.assertEqual(result["failures"][0]["generation"],"fixture")

    def test_alarm_hysteresis_maintenance_and_generation(self):
        for i,state in enumerate(("DOWN","DOWN","DOWN","UP","UP","UP")):
            result=m.observe(self.root,dict(link=state,reason="fixture"),self.now+i*300)
        self.assertEqual([x["tag"] for x in result["outbox"]],["mini2-down","mini2-up"])
        self.assertFalse(result["maintenance"])
        m.atomic(self.root/"mini2-config.json",{**self.cfg,"maintenance":True,"generation":1})
        before=(self.root/"mini2-link.json").read_bytes()
        result=m.observe(self.root,dict(link="UP"),self.now,generation=0)
        self.assertEqual(result["reason"],"config-changed")
        self.assertEqual(before,(self.root/"mini2-link.json").read_bytes())
        with patch.object(monitor,"observation") as probe:
            monitor.once(self.root)
            probe.assert_called_once_with("maintenance")

    def test_failed_alert_delivery_is_retried(self):
        for i in range(2): m.observe(self.root,dict(link="DOWN",reason="fixture"),self.now+i*300)
        with patch.object(subprocess,"run",side_effect=subprocess.TimeoutExpired("node",15)):
            monitor.deliver(self.root)
        state=m.read(self.root/"mini2-link.json")
        self.assertEqual(state["alert"],"FAILED"); self.assertEqual(len(state["outbox"]),1)
        with patch.object(subprocess,"run",return_value=subprocess.CompletedProcess([],0,b'{"delivered":true}')):
            monitor.deliver(self.root)
        self.assertEqual(m.read(self.root/"mini2-link.json")["outbox"],[])

    def test_monitor_retries_only_exact_stale_leases_on_healthy_tick(self):
        pending=self.root/"mini2-pending"/m.SLOT/"pending.json"
        hold=self.root/"locks"/(m.SLOT+".d")/"lease.json"
        lease=dict(slot=m.SLOT,by="fixture",out=str(self.root/"output"),runId="fixture-run",generation="fixture-gen",
                   project="owner-project",task="owner-task",dispatch="bound",remote_cleanup_required="1",pid=os.getpid(),host=os.uname().nodename)
        m.atomic(hold,lease); m.atomic(pending,dict(lease=lease,at=self.now-60))
        self.assertEqual(m.pending_reconciles(self.root),[])
        with patch.object(m,"local_alive",return_value=False):
            m.atomic(pending,dict(lease={**lease,"generation":"older"}))
            self.assertEqual(m.pending_reconciles(self.root),[])
            self.assertEqual(m.pending_status(self.root,self.now),[dict(slot=m.SLOT,state="unverified")])
            m.atomic(pending,dict(lease=lease,at=self.now-60,reason="cleanup-unconfirmed"))
            rows=m.status(self.root,self.now)["pendingReservations"]
            self.assertEqual(rows,[dict(slot=m.SLOT,state="stale-cleanup",at=m.iso_timestamp(self.now-60),ageSeconds=60,reason="cleanup-unconfirmed",
                                      project="owner-project",task="owner-task",by="fixture",runId="fixture-run")])
            with patch.object(monitor,"observation",return_value=dict(link="UP")),\
                 patch.object(monitor,"recovery_attempt",side_effect=["artifact-rejected:directory",None]) as run,\
                 patch.object(m.time,"time",return_value=self.now) as clock:
                self.assertNotIn("reconciliation", monitor.once(self.root,link_only=True))
                self.assertEqual(monitor.once(self.root)["reconciliation"],dict(released=0,retained=1,
                    failures=[dict(slot=m.SLOT,runId="fixture-run",reason="artifact-rejected:directory")]))
                self.assertEqual(m.status(self.root,self.now)["pendingReservations"][0]["reason"],"artifact-rejected:directory")
                self.assertEqual(monitor.once(self.root)["reconciliation"],dict(released=0,retained=0))
                clock.return_value=self.now+300
                self.assertEqual(monitor.once(self.root)["reconciliation"],dict(released=1,retained=0))
                action,candidate=run.call_args.args[0][-2:]
                self.assertEqual(action,"auto-reconcile")
                self.assertEqual(json.loads(candidate),{k:lease[k] for k in ("out","by","slot","runId","generation")})
                now=self.now+300
                for delay in (600,1200,2400,3600,3600):
                    m.record_retry(self.root,json.loads(candidate),"no-receipt",now)
                    self.assertEqual(m.pending_reconciles(self.root,now+delay-1),[])
                    self.assertEqual(m.pending_reconciles(self.root,now+delay),[json.loads(candidate)])
                    now+=delay

    def test_monitor_timeout_terminates_same_group_child(self):
        pid_file=self.root/"child.pid"
        effect=self.root/"survived"
        child_code="import pathlib,sys,time; time.sleep(1.4); pathlib.Path(sys.argv[1]).touch()"
        parent_code="import pathlib,subprocess,sys; p=subprocess.Popen([sys.executable,'-c',sys.argv[3],sys.argv[2]]); pathlib.Path(sys.argv[1]).write_text(str(p.pid)); p.wait()"
        self.assertEqual(monitor.recovery_attempt([sys.executable,"-c",parent_code,str(pid_file),str(effect),child_code],self.root,timeout=0.7),"recovery-timeout")
        self.assertTrue(pid_file.is_file(),"fixture child was started")
        time.sleep(0.8)
        self.assertFalse(effect.exists(),"owned child must not outlive the timed-out monitor action")

    def test_monitor_discovers_dead_dispatched_hold_even_without_pending_marker(self):
        hold=self.root/"locks"/(m.SLOT+".d")/"lease.json"
        lease=dict(slot=m.SLOT,by="fixture",out=str(self.root/"output"),runId="fixture-run",generation="fixture-gen",
                   dispatch="bound",remote_cleanup_required="1",pid=os.getpid(),host=os.uname().nodename,weights=[1,2,8])
        m.atomic(hold,lease)
        with patch.object(m,"local_alive",return_value=False):
            self.assertEqual([item["runId"] for item in m.pending_reconciles(self.root)],[lease["runId"]])
        self.assertFalse(hold.exists())
        self.assertEqual(m.reservation_leases(self.root),[lease])
        self.assertEqual(m.read(self.root/"mini2-pending"/m.SLOT/"pending.json")["reason"],"dead-holder-remote-unconfirmed")

    def test_extra_probes_cannot_shorten_five_minute_failure_window(self):
        for offset in (0,1,30,299):
            state=m.observe(self.root,dict(link="DOWN",reason="fixture"),self.now+offset)
            self.assertEqual(state["failures"],1); self.assertFalse(state.get("outbox"))
        state=m.observe(self.root,dict(link="DOWN",reason="fixture"),self.now+300)
        self.assertEqual(state["failures"],2); self.assertEqual(len(state["outbox"]),1)

    def test_config_invalid_never_falls_back_open(self):
        for value in ("1",1,None):
            m.atomic(self.root/"mini2-config.json",{**self.cfg,"enabled":value})
            with self.assertRaises(ValueError): m.config(self.root)
        self.assertEqual(m.status(self.root)["reason"],"invalid-config-or-state")

    def take_args(self,**kwargs):
        return argparse.Namespace(by="fixture",project="fixture",task="fixture",purpose="check",pid=os.getpid(),
                                  profile="light",disk_gib=8,timeout=0,qualification="",need="cmake-native",**kwargs)

    def test_301_second_cached_sample_is_refreshed_during_take(self):
        stale=dict(schema=1,host=m.HOST,at=self.now-301,ok=True,arch="arm64",cores=10,totalGiB=32,
                   load1=8,load5=90,load15=90,memAvailableGiB=20,freeGiB=100,pressure=1,swapGiB=0,
                   compressorGiB=0,freeInactiveGiB=20,compressedLogicalGiB=0)
        m.atomic(self.root/"host-samples/latest.json",dict(schema=1,hosts={m.HOST:stale}))
        m.atomic(self.root/"mini2-metrics.json",{**stale,"at":self.now-302,"availableGiB":20})
        (self.root/"machine.conf").write_text("SAMPLE_TTL=180\n")
        refreshed={k:v for k,v in stale.items() if k not in ("schema","host","at","ok")}
        refreshed.update(load5=1.4)
        with patch.object(m.runpy,"run_path",return_value={"collect":lambda *_:refreshed}) as sampler,\
             contextlib.redirect_stdout(io.StringIO()):
            m.acquire(self.root,self.take_args())
        sampler.assert_called_once()
        self.assertEqual(m.metrics(self.root,time.time())["load5"],1.4)
        self.assertTrue((self.root/"locks"/(m.SLOT+".d")).is_dir())

    def test_expired_sample_refresh_error_reports_age_and_does_not_take(self):
        sample=m.read(self.root/"mini2-metrics.json")
        m.atomic(self.root/"mini2-metrics.json",{**sample,"at":self.now-601})
        with patch.object(m,"refresh_metrics",return_value="timeout") as refresh:
            with self.assertRaisesRegex(ValueError,r"metrics-stale-or-foreign \(sample_age=60[1-9]s, refresh_error=timeout\)"):
                m.acquire(self.root,self.take_args())
        refresh.assert_called_once_with(self.root)
        self.assertFalse(m.lease_holds(self.root))
        self.assertFalse(list((self.root/"mini2-waiters").glob("*.json")))

    def test_same_slot_held_and_receipt_required(self):
        with contextlib.redirect_stdout(io.StringIO()): m.acquire(self.root,self.take_args())
        with self.assertRaises(ValueError): m.acquire(self.root,self.take_args())
        lease=m.read(self.root/"locks"/(m.SLOT+".d")/"lease.json")
        self.assertEqual(lease["remote_cleanup_required"],"1")
        env={**os.environ,"RES_DIR":str(self.root),"RULES_SHARED":str(self.root),"PYTHONDONTWRITEBYTECODE":"1"}
        res=Path(__file__).resolve().parents[1]/"res"
        result=subprocess.run([str(res),"return",m.SLOT,"--by","fixture"],env=env,capture_output=True)
        self.assertNotEqual(result.returncode,0)
        self.assertTrue((self.root/"locks"/(m.SLOT+".d")).exists())
        clean=self.root/"clean.json"; m.atomic(clean,dict(clean=True,generation=lease["generation"]))
        result=subprocess.run([str(res),"return",m.SLOT,"--by","fixture","--receipt",str(clean)],env=env,capture_output=True)
        self.assertEqual(result.returncode,0,result.stderr)

    def test_dead_release_requires_receipt_and_dead_local_holder(self):
        res = Path(__file__).resolve().parents[1] / "res"
        hold = self.root / "locks" / (m.SLOT + ".d")
        with contextlib.redirect_stdout(io.StringIO()):
            m.acquire(self.root, self.take_args())
        lease = m.read(hold / "lease.json")
        receipt = self.root / "clean.json"
        m.atomic(receipt, dict(generation=lease["generation"], clean=True))
        def release(pid):
            return subprocess.run([str(res), "release-dead", m.SLOT, "--by", "fixture",
                                   "--pid", str(pid), "--receipt", str(receipt)],
                                  env={**os.environ, "RES_DIR":str(self.root),"RULES_SHARED":str(self.root),"PYTHONDONTWRITEBYTECODE":"1"}, capture_output=True)
        self.assertNotEqual(release(os.getpid()).returncode, 0)
        dead = subprocess.Popen(["/usr/bin/true"])
        dead.wait()
        self.assertNotEqual(release(dead.pid).returncode, 0)
        m.atomic(hold / "lease.json", {**lease, "pid": dead.pid})
        self.assertEqual(release(dead.pid).returncode, 0)
        self.assertFalse(hold.exists())

    def app_receipt(self, platform, name="summary", host=m.HOST, unsigned=True):
        relative = f"{name}/Fixture.app/Info.plist"
        file = self.root / "artifacts" / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        summary = self.root / f"{name}.json"
        data = plistlib.dumps({"CFBundleSupportedPlatforms": [platform]})
        file.write_bytes(data)
        item = dict(path=relative, sha256=hashlib.sha256(data).hexdigest())
        if unsigned is not None:
            item["unsignedApp"] = unsigned
        m.atomic(summary, dict(clean=True, host=host, receipt={"exit": 0}, artifacts=[item]))
        return summary, file

    def test_simulator_capability_requires_verified_simulator_product(self):
        summary, _ = self.app_receipt("iPhoneOS", unsigned=None)
        with self.assertRaises(ValueError): m.verify_simulator_build(summary)
        summary, file = self.app_receipt("iPhoneSimulator", unsigned=None)
        m.verify_simulator_build(summary)
        file.write_bytes(b"changed")
        with self.assertRaises(ValueError): m.verify_simulator_build(summary)

    def test_device_capability_requires_verified_unsigned_device_product(self):
        summary, file = self.app_receipt("iPhoneOS")
        m.verify_device_build(summary)
        for entry in ("_CodeSignature", "embedded.mobileprovision"):
            with self.subTest(entry=entry):
                signing_file = file.parent / entry
                signing_file.touch()
                with self.assertRaises(ValueError): m.verify_device_build(summary)
                signing_file.unlink()
        file.write_bytes(b"changed")
        with self.assertRaises(ValueError): m.verify_device_build(summary)

        for platform, host, unsigned in (("iPhoneSimulator", m.HOST, True),
                                         ("iPhoneOS", "other-host", True),
                                         ("iPhoneOS", m.HOST, False),
                                         ("iPhoneOS", m.HOST, None)):
            with self.subTest(platform=platform, host=host, unsigned=unsigned):
                summary, _ = self.app_receipt(platform, host=host, unsigned=unsigned)
                with self.assertRaises(ValueError): m.verify_device_build(summary)

    def test_configure_device_capability_requires_device_receipt(self):
        simulator, _ = self.app_receipt("iPhoneSimulator", "simulator", unsigned=None)
        device, _ = self.app_receipt("iPhoneOS", "device")
        registry = self.root / "resources.tsv"
        other_row = "other\tremote\topen\t-\tOther host caps=other\r\n"
        with registry.open("a", newline="") as stream:
            stream.write(other_row)
        args = [sys.executable, "-B", str(Path(m.__file__)), "configure", "--enable",
                "--receipt", str(simulator), "--ios-receipt", str(simulator)]

        def configure(*flags):
            return subprocess.run([*args, *flags], env={**os.environ, "RES_DIR":str(self.root),"RULES_SHARED":str(self.root),"PYTHONDONTWRITEBYTECODE":"1"},
                                  capture_output=True, text=True)

        result = configure()
        self.assertEqual(result.returncode, 0, result.stderr)
        before = registry.read_bytes()
        self.assertNotIn(m.DEVICE_CAP.encode(), before)
        self.assertNotEqual(configure("--ios-device-receipt", str(simulator)).returncode, 0)
        self.assertEqual(registry.read_bytes(), before)
        hold = self.root / "locks" / (m.SLOT + ".d")
        hold.mkdir(parents=True)
        self.assertNotEqual(configure("--ios-device-receipt", str(device)).returncode, 0)
        self.assertEqual(registry.read_bytes(), before)
        hold.rmdir()
        result = configure("--ios-device-receipt", str(device))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(registry.read_bytes().splitlines(keepends=True),
                         [before.splitlines()[0] + ("," + m.DEVICE_CAP + "\n").encode(),
                          other_row.encode()])

    def test_qualification_is_task_and_holder_scoped(self):
        q=self.root/"qualification.json"; m.atomic(q,dict(task="mini2-enable",by="fixture",at=self.now,enabled=True)); q.chmod(0o600)
        args=self.take_args(); args.qualification=str(q)
        with self.assertRaises(ValueError): m.acquire(self.root,args)
        args.task="mini2-enable"
        m.atomic(self.root/"mini2-config.json",{**self.cfg,"enabled":False})
        (self.root/"resources.tsv").write_text(m.ROW)
        with contextlib.redirect_stdout(io.StringIO()): m.acquire(self.root,args)
        self.assertFalse(m.config(self.root)["enabled"])
        self.assertIn("\tnever\t",(self.root/"resources.tsv").read_text())

    def test_cli_named_and_pool_disabled(self):
        m.atomic(self.root/"mini2-config.json",{**self.cfg,"enabled":False})
        env={**os.environ,"RES_DIR":str(self.root),"RULES_SHARED":str(self.root),"PYTHONDONTWRITEBYTECODE":"1"}; res=Path(__file__).resolve().parents[1]/"res"
        for action,id in (("take",m.SLOT),("wait",m.SLOT),("wait-pool","mini2")):
            result=subprocess.run([str(res),action,id,"--by","fixture","--project","fixture","--task","fixture","--for","test","--pid",str(os.getpid()),"--profile","light"],env=env,capture_output=True)
            self.assertNotEqual(result.returncode,0)
        self.assertFalse((self.root/"locks"/(m.SLOT+".d")).exists())

class DynamicMini2Tests(unittest.TestCase):
    def setUp(self):
        Mini2Tests.setUp(self)
        registry=self.root/"resources.tsv"
        registry.write_text(registry.read_text().rstrip()+" dynamic-host\n")
        self.sample=dict(at=self.now,host=m.HOST,arch="arm64",cores=10,totalGiB=32,
                         load5=0,availableGiB=32,freeGiB=200,pressure=1,swapGiB=0,compressorGiB=0)
        m.atomic(self.root/"mini2-metrics.json",self.sample)
        self.res=Path(m.__file__).parent/"res"

    def args(self,**updates):
        args=Mini2Tests.take_args(self)
        args.resource="mini2"
        for name,value in updates.items(): setattr(args,name,value)
        return args

    def take(self,**updates):
        output=io.StringIO()
        with contextlib.redirect_stdout(output): m.acquire(self.root,self.args(**updates))
        return json.loads(output.getvalue())

    def cli(self,*args):
        return subprocess.run([str(self.res),*args],env={**os.environ,"RES_DIR":str(self.root),"RULES_SHARED":str(self.root),"PYTHONDONTWRITEBYTECODE":"1"},capture_output=True,text=True)

    def release(self,value):
        file=self.root/(value["slot"]+"-clean.json")
        m.atomic(file,dict(clean=True,generation=value["lease"]["generation"]))
        result=self.cli("return",value["slot"],"--by","fixture","--receipt",str(file))
        self.assertEqual(result.returncode,0,result.stderr)

    def test_idle_recovery_claim_records_basis_and_closes_when_held(self):
        m.atomic(self.root/"mini2-metrics.json",{**self.sample,"load1":2,"load1WindowSeconds":60,"load5":110})
        capacity=json.loads(self.cli("pool-capacity","mini2","--json").stdout)[m.HOST]
        self.assertEqual(capacity["reason"],"open")
        self.assertEqual(capacity["claims"],4)
        value=self.take(cores=4,mem_gib=2)
        self.assertEqual(value["lease"]["loadBasis"],"load1-idle")
        self.assertEqual(value["lease"]["weights"][0],4)
        self.assertEqual(m.admission(self.root,self.cfg,self.now,cost=(1,1,8)),"load5")
        self.release(value)

    def test_fractional_core_requests_charge_whole_workers(self):
        for requested,charged in ((0.25,1),(1.25,2),(4.01,5)):
            self.assertEqual(m.weights(self.args(cores=requested))[0],charged)
            value=self.take(cores=requested)
            self.assertEqual(value["lease"]["weights"][0],charged)
            self.release(value)
        m.atomic(self.root/"locks"/(m.SLOT+".d")/"lease.json",dict(weights=[0.25,1,8]))
        self.assertEqual(m.reserved(self.root),(1,1,8))
        self.assertEqual(m.read(self.root/"locks"/(m.SLOT+".d")/"lease.json")["weights"],[0.25,1,8],"accounting never rewrites old lease evidence")

    def test_concurrent_claims_fit_exact_core_boundary(self):
        command=["wait-pool","mini2","--by","fixture","--project","fixture","--task","fixture",
                 "--for","concurrent","--pid",str(os.getpid()),"--need","cmake-native","--timeout","0.1"]
        with ThreadPoolExecutor(max_workers=8) as pool:
            results=list(pool.map(lambda _:self.cli(*command),range(8)))
        acquired=[json.loads(result.stdout) for result in results if result.returncode==0]
        self.assertEqual(len(acquired),6)
        self.assertEqual(len({value["slot"] for value in acquired}),6)
        self.assertEqual(m.reserved(self.root),(6,6,48))
        value=json.loads(self.cli("pool-capacity","mini2","--json").stdout)[m.HOST]
        self.assertEqual(value["reason"],"load")
        self.assertEqual(value["held"],6); self.assertIsNone(value["slots"])
        for value in acquired:
            resolved=json.loads(self.cli("slot-host",value["slot"]).stdout)
            self.assertEqual(resolved["host"],m.HOST)
            self.release(value)
        self.assertEqual(m.reserved(self.root),(0,0,0))

    def test_isolated_simulator_leases_use_headroom_and_hold_full_weight(self):
        self.cfg.update(load5Limit="derived", minAvailableGiB="derived")
        m.atomic(self.root/"mini2-config.json", self.cfg)
        registry = self.root/"resources.tsv"
        registry.write_text(registry.read_text().replace("caps=cmake-native", "caps=cmake-native,"+m.SIM_CAP))
        m.atomic(self.root/"mini2-facts.json", dict(at=self.now, host=m.HOST, caps=["cmake-native", m.SIM_CAP]))
        sim = dict(need=m.SIM_CAP, sim_boot="cold", isolated_simulators=True, cores=1, mem_gib=1, disk_gib=2)
        ordinary = self.take(cores=1, mem_gib=1, disk_gib=2)
        first = self.take(**sim)
        second = self.take(cores=1, mem_gib=1, disk_gib=2)
        self.assertTrue(first["lease"]["isolatedSimulators"])
        self.assertEqual(first["lease"]["maxBootedSimulators"], 1)
        self.assertEqual(m.reserved(self.root), (10, 10, 20))
        with self.assertRaisesRegex(ValueError, "admission closed: load$"):
            self.take(**sim)
        with self.assertRaisesRegex(ValueError, "admission closed: mini2-not-idle$"):
            self.take(need=m.SIM_CAP, sim_boot="warm")
        self.release(ordinary)
        self.release(second)

        # Two isolated devices are not categorically excluded when a host has
        # sufficient room; memory and disk still close admission independently.
        m.atomic(self.root/"mini2-metrics.json", {**self.sample, "cores": 16, "availableGiB": 19})
        with self.assertRaisesRegex(ValueError, "admission closed: memory$"):
            self.take(**sim)
        m.atomic(self.root/"mini2-metrics.json", {**self.sample, "cores": 16, "freeGiB": 51})
        with self.assertRaisesRegex(ValueError, "admission closed: disk$"):
            self.take(**sim)
        m.atomic(self.root/"mini2-metrics.json", {**self.sample, "cores": 16})
        other = self.take(**sim)
        self.assertNotEqual(first["slot"], other["slot"])
        self.assertEqual(m.reserved(self.root), (16, 16, 32))
        self.release(first)
        self.release(other)
        self.assertEqual(m.reserved(self.root), (0, 0, 0))

    def test_owner_derived_defaults_and_full_lifetime_reservations(self):
        m.atomic(self.root/"mini2-config.json",{**self.cfg,"load5Limit":"derived","minAvailableGiB":"derived"})
        values=[self.take() for _ in range(10)]
        self.assertEqual(m.thresholds(m.config(self.root),self.sample),(10,4))
        with self.assertRaisesRegex(ValueError,"load"): self.take()
        for value in values: self.release(value)
        value=self.take(cores=4,mem_gib=8)
        hold=self.root/"locks"/(value["slot"]+".d")
        run="00000000-0000-0000-0000-000000000001"
        m.atomic(hold/"lease.json",{**value["lease"],"runId":run,"dispatch":"bound"})
        for available,load in ((24,4),(32,0),(24,4)):
            m.atomic(self.root/"mini2-metrics.json",{**self.sample,"availableGiB":available,"load5":load})
            self.assertEqual(m.reserved(self.root),(4,8,8))
        file=self.root/"converged-clean.json"
        m.atomic(file,dict(clean=True,generation=value["lease"]["generation"],runId=run))
        self.assertEqual(self.cli("return",value["slot"],"--by","fixture","--receipt",str(file)).returncode,0)

    def test_memory_and_disk_weight_boundaries(self):
        m.atomic(self.root/"mini2-metrics.json",{**self.sample,"availableGiB":18,"freeGiB":36})
        first=self.take(mem_gib=2,disk_gib=16)
        with self.assertRaisesRegex(ValueError,"memory|disk"): self.take()
        self.release(first)
        for changes,reason in (({"availableGiB":17.99},"memory"),({"freeGiB":35.99},"disk"),({"load5":4.01},"load")):
            m.atomic(self.root/"mini2-metrics.json",{**self.sample,**changes})
            with self.assertRaisesRegex(ValueError,reason): self.take(cores=2,mem_gib=2,disk_gib=16)

    def test_failed_claim_leaves_no_reservation(self):
        original=m.atomic
        def fail(file,value):
            if file.name=="lease.json": raise OSError("fixture failed write")
            original(file,value)
        with patch.object(m,"atomic",side_effect=fail),self.assertRaises(OSError): self.take()
        self.assertFalse(m.lease_holds(self.root)); self.assertEqual(m.reserved(self.root),(0,0,0))
        self.assertFalse(list((self.root/"mini2-waiters").glob("*.json")))

    def test_committed_claim_cannot_remain_a_fifo_head(self):
        root=self.root
        tickets=[]
        class Publication(io.StringIO):
            def write(self,value):
                if value.strip(): tickets.append(list((root/"mini2-waiters").glob("*.json")))
                return super().write(value)
        with contextlib.redirect_stdout(Publication()): m.acquire(self.root,self.args())
        self.assertEqual(tickets,[[]])

    def test_dead_unbound_reclaim_and_pending_lease_preserves_remaining_capacity(self):
        dead=subprocess.Popen(["/usr/bin/true"]); dead.wait()
        first=self.take(); hold=self.root/"locks"/(first["slot"]+".d")
        m.atomic(hold/"lease.json",{**first["lease"],"pid":dead.pid})
        second=self.take()
        self.assertEqual(first["slot"],second["slot"])
        self.assertEqual(m.reserved(self.root),(1,1,8))
        m.atomic(hold/"lease.json",{**second["lease"],"pid":dead.pid,"dispatch":"bound"})
        with m.guard(self.root): m.reap_dead(self.root)
        third=self.take()
        self.assertEqual(third["slot"],"mini2-exec-2")
        self.assertEqual(m.reserved(self.root),(2,2,16))
        pending=json.loads(self.cli("holder",second["slot"]).stdout)
        self.assertEqual(pending["generation"],second["lease"]["generation"])
        self.assertEqual(json.loads(self.cli("slot-host",second["slot"]).stdout)["category"],"LIGHT")
        self.release(second); self.release(third)

    def test_owned_dead_reconcile_never_promotes_another_lease(self):
        first=self.take(); second=self.take()
        own=self.root/"locks"/(first["slot"]+".d")
        other=self.root/"locks"/(second["slot"]+".d")
        dead=subprocess.Popen(["/usr/bin/true"]); dead.wait()
        out=str(self.root/"suite-run")
        run="00000000-0000-0000-0000-000000000001"
        lease={**first["lease"],"pid":dead.pid,"by":"our-run","dispatch":"bound","runId":run,"out":out}
        m.atomic(own/"lease.json",lease)
        m.atomic(other/"lease.json",{**second["lease"],"pid":dead.pid})
        args=("pending-candidate","--by","our-run","--pid",str(dead.pid),"--out",out,"--run-id",run)
        def candidate(generation):
            return subprocess.run([sys.executable,"-B",m.__file__,*args,"--generation",generation],
                env={**os.environ,"RES_DIR":str(self.root)},capture_output=True,text=True)
        mismatch=candidate(second["lease"]["generation"])
        self.assertNotEqual(mismatch.returncode,0)
        self.assertIn("suite runner receipt identity mismatch",mismatch.stderr)
        self.assertTrue(own.exists())
        result=candidate(lease["generation"])
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(json.loads(result.stdout)["slot"],first["slot"])
        self.assertFalse(own.exists())
        self.assertTrue(other.exists(),"the foreign dead lease must not be promoted")

    def test_stale_foreign_unknown_and_pressure_close(self):
        with patch.object(m,"refresh_metrics",return_value="timeout"):
            for changes,reason in (({"at":self.now-m.METRICS_TTL},"metrics-stale"),({"host":"other"},"metrics-stale"),
                                   ({"cores":None},"hardware-mismatch"),({"swapGiB":float("nan")},"invalid-metrics"),
                                   ({"compressorGiB":-1},"invalid-metrics"),({"pressure":2},"pressure")):
                m.atomic(self.root/"mini2-metrics.json",{**self.sample,**changes})
                with self.assertRaisesRegex(ValueError,reason): self.take()
        with self.assertRaises(ValueError): self.take(cores=float("nan"))

    def test_bypass_count_persists_and_stops_at_three(self):
        queue=self.root/"mini2-waiters"; queue.mkdir()
        head=queue/"0000-head.json"
        m.atomic(head,dict(pid=os.getpid(),controller=os.getpid(),host=os.uname().nodename,
                           at=self.now,cost=[4,8,16],need="cmake-native",bypasses=0))
        m.atomic(self.root/"mini2-metrics.json",{**self.sample,"load5":3})
        for count in range(1,4):
            value=self.take(); self.release(value)
            self.assertEqual(m.read(head)["bypasses"],count)
        with self.assertRaisesRegex(ValueError,"fifo"): self.take()
        m.atomic(self.root/"mini2-metrics.json",self.sample)
        with self.assertRaisesRegex(ValueError,"fifo"): self.take()

    def test_priority_passes_normal_waiter_but_not_an_older_priority(self):
        queue=self.root/"mini2-waiters"; queue.mkdir()
        head=queue/"0000-head.json"
        waiter=dict(pid=os.getpid(),controller=os.getpid(),host=os.uname().nodename,
                    at=self.now,cost=[4,8,16],need="cmake-native",bypasses=0)
        m.atomic(head,waiter)
        with self.assertRaisesRegex(ValueError,"fifo"): self.take()
        claimed=self.take(priority=True); self.release(claimed)
        m.atomic(head,{**waiter,"priority":True})
        with self.assertRaisesRegex(ValueError,"fifo"): self.take(priority=True)
        self.assertEqual(list(queue.glob("*.json")), [head])

    def test_cancelled_claim_removes_its_ticket_without_creating_a_lease(self):
        stop=self.root/"stop-claim"; stop.touch()
        with self.assertRaisesRegex(ValueError,"admission cancelled"): self.take(cancel_file=str(stop))
        self.assertEqual(list((self.root/"mini2-waiters").glob("*.json")), [])
        self.assertEqual(list(m.lease_holds(self.root)), [])

    def test_legacy_holder_and_named_id_remain_compatible(self):
        first=self.take(resource=m.SLOT)
        with self.assertRaisesRegex(ValueError,"held"): self.take(resource=m.SLOT)
        hold=self.root/"locks"/(m.SLOT+".d")
        legacy={name:value for name,value in first["lease"].items() if name not in ("weights","dispatch","dynamic","slot")}
        m.atomic(hold/"lease.json",legacy)
        with self.assertRaisesRegex(ValueError,"legacy-or-incomplete-hold"): self.take()
        with self.assertRaisesRegex(ValueError,"legacy-or-incomplete-hold"): self.take(resource="mini2-exec-90")
        capacity=json.loads(self.cli("pool-capacity","mini2","--json").stdout)[m.HOST]
        self.assertEqual(capacity["claims"],0)
        self.release(first)
        after=self.take(); self.release(after)

    def test_migration_exact_rollback_and_dynamic_id_drain(self):
        registry=self.root/"resources.tsv"
        original=(m.ROW.replace("\tnever\t","\topen\t").rstrip()+" caps=cmake-native slots=1\r\nother\tremote\topen\t-\tOther\r\n").encode()
        registry.write_bytes(original); registry.chmod(0o640)
        script=Path(m.__file__).parent.parent/"mini2-host-migrate.py"
        def migration(*flags):
            return subprocess.run([sys.executable,"-B",str(Path(__file__).with_name("migration_fixture.py")),str(script),"--registry",str(registry),*flags],capture_output=True,text=True)
        self.assertEqual(migration().returncode,0); self.assertEqual(registry.read_bytes(),original)
        self.assertEqual(migration("--apply").returncode,0)
        self.assertEqual(registry.stat().st_mode & 0o777,0o640)
        self.assertEqual((self.root/"resources.tsv.pre-mini2-dynamic").read_bytes(),original)
        self.assertEqual(m.config(self.root)["load5Limit"],"derived")
        self.assertEqual(m.config(self.root)["minAvailableGiB"],"derived")
        self.assertNotEqual(migration("--apply").returncode,0)
        first=self.take(); second=self.take()
        self.assertEqual(migration("--rollback").returncode,0)
        self.assertEqual(registry.read_bytes(),original)
        self.assertEqual(m.config(self.root)["load5Limit"],6)
        self.assertEqual(m.config(self.root)["minAvailableGiB"],16)
        self.assertEqual(self.cli("slot-host",second["slot"]).returncode,0)
        with self.assertRaisesRegex(ValueError,"dynamic-leases-draining"): self.take()
        self.release(first); self.release(second)
        self.assertNotEqual(self.cli("slot-host",second["slot"]).returncode,0)
        registry.write_bytes(original+b"# changed\n")
        self.assertEqual(migration("--rollback").returncode,0)
        self.assertEqual(registry.read_bytes(),original+b"# changed\n")


class SimulatorBootAdmissionTests(unittest.TestCase):
    """An empty, quiet host admits a priced boot; every other gate still closes."""
    # at, load1, load5, memAvailableGiB, highest load5 in 300 s: refused with
    # gate "load" on 2026-12-29 while no lease was held (scaled to one clock).
    RECORDED=((1.22,2.05,22.7,2.22),(1.32,2.05,22.7,2.05),(2.45,2.55,22.7,5.5),(3.78,3.1,22.7,5.7),(3.85,2.5,22.7,2.5))

    args=DynamicMini2Tests.args
    take=DynamicMini2Tests.take
    cli=DynamicMini2Tests.cli
    release=DynamicMini2Tests.release

    def setUp(self):
        DynamicMini2Tests.setUp(self)
        m.atomic(self.root/"mini2-config.json",{**self.cfg,"load5Limit":"derived","minAvailableGiB":"derived"})
        registry=self.root/"resources.tsv"
        registry.write_text(registry.read_text().replace("caps=cmake-native","caps=cmake-native,"+m.SIM_CAP))
        m.atomic(self.root/"mini2-facts.json",dict(at=self.now,host=m.HOST,caps=["cmake-native",m.SIM_CAP]))
        self.set()

    def set(self,**changes):
        m.atomic(self.root/"mini2-metrics.json",{**self.sample,"at":time.time(),"load1":1.3,"load5":2.6,"load1WindowSeconds":60,**changes})

    def boot(self,**updates):
        return self.take(**{**dict(need=m.SIM_CAP,cores=2,mem_gib=8,disk_gib=16),**updates})

    def test_recorded_idle_refusals_are_admitted(self):
        host=m.HOST
        folder=self.root/"host-samples/history"/host
        for load1,load5,available,peak in self.RECORDED:
            with self.subTest(load1=load1,peak=peak):
                now=time.time()
                rows=[dict(schema=1,ok=True,host=host,arch="arm64",cores=10,totalGiB=32,at=now-age,load1=load1,load5=five,
                           load15=2,load1WindowSeconds=60,memAvailableGiB=available,freeGiB=824,pressure=1,compressorGiB=6,
                           compressedLogicalGiB=13,swapGiB=0.7,freeInactiveGiB=14)
                      for age,five in ((241,peak),(181,peak),(121,load5),(61,load5),(1,load5))]
                (self.root/"machine.conf").write_text("ADMISSION_WINDOW_SECONDS=300\n")
                folder.mkdir(parents=True,exist_ok=True)
                for file in folder.glob("*"): file.unlink()
                for row in rows:
                    day=m.datetime.datetime.fromtimestamp(row["at"],m.datetime.timezone.utc).date()
                    with (folder/(str(day)+".ndjson")).open("a") as stream: stream.write(json.dumps(row)+"\n")
                m.atomic(self.root/"host-samples/latest.json",dict(schema=1,hosts={host:rows[-1]}))
                details={}
                reason=m.admission(self.root,m.config(self.root),now,16,[m.SIM_CAP],cost=(8,8,16),sim_kind="warm",details=details)
                self.assertEqual(reason,"open")
                self.assertEqual(details["window"]["peakLoad5"],peak)
                self.assertEqual(details["chargedCores"],load1)

    def test_only_a_defaulted_simulator_request_announces_the_new_default(self):
        def notice(**request):
            output=io.StringIO()
            with contextlib.redirect_stderr(output): value=self.take(cores=1,mem_gib=1,disk_gib=2,**request)
            self.release(value)
            return value["lease"],output.getvalue()
        lease,text=notice(need=m.SIM_CAP)
        self.assertEqual(lease["simBoot"]["kind"],"warm")
        self.assertNotIn("refuseSimBoot",lease)
        self.assertEqual(text.count("the default will change to none"),1); self.assertEqual(len(text.splitlines()),1)
        for setting in ("none","warm","cold"):
            lease,text=notice(need=m.SIM_CAP,sim_boot=setting)
            self.assertEqual((lease.get("simBoot",{}).get("kind","none"),text),(setting,""))
            self.assertEqual(lease.get("refuseSimBoot",False),setting=="none")
        lease,text=notice()
        self.assertEqual(("refuseSimBoot" in lease,text),(False,""))

    def test_quiet_boot_owns_the_host_alone(self):
        value=self.boot()
        self.assertEqual(value["lease"]["loadBasis"],"load1-quiet-boot")
        self.assertEqual(value["lease"]["simBoot"]["reserveCores"],10)
        for request in (dict(cores=1,mem_gib=1,disk_gib=2),dict(need=m.SIM_CAP)):
            with self.assertRaisesRegex(ValueError,"exclusive-mini2-run"): self.take(**request)
        self.release(value)

    def test_boot_needs_an_empty_host(self):
        value=self.take(cores=1,mem_gib=1,disk_gib=2)
        with self.assertRaisesRegex(ValueError,"mini2-not-idle"): self.boot()
        with self.assertRaisesRegex(ValueError,"closed: load$"): self.boot(sim_boot="cold",isolated_simulators=True)
        self.release(value)
        m.atomic(self.root/"mini2-pending"/m.SLOT/"pending.json",{})
        with self.assertRaisesRegex(ValueError,"legacy-or-incomplete-hold|mini2-not-idle"): self.boot()

    def test_unknown_cpu_use_and_unproven_quiet_still_refuse(self):
        for changes in (dict(load1=4),dict(load1=8.9),dict(load1=None),dict(load1=True),
                        dict(load1WindowSeconds=None),dict(at=time.time()-m.MONITOR_INTERVAL-1)):
            self.set(**changes)
            with self.subTest(changes=changes),patch.object(m,"refresh_metrics",return_value="timeout"),\
                 self.assertRaisesRegex(ValueError,"closed: load$"): self.boot()
        self.set(load1=4,load5=12)
        with self.assertRaisesRegex(ValueError,"closed: load$"): self.boot()
        self.set(load1=2,load5=12)
        self.release(self.boot())

    def test_memory_disk_pressure_and_declared_cores_still_refuse(self):
        for changes,reason in ((dict(availableGiB=11.9),"memory"),(dict(freeGiB=35.9),"disk"),(dict(pressure=2),"pressure")):
            self.set(**changes)
            with self.subTest(reason=reason),self.assertRaisesRegex(ValueError,"closed: "+reason+"$"): self.boot()
        self.set()
        with self.assertRaisesRegex(ValueError,"closed: load$"): self.boot(cores=11)

    def test_compile_only_and_ordinary_work_keep_the_measured_load(self):
        for request in (dict(need=m.SIM_CAP,sim_boot="none"),{}):
            with self.assertRaisesRegex(ValueError,"closed: load$"): self.take(cores=8,mem_gib=2,**request)
            self.release(self.take(cores=7,mem_gib=2,**request))

    def wait(self,steps,**updates):
        """Run a waiter whose clock step changes the host sample."""
        steps=iter(steps); seen=[]
        def pause(_):
            seen.append(m.status(self.root))
            changes=next(steps,None)
            if changes is None: raise ValueError("fixture stop")
            self.set(**changes)
        output=io.StringIO()
        # Only the waiter's own pause: subprocess waits use the global sleep.
        clock=argparse.Namespace(time=time.time,time_ns=time.time_ns,monotonic=time.monotonic,sleep=pause)
        with patch.object(m,"time",clock),contextlib.redirect_stderr(output):
            try: value=self.boot(timeout=5,**updates)
            except ValueError as error:
                if str(error)!="fixture stop": raise
                value=None
        return value,output.getvalue().splitlines(),seen

    def test_waiter_prints_reason_and_numbers_when_the_reason_changes(self):
        self.set(load1=4.6)
        value,lines,seen=self.wait([dict(load1=5),dict(availableGiB=10),dict()])
        self.assertIn("the default will change to none",lines[0])
        self.assertEqual(lines[1:],[
            "mini2: waiting: load, needs 8 cores for a simulator boot, 2.6 in use, limit 10"
            " (an empty host admits a boot when one-minute load is below 4, now 4.6); compile only? use --sim-boot none",
            "mini2: waiting: memory, needs 8 GiB, 10 GiB available, floor 4 GiB"])
        self.assertIsNotNone(value)
        self.assertEqual([row["reason"] for row in seen],["queued-load","queued-load","queued-memory"])
        self.assertEqual([row["oneCoreReason"] for row in seen],["open"]*3)
        self.assertIn("now 5)",seen[1]["waiters"][0]["detail"],"status keeps the latest numbers")
        self.release(value)
        _,lines,_=self.wait([],sim_boot="warm",cores=11)
        self.assertEqual(lines,["mini2: waiting: load, needs 11 cores for a simulator boot, 1.3 in use, limit 10"])

    def test_status_text_and_capacity_separate_the_queue_from_one_core(self):
        ticket=self.root/"mini2-waiters/0001.json"
        m.atomic(ticket,dict(pid=os.getpid(),controller=os.getpid(),cost=[8,8,16],need=m.SIM_CAP,bypasses=0,at=self.now,
                             project="fixture",task="boot",simKind="warm",waitReason="load",waiting="waiting: load, fixture"))
        text=self.cli("mini2","status").stdout
        self.assertIn(" reason=queued-load ",text); self.assertNotIn(" reason=open ",text)
        self.assertIn('mini2 waiter project="fixture" task="boot"',text); self.assertIn("waiting: load, fixture",text)
        capacity=json.loads(self.cli("pool-capacity","mini2","--json").stdout)[m.HOST]
        self.assertEqual((capacity["reason"],capacity["gate"]),("open","headroom")); self.assertGreater(capacity["claims"],0)
        dead=subprocess.Popen(["/usr/bin/true"]); dead.wait()
        m.atomic(ticket,{**m.read(ticket),"pid":dead.pid})
        self.assertEqual(m.status(self.root)["reason"],"open")


if __name__ == "__main__": unittest.main()
