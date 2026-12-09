import importlib.util
from pathlib import Path
import time
import unittest

spec=importlib.util.spec_from_file_location('sim_boot_cost',Path(__file__).resolve().parents[1]/'sim_boot_cost.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class BootCostTests(unittest.TestCase):
    def lease(self,kind='warm'):
        return dict(weights=[2,8,16],generation='fixture-generation',runId='fixture-run',simBoot=m.sim_boot(kind,10))

    def test_warm_reserves_host_until_actual_phase_and_then_300_seconds(self):
        lease=self.lease()
        self.assertEqual(m.sim_effective_cost(lease,100),[10,8,16])
        started=m.sim_begin(lease,100)
        self.assertEqual(m.sim_effective_cost(started,399.9),[10,8,16])
        self.assertEqual(m.sim_effective_cost(started,400),[2,8,16])
        self.assertEqual(m.sim_admission_cost(lease['weights'],lease['simBoot']),[8,8,16])
        with self.assertRaises(ValueError):m.sim_begin(started,200)

    def test_cold_never_expires_without_matching_settled_receipt(self):
        lease=m.sim_begin(self.lease('cold'),100)
        self.assertEqual(m.sim_effective_cost(lease,10000),[10,8,16])
        receipt=dict(generation='fixture-generation',runId='fixture-run',settled=True,bootStatusExit=0,load1=3.9)
        for change in ({'generation':'other'},{'runId':'other'},{'settled':False},{'bootStatusExit':False},{'load1':4}):
            with self.subTest(change=change),self.assertRaises(ValueError):m.sim_complete(lease,{**receipt,**change},300)
        with self.assertRaises(ValueError):m.sim_complete(lease,receipt,279)
        settled=m.sim_complete(lease,receipt,280)
        self.assertEqual(m.sim_effective_cost(settled,281),[2,8,16])

    def test_invalid_or_future_metadata_closes_pricing(self):
        for change in ({'schema':True},{'reserveCores':float('nan')},{'kind':'unknown'},{'startedAt':101},{'settledAt':1}):
            lease=self.lease();lease['simBoot'].update(change)
            with self.subTest(change=change),self.assertRaises(ValueError):m.sim_effective_cost(lease,100)
        self.assertEqual(m.sim_effective_cost({'weights':[.25,2,0]},100),[.25,2,0])

    def test_alert_grace_is_separate_from_reservation_expiry(self):
        lease=m.sim_begin(self.lease(),100)
        self.assertEqual(m.sim_effective_cost(lease,400),[2,8,16])
        self.assertTrue(m.sim_alert_suppressed(lease,429.9))
        self.assertFalse(m.sim_alert_suppressed(lease,430))
        self.assertFalse(m.sim_alert_suppressed({},100))
        self.assertTrue(m.sim_alert_suppressed(self.lease('cold'),10000))

if __name__=='__main__':unittest.main()
