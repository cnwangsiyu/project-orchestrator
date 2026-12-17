export const doraUsage = 'res device dora-run dora-android --by HOLDER --project PROJECT --task TASK --serial SERIAL --model MODEL --sdk SDK --artifact APK --sha256 SHA256 --screenshot PNG --log LOG [--seconds 90..1800] [--allow-confirmation-vendor BRAND]';
export const doraProjectUsage = `res device dora-lease dora-android --by HOLDER --project PROJECT --task TASK [--minutes 1..240] [--model MODEL] [--sdk SDK]
res device {dora-status|dora-renew|dora-release|VERB} dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK [action options; dora-renew requires --minutes N]
res device logs-stream start dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle BUNDLE [--task-dir /absolute/task]
res device logs-stream stop dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK [--task-dir /absolute/task]
res device region dora-android --lease GENERATION --by HOLDER --project PROJECT --task TASK --bundle BUNDLE [--expect-region SG] [--out /task/region.json]
res device dora-cleanup dora-android --by HOLDER --project PROJECT --task TASK --prior /absolute/task/dora-GENERATION-receipt.json [--receipt /absolute/task/reconciliation.json]`;

export const doraRunTestUsage = 'res device run-test dora-android|dora-ios --artifact /absolute/app.apk|.ipa [--model MODEL] [--os VERSION] [--idc IDC | --prefer-idc IDC] [--minutes N] [--url-file /task/ipa-url --url-receipt /task/ipa-proof.json [--transport bdc-url|edge|edge-fallback] (iOS only)] [--cold-starts 1..10 --observe-seconds 0..60 [--url URL ...] (Android only)] [--tap X,Y|id:VALUE|text:VALUE] [--screenshot /task/screen.png] [--record SECONDS] [--region-check [--expect-region SG]] [--coverage-reference /absolute/approved.apk --coverage-reference-sha SHA256 (Android only)]';
