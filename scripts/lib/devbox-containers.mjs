// Containers belong to the Docker daemon, not to the job's process group.
// Shared by the remote cleanup, reconnect, pending, dead-slot and maintenance scripts.
export const containerLabelKey = 'devbox-run.control';
export const containerLabelVariable = 'DEVBOX_RUN_CONTAINER_LABEL';

export const containerPython = String.raw`import subprocess as container_process, shutil as container_shutil, datetime as container_datetime
CONTAINER_LABEL='devbox-run.control'
# Identity, state and mount sources only; never the environment or arguments.
CONTAINER_FORMAT='{"id":{{json .Id}},"name":{{json .Name}},"created":{{json .Created}},"state":{{json .State.Status}},"labels":{{json .Config.Labels}},"mounts":[{{range $i,$m := .Mounts}}{{if $i}},{{end}}{{json $m.Source}}{{end}}]}'
def container_sockets():
    paths=['/var/run/docker.sock','/run/user/'+str(os.getuid())+'/docker.sock']
    endpoint=os.environ.get('DOCKER_HOST','')
    if endpoint.startswith('unix://'): paths.append(endpoint[7:])
    usable={}; denied=False
    for path in paths:
        try:
            if not pathlib.Path(path).is_socket(): continue
        except OSError: continue
        # Without socket access this user's jobs cannot start containers either.
        if os.access(path,os.R_OK|os.W_OK): usable.setdefault(os.path.realpath(path),path)
        else: denied=True
    return list(usable.values()),denied
def container_docker(socket,limit,*args):
    left=limit-time.monotonic()
    if left<=0: raise RuntimeError('Docker did not answer in time')
    cli=container_shutil.which('docker',path=os.environ.get('PATH','')+':/usr/bin:/usr/local/bin')
    if not cli: raise RuntimeError('Docker socket present but no docker command')
    env={key:value for key,value in os.environ.items() if key not in ('DOCKER_HOST','DOCKER_CONTEXT')}
    try: return container_process.run([cli,'-H','unix://'+socket,*args],stdin=container_process.DEVNULL,capture_output=True,text=True,errors='replace',timeout=left,env=env)
    except container_process.TimeoutExpired: raise RuntimeError('Docker did not answer in time')
    except OSError as error: raise RuntimeError('Docker command failed ('+type(error).__name__+')')
def container_time(value):
    try: return container_datetime.datetime.strptime(value[:19]+'+0000','%Y-%m-%dT%H:%M:%S%z').timestamp() if value.endswith('Z') else None
    except (AttributeError,ValueError): return None
def container_rows(limit):
    rows=[]
    for socket in container_sockets()[0]:
        while True:
            listing=container_docker(socket,limit,'ps','-aq','--no-trunc')
            if listing.returncode: raise RuntimeError('Docker refused the container list')
            ids=listing.stdout.split()
            if not ids: break
            detail=container_docker(socket,limit,'inspect','--type','container','--format',CONTAINER_FORMAT,*ids)
            if detail.returncode: time.sleep(.1); continue # One vanished after the list; list again.
            try: found=[json.loads(line) for line in detail.stdout.splitlines() if line.strip()]
            except ValueError: raise RuntimeError('Docker returned unreadable container details')
            if len(found)!=len(ids): raise RuntimeError('Docker returned incomplete container details')
            rows+=[dict(row,socket=socket,owner=(row['labels'] or {}).get(CONTAINER_LABEL),time=container_time(row['created'])) for row in found]
            break
    return rows
def container_mounts(row,base):
    # Only the directory itself or a path in it. A mount of a parent proves nothing.
    bases={pathlib.Path(os.path.normpath(base)),pathlib.Path(os.path.realpath(base))}
    for source in row['mounts']:
        if not source or not source.startswith('/'): continue
        for path in {pathlib.Path(os.path.normpath(source)),pathlib.Path(os.path.realpath(source))}:
            if any(path==parent or path.is_relative_to(parent) for parent in bases): return True
    return False
def container_launched(ctl): return any((ctl/name).exists() for name in ('owner.json','group.json'))
def container_split(ctl,rows):
    # Label first. An unlabelled mount counts only while the slot was exclusive to
    # this run: from its launch until its end. Later holders reuse the same workspace.
    file=ctl/'group.json'; group=json.loads(file.read_text()) if file.exists() else {}
    if group and group.get('run')!=ctl.name: raise RuntimeError('container check run identity mismatch')
    begun=((file if group else ctl/'owner.json').stat().st_mtime)-2
    ends=[(ctl/name).stat().st_mtime+5 for name in ('done.json','containers-clear') if (ctl/name).exists()]
    ended=min(ends) if ends else float('inf')
    workspace=group.get('workspace'); parts=pathlib.Path(workspace or '/').parts[-4:]
    # GC and cache work use the runner root as their workspace; that proves nothing.
    if len(parts)!=4 or parts[0]!='wt' or parts[3]!=group.get('slot'): workspace=None
    owned=[]; unowned=[]
    for row in rows:
        if row['owner']:
            if row['owner']==ctl.name: owned.append(dict(row,proof='label'))
            continue
        here=bool(workspace) and container_mounts(row,workspace)
        during=row['time'] is not None and begun<=row['time']<=ended
        if container_mounts(row,ctl): owned.append(dict(row,proof='run-directory-mount'))
        elif here and during: owned.append(dict(row,proof='workspace-mount'))
        elif here or during: unowned.append(row)
    return owned,unowned
def container_view(rows):
    return [{'id':row['id'][:12],'name':row['name'].lstrip('/'),'state':row['state'],'created':row['created'],**({'proof':row['proof']} if 'proof' in row else {})} for row in rows[:20]]
def containers_left(ctl,seconds):
    if not container_launched(ctl) or not container_sockets()[0]: return []
    return container_split(ctl,container_rows(time.monotonic()+seconds))[0]
def containers_clear(ctl):
    # Records when the slot stopped being exclusive, for a job without done.json.
    if container_launched(ctl) and not (ctl/'containers-clear').exists(): (ctl/'containers-clear').touch()
def remove_run_containers(ctl,limit):
    result={'containers':0,'removedContainers':[],'unownedContainers':[]}
    try:
        if not container_launched(ctl): return result
        sockets,denied=container_sockets()
        if denied: result['dockerAccessDenied']=True
        if sockets:
            result['containers']=None
            owned,unowned=container_split(ctl,container_rows(limit))
            result['unownedContainers']=container_view(unowned); first=owned
            result['containers']=len(owned)
            stopped=set()
            while owned:
                for socket in sockets:
                    mine=[row for row in owned if row['socket']==socket]
                    live=[row['id'] for row in mine if row['state'] in ('running','paused','restarting') and row['id'] not in stopped]
                    stopped.update(live)
                    if live:
                        try: container_docker(socket,min(limit-3,time.monotonic()+7),'stop','-t','4',*live)
                        except RuntimeError: pass # Forced removal below is the second step.
                    if mine: container_docker(socket,limit,'rm','-f',*[row['id'] for row in mine])
                owned,_=container_split(ctl,container_rows(limit)); result['containers']=len(owned)
                if owned: time.sleep(.2)
            result['removedContainers']=container_view(first)
        containers_clear(ctl)
    except Exception as error: result['containerError']=str(error) or type(error).__name__
    return result
def stale_containers(limit,age=86400):
    return [dict(view,run=row['owner']) for row in container_rows(limit) if row['state'] in ('created','exited') and row['time'] is not None and row['time']<time.time()-age for view in container_view([row])]
`;

