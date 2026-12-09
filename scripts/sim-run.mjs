#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {remote} from './mini2-run.mjs';
import {redactLogFile} from './lib/log-redaction.mjs';
import {prepareRunOutput} from './lib/masking-scope.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const res=path.join(here,'res/res');
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";

export function simArgs(argv) {
  const action=argv[0];
  if(!['ensure','list','run'].includes(action)) throw Error('res sim ensure|list|run [--project P] [--host mini2|local]');
  const options={action,host:'mini2',cores:2,command:[]};
  for(let i=1;i<argv.length;i++) {
    if(argv[i]==='--') {options.command=argv.slice(i+1);break;}
    if(!['--project','--runtime','--device-type','--host','--cores','--out','--repo','--allowlist','--ref'].includes(argv[i]) || !argv[i+1]) throw Error('invalid simulator option');
    options[argv[i].slice(2).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase())]=argv[++i];
  }
  if(!['mini2','local'].includes(options.host)) throw Error('--host requires mini2 or local');
  if(action!=='list' && !/^[A-Za-z0-9_.-]{1,64}$/.test(options.project||'') || ['.','..'].includes(options.project)) throw Error('--project requires a project slug');
  if(!Number.isFinite(+options.cores) || +options.cores<=0) throw Error('--cores must be positive');
  if(action==='run' && !options.command.length) throw Error('res sim run requires -- COMMAND');
  if(action==='run' && options.host==='mini2' && (!options.repo||!options.allowlist)) throw Error('mini2 simulator runs require --repo and --allowlist for the compiled test inputs');
  return options;
}

export function stageSimSource(directory) {
  fs.mkdirSync(directory,{recursive:true});
  for(const name of ['sim_devices.py','simulator-costs.json']) fs.copyFileSync(path.join(here,'res',name),path.join(directory,name));
  const git=args=>execFileSync('git',args,{cwd:directory,stdio:'pipe'});
  git(['init','-q']);git(['add','sim_devices.py','simulator-costs.json']);
  git(['-c','user.name=Kit simulator','-c','user.email=kit-simulator@example.invalid','-c','commit.gpgsign=false','commit','-qm','Pin shared simulator helper']);
  const allowlist=path.join(path.dirname(directory),'sim-allowlist.json');
  fs.writeFileSync(allowlist,JSON.stringify(['sim_devices.py','simulator-costs.json'])+'\n');
  return {repo:directory,allowlist};
}

async function rows(options) {
  if(options.host==='mini2') return JSON.parse(await remote('sim-list',{project:options.project}));
  const args=['-B',path.join(here,'res/sim_devices.py'),'list',...(options.project?['--project',options.project]:[])];
  return JSON.parse(execFileSync('python3',args,{encoding:'utf8'}));
}

