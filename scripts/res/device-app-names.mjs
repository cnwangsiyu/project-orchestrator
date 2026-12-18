import fs from 'node:fs';

const { devices } = JSON.parse(fs.readFileSync(new URL('../../references/device-profiles.json', import.meta.url)));

export function registeredAppNameAliases(device, bundle, project, row) {
  const scope = devices[device]?.appRegistryNameEquivalences?.[bundle];
  if (scope && project === scope.project && row?.project === project
    && !row.replacement && !row.reclaim && scope.names.includes(row.name)) return scope.names;
  return [];
}

export function registeredAppNameMatches(device, bundle, project, row, name) {
  return row?.project === project && (row.name === name || registeredAppNameAliases(device, bundle, project, row).includes(name));
}
