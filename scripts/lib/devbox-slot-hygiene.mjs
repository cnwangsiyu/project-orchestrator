import fs from 'node:fs';

// Shared by the remote checkout and the per-pin materialization steps. The
// primary runner root may itself be a registered alias (e.g. /srv/devbox-run).
export const slotScopePython = String.raw`
def slot_paths(d):
    root=pathlib.Path(d['root']); selected=pathlib.Path(d.get('treeRoot',root))
    ws=pathlib.Path(d['workspace']); repo=pathlib.Path(d.get('slotRepository',d['repository']))
    if selected!=root and str(selected) not in (d.get('treeConfig') or {}).get('extraRoots',[]):
        raise ValueError('unregistered checkout root: '+str(selected))
    if (not root.is_absolute() or root==pathlib.Path('/') or len(ws.parts)<5 or '..' in ws.parts
        or ws.parents[3]!=selected or ws.parts[-4]!='wt' or ws.name!=d['slot']
        or ws.resolve()!=selected.resolve().joinpath(*ws.parts[-4:])
        or repo!=root.joinpath('repos',*ws.parts[-3:-1]) or repo.resolve()!=root.resolve().joinpath('repos',*ws.parts[-3:-1])):
        raise ValueError('outside generated slot checkout: '+str(ws))
    return ws.resolve(),repo.resolve()

slot_deadline=None
def slot_timeout():
    return max(.001,slot_deadline-time.monotonic()) if slot_deadline is not None else None

def slot_git(tree,*args):
    return subprocess.check_output(['git','-c','submodule.recurse=false','-C',str(tree),*args],timeout=slot_timeout())

def slot_gitpath(tree,flag):
    return pathlib.Path(os.fsdecode(slot_git(tree,'rev-parse','--path-format=absolute',flag)).rstrip('\n')).resolve()

def slot_display(tree):
    workspace=pathlib.Path(d['workspace'])
    return str(workspace/tree.relative_to(workspace.resolve()))

def slot_gitdir(tree,repo,parent=None):
    marker=tree/'.git'
    if marker.is_symlink() or tree.resolve()!=tree or slot_gitpath(tree,'--show-toplevel')!=tree:
        raise ValueError('foreign slot checkout: '+slot_display(tree))
    gd=slot_gitpath(tree,'--absolute-git-dir'); common=slot_gitpath(tree,'--git-common-dir')
    if parent is None:
        if (not marker.is_file() or common!=repo or gd.parent!=repo/'worktrees'
            or pathlib.Path((gd/'gitdir').read_text().rstrip('\n')).resolve()!=marker):
            raise ValueError('foreign slot gitdir: '+str(tree))
        if subprocess.run(['git','-C',str(tree),'symbolic-ref','-q','HEAD'],stdout=subprocess.DEVNULL,timeout=slot_timeout()).returncode!=1:
            raise ValueError('slot HEAD is not detached: '+str(tree))
    elif common!=gd or not (gd==marker or gd.is_relative_to(parent/'modules')):
        raise ValueError('foreign submodule gitdir: '+slot_display(tree))
    elif gd!=marker:
        configured=slot_git(tree,'config','--local','--get','core.worktree').decode().rstrip('\n')
        if (gd/configured).resolve()!=tree: raise ValueError('foreign submodule worktree: '+slot_display(tree))
    if any(row.startswith((b'h ',b's ',b'S ')) for row in slot_git(tree,'ls-files','-v','-z').split(b'\0')):
        raise ValueError('hidden index entries in slot checkout: '+slot_display(tree))
    return gd

def slot_last_commit(ws,receipt):
    """The commit of the last preparation that succeeded. A failed one can leave HEAD on another commit."""
    if receipt.get('commit'): return receipt['commit']
    # An older receipt has no commit, but the first later move of HEAD started there.
    log=slot_gitpath(ws,'--absolute-git-dir')/'logs/HEAD'
    if receipt.get('lastUsed') and log.is_file():
        for line in log.read_text(errors='replace').splitlines():
            if int(line.split('\t')[0].split()[-2])>receipt['lastUsed']: return line.split()[0]
    return slot_git(ws,'rev-parse','HEAD').decode().strip()

def slot_child(parent,rel):
    path=pathlib.PurePosixPath(rel)
    if not path.parts or path.is_absolute() or '..' in path.parts or '.git' in path.parts:
        raise ValueError('invalid submodule path: '+str(parent/rel))
    child=parent/path
    if child.resolve()!=child or (child/'.git').is_symlink(): raise ValueError('symlink submodule: '+slot_display(child))
    return child

def slot_links(tree,pin=None):
    entries=slot_git(tree,'ls-tree','-rz',pin) if pin else slot_git(tree,'ls-files','--stage','-z')
    for entry in entries.split(b'\0'):
        if entry.startswith(b'160000 '):
            info,rel=entry.split(b'\t',1)
            yield os.fsdecode(rel),info.split()[2 if pin else 1].decode()

`;

