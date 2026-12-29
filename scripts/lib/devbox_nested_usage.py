# How full a runner root's nested-quarantine is. Embedded by slot preparation and by the hourly archive sweep.
import json, os

NESTED_ENTRIES = 12
NESTED_BYTES = 40*1024**3


def nested_usage(store):
    kept = [] if store.is_symlink() or not store.is_dir() else [path for path in store.iterdir() if os.path.lexists(path/'payload')]
    used = sum(json.loads((path/'source.json').read_text())['bytes'] for path in kept)
    return {'path': str(store), 'entries': len(kept), 'entryLimit': NESTED_ENTRIES, 'bytes': used, 'byteLimit': NESTED_BYTES,
            'overHalf': 2*len(kept) > NESTED_ENTRIES or 2*used > NESTED_BYTES}

