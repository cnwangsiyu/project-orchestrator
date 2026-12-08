import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node resolves module URLs through symlinks, while argv can retain aliases
// such as macOS /var -> /private/var. Compare both canonical filesystem paths.
export function isMain(moduleURL, entry = process.argv[1]) {
  if (!entry) return false;
  try { return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(moduleURL)); }
  catch (error) {
    // Imports from node -e/stdin have no existing script entry to compare.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}
