import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only service identity / deployment observation uses the public name. Code
// and helper paths come from the physical module URL, including after rollback.
export function publicKitPath(physical) {
  return physical.replace(/\/\.([^/]+)-releases\/trees\/[a-f0-9]{40}(?:[a-f0-9]{24})?(?=\/|$)/, '/$1');
}

// Node resolves module URLs through symlinks, while argv can retain aliases
// such as macOS /var -> /private/var. Compare both canonical filesystem paths.
export function isMain(moduleURL, entry = process.argv[1]) {
  if (!entry) return false;
  // With node -e/stdin, argv[1] can be data rather than a resolvable path.
  try {
    const loaded = fileURLToPath(moduleURL);
    // A switch may have happened AFTER Node resolved the main module and
    // before its imports finished. Do not silently skip the old main then.
    if (loaded !== publicKitPath(loaded) && path.resolve(entry) === publicKitPath(loaded)) return true;
    return fs.realpathSync(entry) === fs.realpathSync(loaded);
  }
  catch { return false; }
}
