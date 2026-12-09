import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch,Mock
import uuid

spec=importlib.util.spec_from_file_location('sim_devices',Path(__file__).resolve().parents[1]/'sim_devices.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class SimulatorTests(unittest.TestCase):
    def test_ensure_prewarm_once_reuses_and_refuses_replacement(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary)/'sim';uid=str(uuid.uuid4()).upper();state={'created':False,'value':'Shutdown'};calls=[]
            def sim(directory,*args,**kwargs):
                calls.append(args)
                if args[0]=='create':state['created']=True;return uid
                if args[:2]==('list','devices'):
                    return json.dumps({'devices':{'runtime':[{'name':'kit-fixture','udid':uid,'state':state['value']}]}})
                if args[0]=='shutdown':state['value']='Shutdown';return ''
                raise AssertionError('unexpected simulator operation '+str(args))
            def boot(*args,**kwargs):state['value']='Booted';return dict(bootStatusExit=0,migrationWarning=True,settleSeconds=180)
            with patch.object(m,'sim_command',side_effect=sim),patch.object(m,'resolve_type',return_value=('runtime','type')),\
                 patch.object(m,'boot_settle',side_effect=boot) as warmed,patch.object(m.os,'getloadavg',return_value=(0,0,0)),\
                 patch.object(m.signal,'signal'):
                first=m.ensure_device('fixture',root=root)
                second=m.ensure_device('fixture',root=root)
                self.assertEqual(first['udid'],second['udid']);self.assertTrue(first['prewarmed'])
                self.assertEqual(warmed.call_count,1)
                self.assertEqual(sum(c[0]=='create' for c in calls),1)
                before=(m.project_directory('fixture',root)/'record.json').read_bytes()
                with patch.object(m,'resolve_type',return_value=('other-runtime','type')):
                    with self.assertRaisesRegex(RuntimeError,'mismatch'):m.ensure_device('fixture','other-runtime',root=root)
                self.assertEqual((m.project_directory('fixture',root)/'record.json').read_bytes(),before)
                self.assertFalse(any(c[0] in ('delete','erase','clone') for c in calls))

    def test_ensure_failure_retains_owned_device_and_shuts_it_down(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);uid=str(uuid.uuid4());state={'value':'Shutdown'};calls=[]
            def sim(directory,*args,**kwargs):
                calls.append(args)
                if args[0]=='create':return uid
                if args[:2]==('list','devices'):return json.dumps({'devices':{'runtime':[{'name':'kit-fixture','udid':uid,'state':state['value']}]}})
                if args[0]=='shutdown':state['value']='Shutdown';return ''
                raise AssertionError(args)
            def broken(*_args,**_kwargs):state['value']='Booted';raise RuntimeError('fixture boot failed')
            with patch.object(m,'sim_command',side_effect=sim),patch.object(m,'resolve_type',return_value=('runtime','type')),\
                 patch.object(m,'boot_settle',side_effect=broken),patch.object(m.signal,'signal'):
                with self.assertRaisesRegex(RuntimeError,'boot failed'):m.ensure_device('fixture',root=root)
                row=m.read_record('fixture',root)
                self.assertEqual(row['udid'],uid);self.assertFalse(row['prewarmed']);self.assertEqual(state['value'],'Shutdown')
                self.assertFalse(any(c[0] in ('delete','erase') for c in calls))

    def test_host_lock_is_shared_by_projects_and_never_waits(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary)
            with m.host_serial(root):
                with self.assertRaises(BlockingIOError):
                    with m.host_serial(root):pass

    def test_warm_runs_tests_at_readiness_then_shuts_down_before_price_window_ends(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);directory=m.project_directory('fixture',root)
            directory.mkdir(parents=True);(directory/'devices').mkdir()
            row=dict(schema=1,host=os.uname().nodename,project='fixture',name='kit-fixture',
                     udid=str(uuid.uuid4()),runtime='runtime',deviceType='type',prewarmed=True)
            m.atomic_record(directory/'record.json',row)
            clock={'now':0,'state':'Shutdown'};events=[]
            def boot(_directory,_row,seconds,_deadline):
                self.assertEqual(seconds,180);clock.update(now=180,state='Booted');events.append('ready');return {}
            def wait():clock['now']=200;events.append('tests');return 0
            child=Mock();child.wait.side_effect=wait;child.poll.return_value=0
            def shutdown(*_):clock['state']='Shutdown';events.append('shutdown')
            def sleep(seconds):
                self.assertEqual(clock['state'],'Shutdown');clock['now']+=seconds
            with patch.object(m,'boot_settle',side_effect=boot),patch.object(m,'shutdown_owned',side_effect=shutdown),\
                 patch.object(m.subprocess,'Popen',return_value=child) as launch,patch.object(m.signal,'signal'),\
                 patch.object(m.time,'monotonic',side_effect=lambda:clock['now']),patch.object(m.time,'sleep',side_effect=sleep):
                self.assertEqual(m.run_device('fixture',['compiled-tests'],root),0)
                self.assertEqual(events,['ready','tests','shutdown'])
                self.assertEqual(clock['now'],300)
                self.assertEqual(launch.call_args.kwargs['env']['KIT_SIM_UDID'],row['udid'])

    def test_project_paths_and_owned_records_are_confined(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary)
            for project in ('..','a/b',''):
                with self.assertRaises(ValueError):m.project_directory(project,root)
            self.assertEqual(m.list_devices(root=root),[])

    def test_ensure_refuses_linked_project_parent_before_creating_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary)/'root';outside=Path(temporary)/'outside'
            root.mkdir();outside.mkdir();(root/'projects').symlink_to(outside,target_is_directory=True)
            with self.assertRaisesRegex(RuntimeError,'unsafe simulator project directory'):
                m.ensure_device('fixture',root=root)
            self.assertEqual(list(outside.iterdir()),[])

    def test_booting_state_waits_for_completion_readback(self):
        result=Mock(returncode=0,stdout='',stderr='')
        with patch.object(m,'device_state',side_effect=['Shutdown','Booting','Booted']), \
             patch.object(m,'sim_command'),patch.object(m.subprocess,'run',return_value=result):
            self.assertEqual(m.boot_settle(Path('/fixture'),{'udid':'fixture'},0,m.time.monotonic()+10)['bootStatusExit'],0)

if __name__=='__main__':unittest.main()
