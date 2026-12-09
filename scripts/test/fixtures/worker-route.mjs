import fs from 'node:fs';
import path from 'node:path';

// Call only from mock transports or fixture setup. The real audit remains active.
export function seedFixtureWorkerRoute(args=process.argv.slice(2), env=process.env) {
  const flag=name=>{const at=args.lastIndexOf('--'+name);return at<0?undefined:args[at+1];};
  const accountAt=args.indexOf('--account');
  const command=args.filter((_,i)=>accountAt<0||(i!==accountAt&&i!==accountAt+1))[0];
  if(command!=='start'||!flag('name'))return;
  if(!env.RULES_SHARED)throw Error('mock worker route requires scratch RULES_SHARED');
  const log=env.ROUTE_LOG_FILE||path.join(env.RULES_SHARED,'route-log.jsonl');
  const name=flag('name'),project=flag('project'),now=Date.now();
  let rows=[];
  try {rows=fs.readFileSync(log,'utf8').split('\n').filter(Boolean).map(JSON.parse);} catch(error) {if(error.code!=='ENOENT')throw error;}
  const prior=rows.filter(row=>row.kind==='route'&&row.name===name&&row.t<=now&&row.t>=now-86400000)
    .sort((a,b)=>b.t-a.t)[0];
  const seat=flag('routed-seat')?JSON.parse(flag('routed-seat')):undefined;
  const source=(flag('role')==='second'?prior?.second:prior?.pick)??seat;
  if(prior&&['account','model','effort','sandbox'].every(k=>typeof source?.[k]==='string'))return;
  const account=flag('account')||'main';
  const pick={...source,account:source?.account??account,model:source?.model??flag('model'),
    effort:source?.effort??flag('effort'),sandbox:source?.sandbox??flag('sandbox'),
    company:source?.company??['ttadk','trae','cursor'].includes(account)};
  fs.mkdirSync(path.dirname(log),{recursive:true});
  fs.appendFileSync(log,JSON.stringify({...prior,kind:'route',t:now-1,name,project:prior?.project??project,
    routeId:prior?.routeId??seat?.routeId,category:prior?.category??seat?.category??'lookup',pick,
    ...(flag('role')==='second'?{second:pick}:{})})+'\n');
}