// The DEVBOX_CLEANUP record of a cleanup reply, if it belongs to this run.
export function cleanupEvidence(stderr, run) {
  const text = /DEVBOX_CLEANUP=(\{[^\n]*\})/.exec(stderr)?.[1];
  let record;
  try { record = text && JSON.parse(text); } catch { return null; }
  return record?.run === run ? record : null;
}
function containerFields(record) {
  return Object.fromEntries(['containers', 'removedContainers', 'unownedContainers', 'dockerAccessDenied', 'containerError']
    .filter(name => record && Object.hasOwn(record, name)).map(name => [name, record[name]]));
}
// Replaces the container fields of a result with those of a newer reply.
export function recordContainers(result, record) {
  delete result.containerError;
  Object.assign(result, containerFields(record));
}
// What a run summary should show: nothing for the usual job without containers.
export function notableContainers(record) {
  const { containers, removedContainers, unownedContainers, dockerAccessDenied, containerError } = record || {};
  return containers || removedContainers?.length || unownedContainers?.length || dockerAccessDenied || containerError ? containerFields(record) : undefined;
}
export function containerReason(record) {
  if (record?.containerError) return `; containers unconfirmed: ${record.containerError}`;
  return record?.containers ? `; ${record.containers} container(s) of this run left` : '';
}
