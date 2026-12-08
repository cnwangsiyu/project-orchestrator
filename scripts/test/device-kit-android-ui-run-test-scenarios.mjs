import assert from 'node:assert/strict';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ bundle, apk, calls, isInput, pass, read, register, update }) => {
  register('s21');
  const selectorId = bundle + ':id/start_test';
  update({ awake: true, locked: false, androidPresent: true, androidAPK: 'version-one', androidPID: 330,
    uiXml: `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]">` +
      `<node package="${bundle}" resource-id="${selectorId}" text="Start test" content-desc="Start test button"` +
      ' enabled="true" clickable="true" password="false" bounds="[50,60][150,100]" /></node></hierarchy>' });
  for (const selector of [`id:${selectorId}`, 'text:Start test', 'desc:Start test button']) {
    const begin = calls().length;
    const result = pass('run-test', 's21', '--bundle', bundle, '--artifact', apk, '--tap', selector);
    assert.deepEqual(result.completed.map(step => step.action), ['install', 'launch', 'tap']);
    assert.equal(result.completed[2].result.tapped, true);
    assert.deepEqual(calls().slice(begin).filter(isInput).map(row => row.args.at(-1)), ["'input' 'tap' '100' '80'"]);
    assert.equal(result.leaseReturned, true);
    assert.equal(read().androidAPK, 'version-two');
  }
});

console.log('device-kit android-ui run-test scenarios passed');
