#!/usr/bin/env python3
"""Owner-only local lane migration; independent of mini2 registry/config."""
import argparse
import difflib
import getpass
import os
from pathlib import Path
import re
import stat
import sys
sys.dont_write_bytecode = True

sys.path.insert(0,str(Path(__file__).resolve().parent/"res"))
from mini2_control import guard, allocator_switch, refuse_legacy_allocators
from local_control import log
sys.path.insert(0,str(Path(__file__).resolve().parent))
from importlib.util import spec_from_file_location,module_from_spec
spec=spec_from_file_location("mini2_migration",Path(__file__).with_name("mini2-host-migrate.py"))
m=module_from_spec(spec); spec.loader.exec_module(m)

SETTINGS={"LOCAL_LOAD_LIMIT":"derived","LOCAL_MIN_AVAILABLE_GIB":"derived","LOCAL_HEAVY_CORES":"derived",
          "LOCAL_HEAVY_GIB":"derived","LOCAL_MEDIUM_CORES":"derived","LOCAL_MEDIUM_GIB":"derived",
          "LOCAL_LIGHT_CORES":"1","LOCAL_LIGHT_GIB":"2","LOCAL_MIN_FREE_GIB":"20",
          "LOCAL_MAX_BYPASS":"3","LOCAL_METRICS_TTL_SECONDS":"5"}


def migrate(content):
    lines=content.decode().splitlines(keepends=True)
    matches=[i for i,line in enumerate(lines) if line.startswith("heavy-build\t")]
    if len(matches)!=1: raise ValueError("local host row missing or duplicate")
    i=matches[0]; row=lines[i].rstrip("\r\n"); fields=row.split("\t")
    if len(fields)!=5 or fields[1]!="slot" or fields[3]!="-": raise ValueError("invalid local host row")
    if "dynamic-local" in fields[4].split(): raise ValueError("local lanes already dynamic")
    fields[4]+=" dynamic-local"
    lines[i]="\t".join(fields)+lines[i][len(row):]
    return "".join(lines).encode()


def configure(content):
    if content and not content.endswith(b"\n"): raise ValueError("machine.conf requires final newline")
    names={line.split(b"=",1)[0].strip().decode() for line in content.splitlines() if b"=" in line and not line.lstrip().startswith(b"#")}
    additions="".join(name+"="+value+"\n" for name,value in SETTINGS.items() if name not in names)
    return content+additions.encode()


LEGACY_LANES = {b"heavy-lane-1", b"heavy-lane-2", b"heavy-lane-3"}


def legacy_lane_ids(content):
    return LEGACY_LANES.intersection(line.partition(b"\t")[0] for line in content.splitlines() if b"\t" in line)


