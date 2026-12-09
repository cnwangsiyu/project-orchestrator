import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {simArgs,stageSimSource} from '../sim-run.mjs';
import {args as miniArgs,remoteSource} from '../mini2-run.mjs';

assert.deepEqual(simArgs(['list']).action,'list');
assert.throws(()=>simArgs(['ensure']),/project/);
assert.throws(()=>simArgs(['run','--project','P','--','true']),/repo/);
assert.equal(simArgs(['run','--host','local','--project','P','--','true']).command[0],'true');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'kit-sim-fixture-'));
try {
  const staged=stageSimSource(path.join(root,'source'));
  assert.deepEqual(JSON.parse(fs.readFileSync(staged.allowlist,'utf8')),['sim_devices.py','simulator-costs.json']);
  assert.equal(execFileSync('git',['-C',staged.repo,'ls-files'],{encoding:'utf8'}).trim().split('\n').length,2);
  const normal=['--repo',staged.repo,'--allowlist',staged.allowlist,'--project','P','--task','test','--by','fixture'];
  const parsed=miniArgs([...normal,'--sim-project','P','--','true']);
  assert.equal(parsed.simBoot,'warm');assert.ok(parsed.need.includes('xcode-ios-sim-compile'));
  assert.throws(()=>miniArgs([...normal,'--sim-boot','invalid','--','true']),/sim-boot/);
  execFileSync('python3',['-B','-c',"namespace={'__name__':'fixture'};exec(__import__('sys').stdin.read(),namespace);assert callable(namespace['sim_boot_active']);assert 'SIM_DEVICE_SOURCE' in namespace"],{input:remoteSource()});
} finally {fs.rmSync(root,{recursive:true,force:true});}
console.log('PASS simulator CLI, pinned helper source and embedded boot policy');