export async function simMain(argv) {
  if (argv[0]==='--help' || argv[0]==='-h') {
    console.log('Usage: res sim ensure|list|run [--project P] [--host mini2|local] [--runtime R] [--device-type T] [--cores N] [--out DIR] [--repo PATH --allowlist JSON --ref REF] [-- COMMAND]');
    return 0;
  }
  const options=simArgs(argv);
  const current=await rows(options);
  if(options.action==='list') {console.log(JSON.stringify(current));return 0;}
  const existing=current.find(row=>row.project===options.project);
  if(options.action==='ensure' && existing?.prewarmed && (!options.runtime||options.runtime===existing.runtime) && (!options.deviceType||options.deviceType===existing.deviceType)) {
    console.log(existing.udid);return 0;
  }
  const shared=process.env.RES_DIR||process.env.RULES_SHARED||path.join(os.homedir(),'.claude/orchestrator/_shared');
  const scope=prepareRunOutput(options.out||path.join(shared,'sim-runs',randomUUID()),{prefix:'sim-run-'});
  const out=scope.directory, log=path.join(out,'wrapper.log'), by='sim-'+process.pid+'-'+randomUUID();
  const source=options.action==='ensure'?stageSimSource(path.join(out,'source')):{repo:options.repo,allowlist:options.allowlist};
  let child,lease;
  const stop=()=>{if(child)child.kill('SIGTERM');};
  for(const sig of ['SIGTERM','SIGINT','SIGHUP']) process.on(sig,stop);
  const parent=process.ppid;
  const watch=setInterval(()=>{try{process.kill(parent,0);}catch{stop();}},1000);
  const resource=async args=>new Promise((resolve,reject)=>{
    let stdout='';
    child=spawn(res,args,{stdio:['ignore','pipe','ignore']});
    child.stdout.on('data',data=>{stdout+=data;});
    child.once('error',reject);child.once('exit',code=>code===0?resolve(stdout):reject(Error('resource command failed: '+args[0])));
  });
  const command=options.action==='ensure' ? ['python3','sim_devices.py','ensure','--project',options.project,
    ...(options.runtime?['--runtime',options.runtime]:[]),...(options.deviceType?['--device-type',options.deviceType]:[])] : options.command;
  const fd=fs.openSync(log,'wx');
  try {
    let executable,args;
    if(options.host==='mini2') {
      executable=process.execPath;
      args=[path.join(here,'mini2-run.mjs'),'--repo',source.repo,'--allowlist',source.allowlist,
        ...(options.ref?['--ref',options.ref]:[]),
        '--project',options.project,'--task','sim-'+options.action,'--by',by,'--out',path.join(out,'runner'),
        '--cores',String(options.cores),'--mem-gib','8','--disk-gib','16','--need','xcode-ios-sim-compile',
        '--sim-boot',options.action==='ensure'?'cold':'warm',
        ...(options.action==='ensure'?['--sim-managed-project',options.project]:[]),
        ...(options.action==='run'?['--sim-project',options.project]:[]),
        '--watch-pid',String(process.pid),'--timeout',options.action==='ensure'?'15':'120','--claim-timeout','30','--',command.map(quote).join(' ')];
    } else {
      const claimed=await resource(['wait-lane','--by',by,'--project',options.project,'--task','sim-'+options.action,
        '--for','managed simulator '+options.action,'--cores',String(options.cores),'--mem-gib','8','--disk-gib','16',
        '--sim-boot',options.action==='ensure'?'cold':'warm','--wrapper','--pid',String(process.pid),'--timeout','30']);
      const id=claimed.match(/^lane=(\S+)$/m)?.[1];if(!id)throw Error('simulator lease receipt missing');
      lease=JSON.parse(execFileSync(res,['holder',id],{encoding:'utf8'}));
      execFileSync(res,['bind',id,'--by',by]);
      execFileSync(res,['sim-boot-start',id,'--by',by,'--generation',lease.generation]);
      executable='python3';args=[path.join(here,'res/sim_devices.py'),options.action,'--project',options.project,
        ...(options.runtime?['--runtime',options.runtime]:[]),...(options.deviceType?['--device-type',options.deviceType]:[]),
        ...(options.action==='run'?['--',...options.command]:[])];
    }
    const code=await new Promise((resolve,reject)=>{
      child=spawn(executable,args,{cwd:process.cwd(),stdio:['ignore',fd,fd]});
      child.once('error',reject);child.once('exit',value=>resolve(value??1));
    });
    redactLogFile(log,{force:true,scope});
    const after=await rows(options);
    if(after.length!==1 || after[0].state!=='Shutdown') throw Error('UNVERIFIED simulator shutdown; reservation retained');
    if(code===0) console.log(options.action==='ensure'?after[0].udid:JSON.stringify({exit:0,udid:after[0].udid,state:after[0].state,out}));
    return code;
  } finally {
    try {
      fs.closeSync(fd);
      if(lease) {
        const after=await rows(options);
        if(after.length===1 && after[0].state==='Shutdown') await resource(['return',lease.ownerId,'--by',by,'--note','managed simulator shutdown verified']);
      } else if(options.host==='local') {
        await resource(['return-build','--by',by,'--pid',String(process.pid)]);
      }
    } finally {
      clearInterval(watch);
      for(const sig of ['SIGTERM','SIGINT','SIGHUP']) process.off(sig,stop);
    }
  }
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  simMain(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(error=>{console.error(error.message);process.exitCode=1;});
}