def prune_legacy_lanes(file,backup,apply):
    root=file.parent
    with allocator_switch(root,"local"),guard(root),guard(root,"local-capacity.guard"):
        file_stat=file.lstat()
        if not stat.S_ISREG(file_stat.st_mode): raise ValueError("registry must be a regular file")
        current=file.read_bytes()
        lines=current.splitlines(keepends=True)
        host=[line.rstrip(b"\r\n").split(b"\t") for line in lines if line.startswith(b"heavy-build\t")]
        if len(host)!=1 or len(host[0])!=5 or host[0][1]!=b"slot" or host[0][3]!=b"-" or b"dynamic-local" not in host[0][4].split():
            raise ValueError("local host must already be dynamic")
        remaining=[]; removed=set()
        for line in lines:
            fields=line.rstrip(b"\r\n").split(b"\t")
            id=fields[0]
            if id not in LEGACY_LANES: remaining.append(line); continue
            if id in removed or len(fields)!=5 or fields[1:4]!=[b"slot",b"open",b"-"]:
                raise ValueError("duplicate or unexpected legacy lane row: "+id.decode())
            removed.add(id)
        if not removed:
            print("Verified: no legacy local lane rows remain.")
            return
        blockers=[id.decode() for id in sorted(LEGACY_LANES) if os.path.lexists(root/"locks"/(id.decode()+".d"))]
        if blockers: raise ValueError("return these holds before retrying: "+", ".join(blockers))
        names=", ".join(id.decode() for id in sorted(removed))
        if not apply:
            print("Would remove only "+names+"; backup: "+str(backup))
            return
        refuse_legacy_allocators(root,"local")
        owner=getpass.getuser()
        if file.read_bytes()!=current: raise ValueError("registry changed; retry with writers quiesced")
        with os.fdopen(os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"wb") as stream:
            stream.write(current); stream.flush(); os.fsync(stream.fileno())
        if backup.read_bytes()!=current: raise ValueError("backup verification failed; registry unchanged")
        if file.read_bytes()!=current: raise ValueError("registry changed after backup; registry not replaced")
        proposal=b"".join(remaining)
        m.atomic(file,proposal,stat.S_IMODE(file_stat.st_mode))
        if file.read_bytes()!=proposal: raise ValueError("registry readback differs; exact backup: "+str(backup))
        try: log(root,"registry-prune","heavy-lane-1..3",owner,"removed="+names)
        except OSError as error:
            raise ValueError(f"registry pruned but log.tsv append failed: {error}; exact backup: {backup}") from error
        print("Verified removed only "+names+"; exact backup: "+str(backup))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry",type=Path,required=True)
    parser.add_argument("--backup",type=Path)
    parser.add_argument("--prune-legacy-lanes",action="store_true",help="remove obsolete rows from an already dynamic registry")
    action=parser.add_mutually_exclusive_group()
    action.add_argument("--apply",action="store_true")
    action.add_argument("--rollback",action="store_true")
    args=parser.parse_args(); file=args.registry.absolute()
    prune_backup=file.with_name(file.name+".pre-local-lane-prune")
    if args.prune_legacy_lanes:
        if args.rollback: parser.error("--prune-legacy-lanes does not accept --rollback")
        prune_legacy_lanes(file,args.backup or prune_backup,args.apply)
        return
    backup=args.backup or file.with_name(file.name+".pre-local-dynamic")
    config=file.parent/"machine.conf"; config_backup=backup.with_name(backup.name+".machine")
    existed=backup.with_name(backup.name+".machine-existed")
    if any(p.is_symlink() for p in (file,backup,config,config_backup,existed)) or backup.absolute()==file: raise ValueError("unsafe migration path")
    # Both migrations serialize registry edits with the mini2 host guard; local
    # claims also hold their own guard. No live capacity resource is taken.
    with allocator_switch(file.parent,"local"),guard(file.parent),guard(file.parent,"local-capacity.guard"):
        current=file.read_bytes(); mode=file.stat().st_mode & 0o777
        config_current=config.read_bytes() if config.exists() else b""
        config_mode=config.stat().st_mode & 0o777 if config.exists() else 0o600
        if args.rollback:
            lanes=legacy_lane_ids(current)
            has_prune_backup=os.path.lexists(prune_backup)
            if has_prune_backup and not lanes:
                raise ValueError(f"rollback would leave legacy lane rows missing; restore the missing rows from {prune_backup} before retrying")
            original,config_original,was_present=m.local_backup_set(backup,config_backup,existed)
            # Also catch a custom prune backup or a partial restoration.
            if legacy_lane_ids(original)-lanes:
                source=str(prune_backup) if has_prune_backup else f"the prune backup (default: {prune_backup}; otherwise the prune's --backup path)"
                raise ValueError("rollback would leave legacy lane rows missing; restore the missing rows from "+source+" before retrying")
            restored=m.restore_row(current,original,migrate(original),"heavy-build")
            is_original=config.exists()==was_present and config_current==config_original
            is_migrated=config.exists() and config_current==configure(config_original)
            if not (is_original or is_migrated): raise ValueError("machine.conf changed since migration; refusing to overwrite")
            if not is_original:
                if was_present: m.atomic(config,config_original,config_mode)
                else: config.unlink(missing_ok=True)
            if current!=restored: m.atomic(file,restored,mode)
            print("Local registry row and machine.conf restored; retain compatible code until leases drain.")
            return
        refuse_legacy_allocators(file.parent,"local")
        proposal=migrate(current); proposed_config=configure(config_current)
        for line in difflib.unified_diff(current.decode().splitlines(keepends=True),proposal.decode().splitlines(keepends=True),fromfile=str(file),tofile=str(file)+" (local dynamic)"):
            print("[MASKED LINE: registry field]" if re.search(r"password|passwd|secret|token|api_?key|credential|auth|key",line,re.I) else line,end="" if line.endswith("\n") else "\n")
        print("Add derived local capacity settings in machine.conf; legacy thresholds remain available for rollback.")
        if not args.apply: return
        if any(p.exists() for p in (backup,config_backup,existed)): raise ValueError("backup exists; refusing overwrite")
        m.exact_backup(backup,current); m.exact_backup(config_backup,config_current); m.exact_backup(existed,b"1" if config.exists() else b"0")
        try:
            m.atomic(config,proposed_config,config_mode); m.atomic(file,proposal,mode)
        except BaseException:
            _,_,was_present=m.local_backup_set(backup,config_backup,existed)
            m.atomic(file,current,mode)
            if was_present: m.atomic(config,config_current,config_mode)
            else: config.unlink(missing_ok=True)
            raise
        print("Applied independent local lane migration; exact backups: "+str(backup))


if __name__=="__main__":
    try: main()
    except (ValueError,OSError) as error:
        print("local migration: "+str(error),file=sys.stderr); sys.exit(2)
