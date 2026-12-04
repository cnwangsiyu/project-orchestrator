// VAK owns npm ci and its install stamp. A different job can replace node_modules
// in the same slot without updating that stamp, even on a clean source checkout.
export const vakInstallPython = `def validate_vak_install(workspace):
    ws=pathlib.Path(workspace)
    stamp=ws/'.data/devbox-verify/install.sha'
    if (ws/'.data').is_symlink() or stamp.parent.is_symlink() or stamp.is_symlink() or not stamp.is_file():
        return

    def read_object(file):
        if file.is_symlink() or not file.is_file(): return {}
        try:
            value=json.loads(file.read_text())
            return value if isinstance(value,dict) else {}
        except ValueError: return {}

    package='node_modules/@lynx-video/render-host'
    def lock_entry(lock):
        entries=read_object(lock).get('packages')
        value=entries.get(package) if isinstance(entries,dict) else None
        return value if isinstance(value,dict) else {}

    pinned=lock_entry(ws/'package-lock.json')
    source=pinned.get('resolved')
    if not isinstance(source,str) or not source.startswith('file:services/render/vendor/') or not source.endswith('.tgz'):
        return  # Older refs or a different install layout do not use this cache contract.

    modules=ws/'node_modules'
    package_dir=ws/package
    if any(p.is_symlink() for p in (modules,package_dir.parent,package_dir)):
        return  # Do not trigger npm ci over links to potentially shared state.
    installed=lock_entry(modules/'.package-lock.json')
    if (pinned.get('integrity') and pinned.get('version') and
        all(installed.get(k)==pinned[k] for k in ('version','resolved','integrity')) and
        read_object(package_dir/'package.json').get('version')==pinned['version'] and
        read_object(package_dir/'compatibility.json')):
        return

    # Revoke only the stale success marker. The pinned verifier performs its own
    # clean install; never remove node_modules or a host-wide npm cache here.
    stamp.unlink()
    print('[devbox-run] invalidated VAK install stamp: vendored render-host is missing or inconsistent',flush=True)
`;
