"""Capabilities observed by the runner, not asserted by the slot registry."""
import json
import os
import re
import time


def read_toolchains(root):
    try:
        with open(os.path.join(root, 'devbox-toolchains.json')) as stream:
            facts = json.load(stream)
        return facts if isinstance(facts, dict) else {}
    except (OSError, ValueError):
        return {}


def toolchain_facts(facts, target):
    if not target or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*', target):
        return {}
    host = target.split('@', 1)[1].rstrip('.')
    fact = facts.get(host)
    if not isinstance(fact, dict) or fact.get('target') != target:
        return {}
    return fact if isinstance(fact.get('tools'), dict) else {}


def observed_caps(caps, fact):
    # cxx specifically promises the unversioned clang++ on the runner's PATH.
    caps = set(caps) - {'cxx'}
    at = fact.get('probedAt')
    clang = fact.get('tools', {}).get('clang++')
    now = time.time()
    if (type(at) in (int, float) and now - 3600 < at <= now
            and isinstance(clang, dict) and isinstance(clang.get('path'), str)
            and os.path.isabs(clang['path']) and isinstance(clang.get('version'), str) and clang['version']):
        caps.add('cxx')
    return caps
