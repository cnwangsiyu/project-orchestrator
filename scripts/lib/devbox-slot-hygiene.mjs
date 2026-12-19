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

export const slotHygienePython = slotScopePython + String.raw`
import hashlib, uuid

def slot_archive(tree,ws,d,saved,untracked,origin=None):
    # Stream overlays directly to disk (hydrated worktrees can be large).
    paths=['--','.']+([':(exclude).data'] if tree==ws else [])
    names=slot_git(tree,'ls-files','--others','--exclude-standard','--directory','-z',*paths)
    base=slot_git(tree,'rev-parse','HEAD').decode().strip()
    tracked=slot_git(tree,'diff','--no-ext-diff','--no-textconv','--name-only','-z',base,'--')
    # Preserve the index even when the worktree matches it or reverts it.
    staged=slot_git(tree,'diff','--cached','--name-only','-z',base,'--')
    same_index=bool(staged and tracked and not slot_git(tree,'diff','--no-ext-diff','--no-textconv','--name-only','--ignore-submodules=dirty','-z','--'))
    if not names and not tracked and not staged: return
    root=pathlib.Path(d['root']).resolve(); ctl=pathlib.Path(d['control']); folder=ctl/'slot-edits'
    if ctl.parent.resolve()!=root/'runs' or folder.resolve()!=root/'runs'/ctl.name/'slot-edits':
        raise ValueError('unsafe patch directory: '+str(folder))
    folder.mkdir(mode=0o700,exist_ok=True)
    rel=tree.relative_to(ws).as_posix(); stem=hashlib.sha256(rel.encode()).hexdigest()[:16]+'-'+uuid.uuid4().hex
    with (folder/(stem+'.json')).open('x') as meta:
        os.fchmod(meta.fileno(),0o600)
        json.dump({'version':1,'tree':rel,'base':base,'origin':origin if tree==ws else None,'sameIndex':same_index},meta)
    for changes,flags,suffix in [(tracked,[],'.patch'),(staged and not same_index,['--cached'],'.index.patch')]:
        if not changes: continue
        patch=folder/(stem+suffix)
        with patch.open('xb') as out:
            os.fchmod(out.fileno(),0o600)
            subprocess.run(['git','-c','diff.algorithm=myers','-c','core.quotePath=true','-C',str(tree),'diff',*flags,'--no-ext-diff','--no-textconv','--no-renames','--binary',base,'--'],stdout=out,check=True)
        saved.append({'tree':rel,'patch':str(patch),'base':base})
    if names:
        manifest=folder/(stem+'.untracked.zlist')
        with manifest.open('xb') as out:
            os.fchmod(out.fileno(),0o600); out.write(names)
        untracked.append({'tree':rel,'manifest':str(manifest)})

def slot_clean_module(tree,pin):
    # An unchanged detached HEAD does not imply a populated worktree: resetting
    # the parent from a flat directory to a gitlink can just have deleted it.
    if slot_git(tree,'rev-parse','HEAD').decode().strip()!=pin or slot_git(tree,'status','--porcelain','-uno','--ignore-submodules=all'):
        slot_git(tree,'checkout','--detach','--force',pin)
    slot_git(tree,'clean','-qfd','--')
    if slot_git(tree,'status','--porcelain','--untracked-files=all','--ignore-submodules=all') or slot_git(tree,'clean','-nd','--'):
        raise RuntimeError('submodule still dirty: '+str(tree))
`;
