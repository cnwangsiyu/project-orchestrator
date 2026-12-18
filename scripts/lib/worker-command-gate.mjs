import { heavyCommandAllowed, validClaimId } from './worker-process.mjs';

const [, , tool, kind] = process.argv;
if (kind === 'limit') {
  const override = process.env.KIT_WORKER_INSPECT_TIMEOUT_SECONDS;
  const allowed = validClaimId(process.env.RES_CLAIM_ID) && /^[1-9]\d{0,5}$/.test(override ?? '');
  console.log(allowed ? override : '300');
} else if (!heavyCommandAllowed(tool)) {
  process.exitCode = 75;
}
