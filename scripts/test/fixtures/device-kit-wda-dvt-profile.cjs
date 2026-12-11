// Inject the proposed block in the fixture process, not the shipped profile.
const fs = require('node:fs');
const original = fs.readFileSync;
const profile = JSON.parse(process.env.FIXTURE_WDA_DVT_PROFILE);
fs.readFileSync = function (file, ...args) {
  const result = original.call(this, file, ...args);
  const name = typeof file === 'string' ? file : file?.pathname;
  if (!name?.endsWith('/references/device-profiles.json')) return result;
  const config = JSON.parse(result);
  config.devices.iphone8.wda = profile;
  return typeof result === 'string' ? JSON.stringify(config) : Buffer.from(JSON.stringify(config));
};
