import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node resolves module URLs through symlinks, while argv can retain aliases
// such as macOS /var -> /private/var. Compare both canonical filesystem paths.
export function isMain(moduleURL, entry = process.argv[1]) {
  if (!entry) return false;
  // With node -e/stdin, argv[1] can be data rather than a resolvable path.
  try { return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(moduleURL)); }
  catch { return false; }
}