export const slotHygienePython = slotScopePython + fs.readFileSync(new URL('./devbox_slot_edit_store.py', import.meta.url), 'utf8')
  + fs.readFileSync(new URL('./devbox_nested_usage.py', import.meta.url), 'utf8') + '\n' + fs.readFileSync(new URL('./devbox_slot_nested.py', import.meta.url), 'utf8') + String.raw`

slot_lfs_pointer=re.compile(rb'version https://git-lfs.github.com/spec/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9][0-9]{0,19})\n')

slot_lfs_raw=['-c','filter.lfs.clean=','-c','filter.lfs.process=','-c','filter.lfs.required=false']


def slot_changes(tree,base,flags):
    # Compare raw bytes: with git-lfs installed, its clean filter would hide hydrated files.
    data=slot_git(tree,*slot_lfs_raw,'diff',*flags,'--no-ext-diff','--no-textconv','--no-renames','--raw','--no-abbrev','-z',base,'--').split(b'\0')
    if data.pop()!=b'' or len(data)%2:
        raise ValueError('invalid slot diff records')
    return {os.fsdecode(path):tuple(header[1:].split()) for header,path in zip(data[::2],data[1::2])}


def slot_blob(tree,*args):
    return subprocess.check_output(['git','-C',str(tree),'cat-file',*args],timeout=slot_timeout(),
                                   env=dict(os.environ,GIT_NO_LAZY_FETCH='1'),stderr=subprocess.DEVNULL)


def slot_blob_digest(tree,oid,size):
    if int(slot_blob(tree,'-s',oid))!=size:
        return None
    with subprocess.Popen(['git','-C',str(tree),'cat-file','blob',oid],stdout=subprocess.PIPE,
                          env=dict(os.environ,GIT_NO_LAZY_FETCH='1'),stderr=subprocess.DEVNULL) as read:
        try:
            sha=hashlib.file_digest(read.stdout,'sha256').hexdigest()
            return sha if read.wait(timeout=slot_timeout())==0 else None
        finally:
            if read.poll() is None: read.kill()


def slot_equivalent(tree,tracked,staged):
    rows={}; filtered=[set(),set()]; pointers={}; stamps={}; budget=32768
    for which,changes in enumerate((tracked,staged)):
        for rel,change in changes.items():
            if len(change)!=5: continue
            old_mode,mode,base_oid,oid,status=change
            if status!=b'M' or old_mode!=mode or mode not in (b'100644',b'100755'):
                continue
            try:
                if base_oid not in pointers:
                    pointers[base_oid]=None
                    if int(slot_blob(tree,'-s',base_oid))<=256:
                        raw=slot_blob(tree,'blob',base_oid)
                        match=slot_lfs_pointer.fullmatch(raw)
                        if match: pointers[base_oid]=(raw,match[1].decode(),int(match[2]))
                source=pointers[base_oid]
                if source is None: continue
                raw,digest,size=source
                if which:
                    if slot_blob_digest(tree,oid,size)!=digest: continue
                else:
                    p=tree/rel
                    if p.resolve()!=p: continue
                    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
                    with os.fdopen(fd,'rb') as f:
                        info=os.fstat(fd)
                        if not stat.S_ISREG(info.st_mode) or bool(info.st_mode&0o100)!=(mode==b'100755'):
                            continue
                        if info.st_size==len(raw) and f.read(len(raw))==raw:
                            pass  # The index can have a real edit that the worktree reverted.
                        elif info.st_size==size:
                            f.seek(0)
                            if hashlib.file_digest(f,'sha256').hexdigest()!=digest: continue
                        else: continue
                        if (info.st_ctime_ns!=os.fstat(fd).st_ctime_ns or not os.path.samestat(info,p.lstat())):
                            continue
                # Literal exclude pathspecs, including spaces and Git-quoted names.
                needed=len(os.fsencode(rel))+32
                if needed>budget: continue
                budget-=needed
                filtered[which].add(rel)
                if not which: stamps[rel]=info
                record=rows.setdefault(rel,{'path':rel,'oid':digest,'size':size})
                record['index' if which else 'worktree']=True
            except (OSError,ValueError,subprocess.SubprocessError):
                continue  # No proof: include the real diff.
    return filtered, list(rows.values()), stamps


def slot_archive(tree,ws,d,saved,untracked,origin=None):
    # Stream overlays directly to disk (hydrated worktrees can be large).
    paths=['--','.']+([':(exclude).data'] if tree==ws else [])
    names=slot_git(tree,'ls-files','--others','--exclude-standard','--directory','-z',*paths)
    base=slot_git(tree,'rev-parse','HEAD').decode().strip()
    tracked=slot_changes(tree,base,[])
    staged=slot_changes(tree,base,['--cached'])
    (omit_worktree,omit_index),equivalent,stamps=slot_equivalent(tree,tracked,staged)
    keep_worktree=tracked.keys()-omit_worktree
    keep_index=staged.keys()-omit_index
    # Preserve the index even when the worktree reverted the staged edit.
    same_index=bool(keep_index and keep_worktree and omit_index==omit_worktree and
                    not slot_git(tree,'diff','--no-ext-diff','--no-textconv','--name-only','--ignore-submodules=dirty','-z','--'))
    if not names and not keep_worktree and not keep_index and not equivalent: return []
    root=pathlib.Path(d['root']).resolve(); ctl=pathlib.Path(d['control']); folder=ctl/'slot-edits'
    if ctl.parent.resolve()!=root/'runs' or folder.resolve()!=root/'runs'/ctl.name/'slot-edits':
        raise ValueError('unsafe patch directory: '+str(folder))
    folder.mkdir(mode=0o700,exist_ok=True)
    rel=tree.relative_to(ws).as_posix(); stem=hashlib.sha256(rel.encode()).hexdigest()[:16]+'-'+uuid.uuid4().hex
    with (folder/(stem+'.json')).open('x') as meta:
        os.fchmod(meta.fileno(),0o600)
        json.dump({'version':1,'tree':rel,'base':base,'origin':origin if tree==ws else None,'sameIndex':same_index,
                   'lfsEquivalent':equivalent},meta)
    for changes,omit,flags,suffix in [(keep_worktree,omit_worktree,[],'.patch'),
                                     (keep_index and not same_index,omit_index,['--cached'],'.index.patch')]:
        if not changes: continue
        patch=folder/(stem+suffix)
        excludes=[':(top,literal,exclude)'+rel for rel in sorted(omit)]
        with patch.open('xb') as out:
            os.fchmod(out.fileno(),0o600)
            subprocess.run(['git','-c','diff.algorithm=myers','-c','core.quotePath=true','-C',str(tree),'diff',*flags,
                            '--no-ext-diff','--no-textconv','--no-renames','--binary',base,'--','.',*excludes],
                           stdout=out,check=True,timeout=slot_timeout())
        slot_patch_publish(patch)
        saved.append({'tree':rel,'patch':str(patch),'base':base})
    if names:
        manifest=folder/(stem+'.untracked.zlist')
        with manifest.open('xb') as out:
            os.fchmod(out.fileno(),0o600); out.write(names)
        untracked.append({'tree':rel,'manifest':str(manifest)})
    # Do not let a concurrently changed file disappear under an earlier proof.
    for path,info in stamps.items():
        current=(tree/path).lstat()
        if not os.path.samestat(info,current) or info.st_ctime_ns!=current.st_ctime_ns:
            raise RuntimeError('LFS-equivalent worktree changed during slot capture')
    if omit_index:
        current=slot_changes(tree,base,['--cached'])
        if any(current.get(path)!=staged[path] for path in omit_index):
            raise RuntimeError('LFS-equivalent index changed during slot capture')
    # Files just proven to hold the content of their pointer, not the pointer text.
    return [(row['path'],row['oid']) for row in equivalent
            if row['path'] in stamps and row['size']>256 and stamps[row['path']].st_size==row['size']]


# Hydrated LFS files survive a checkout by rename. Without this every run would write them again.
# The store is in the slot's own worktree directory, so removing the worktree removes it too.
def slot_lfs_store(gd):
    keep=gd/'devbox-lfs'; keep.mkdir(mode=0o700,exist_ok=True)
    if keep.resolve()!=keep: raise ValueError('unsafe LFS store: '+str(keep))
    return keep


def slot_lfs_keep(ws,gd,hydrated):
    keep=slot_lfs_store(gd); disk=os.statvfs(keep)
    wanted={item['oid'] for item in d.get('lfsFiles',[])}
    # A repair leaves pointer text in the tree. It keeps all content for the next run, however full the disk is.
    repair=bool(d.get('repair'))
    # Content no recent run used, or the disk needs the room.
    old=0 if disk.f_bavail*disk.f_frsize<73*1073741824 else 7*86400
    for file in keep.iterdir():
        if not repair and file.name not in wanted and file.lstat().st_ctime<=time.time()-old: file.unlink()
    if keep.lstat().st_dev!=ws.lstat().st_dev: return
    for rel,oid in hydrated:
        if (old or repair or oid in wanted) and (ws/rel).lstat().st_nlink==1: os.replace(ws/rel,keep/oid)


def slot_lfs_place(ws,gd,files):
    keep=slot_lfs_store(gd); missing=[]; placed=[]
    for i,item in enumerate(files):
        target=ws/pathlib.PurePosixPath(item['path']); source=keep/item['oid']
        if not re.fullmatch('[a-f0-9]{64}',item['oid']) or not target.is_relative_to(ws) or target.resolve()!=target:
            raise ValueError('unsafe LFS path: '+item['path'])
        pointer=slot_lfs_pointer.fullmatch(target.read_bytes()) if target.is_file() and target.lstat().st_size<=256 else None
        if not pointer or pointer[1].decode()!=item['oid'] or int(pointer[2])!=item['size']:
            raise ValueError('checkout has no matching LFS pointer: '+item['path'])
        if source.is_symlink() or not source.is_file() or source.stat().st_size!=item['size']:
            missing.append(item['oid']); continue
        with source.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
        if digest!=item['oid']: source.unlink(); missing.append(item['oid']); continue
        shared=any(other['oid']==item['oid'] for other in files[i+1:])
        if shared or source.lstat().st_dev!=target.lstat().st_dev:
            shutil.copyfile(source,target)
            if not shared: source.unlink()
        else: os.replace(source,target)
        target.chmod(0o755 if item['mode']=='100755' else 0o644); placed.append(item['path'])
    if placed:
        # The same index state that applying a binary patch leaves: the content, not the pointer.
        subprocess.run(['git',*slot_lfs_raw,'-C',str(ws),'update-index','-z','--stdin'],check=True,
                       input=b''.join(os.fsencode(rel)+b'\0' for rel in placed))
    return missing

def slot_clean_module(tree,pin):
    # An unchanged detached HEAD does not imply a populated worktree: resetting
    # the parent from a flat directory to a gitlink can just have deleted it.
    if slot_git(tree,'rev-parse','HEAD').decode().strip()!=pin or slot_git(tree,'status','--porcelain','-uno','--ignore-submodules=all'):
        slot_git(tree,'checkout','--detach','--force',pin)
    slot_clean(tree,'--')
    if slot_clear_nested([tree],pathlib.Path(d['workspace']).resolve(),d): slot_clean(tree,'--')
    # Git also reports skipped repositories here. The nested pass has already handled every one that is not ignored.
    pending=[os.fsdecode(row[len(b'Would remove '):]) for row in nested_git(tree,'clean','-nd','--').splitlines() if row.startswith(b'Would remove ')]
    slot_refuse_dirty('submodule still dirty',tree,slot_status(tree,'--untracked-files=all')+pending)
`;
