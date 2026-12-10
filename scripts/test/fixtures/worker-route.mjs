import fs from 'node:fs';
import path from 'node:path';
import { isRouteDecision, nameMatches } from '../../lib/global-rules.mjs';

// Call only from mock transports or fixture setup. The real audit remains active.
export function seedFixtureWorkerRoute(args=process.argv.slice(2), env=process.env) {
  const flag=name=>{const at=args.lastIndexOf('--'+name);return at<0?undefined:args[at+1];};
  const accountAt=args.indexOf('--account');
  const command=args.filter((_,i)=>accountAt<0||(i!==accountAt&&i!==accountAt+1))[0];
  if(command!=='start'||!flag('name'))return;
  if(!env.RULES_SHARED)throw Error('mock worker route requires scratch RULES_SHARED');
  const log=env.ROUTE_LOG_FILE||path.join(env.RULES_SHARED,'route-log.jsonl');
  const name=flag('name'),project=flag('project')??env.ORCHESTRATOR_PROJECT,now=Date.now();
  let rows=[];
  try {rows=fs.readFileSync(log,'utf8').split('\n').filter(Boolean).map(JSON.parse);} catch(error) {if(error.code!=='ENOENT')throw error;}
  const seat=flag('routed-seat')?JSON.parse(flag('routed-seat')):undefined;
  // A separately named second seat already has an audited parent route. Do
  // not synthesize a newer route that strips its accepted artifact and scope.
  if (flag('role') === 'second' && seat?.routeId && rows.some(row => isRouteDecision(row)
    && row.routeId === seat.routeId && row.second && nameMatches(name, row, project))) return;
  const prior=rows.filter(row=>isRouteDecision(row)&&row.name===name&&row.t<=now&&row.t>=now-86400000
    &&(!seat?.routeId||row.routeId===seat.routeId)).sort((a,b)=>b.t-a.t)[0];
  const account=flag('account')||'main';
  const pick={account,model:flag('model'),effort:flag('effort'),sandbox:flag('sandbox'),
    company:['ttadk','trae','cursor'].includes(account)};
  for(const field of ['account','model','effort','sandbox'])
    if(typeof pick[field]!=='string')throw Error('mock worker route lacks '+field);
  fs.mkdirSync(path.dirname(log),{recursive:true});
  const record={...prior,kind:'route',t:now,name,project:project??prior?.project,
    routeId:seat?.routeId??prior?.routeId,category:seat?.category??prior?.category??(flag('route-args')&&JSON.parse(flag('route-args'))[0])??'lookup',pick,
    ...(flag('role')==='second'?{second:pick}:{})};
  // Frozen fixture clocks can tie the old record; replace that mock decision.
  fs.writeFileSync(log,[...rows.filter(row=>row!==prior),record].map(row=>JSON.stringify(row)).join('\n')+'\n');
}
