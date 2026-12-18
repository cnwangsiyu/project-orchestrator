import { fileURLToPath } from 'node:url';
import { command } from './dora-common.mjs';

const helper = fileURLToPath(new URL('./device-ocr.swift', import.meta.url));
// Ordered by grant breadth, independent of OCR row or button order.
export const iosOcrGrants = ['无线局域网与蜂窝网络', 'WLAN & Cellular', 'Wi-Fi and Cellular',
  'Always Allow', 'Allow Always', '始终允许', 'Allow Full Access', 'Allow Access to All Photos',
  '允许完全访问', '允许访问所有照片', 'Allow All', '允许所有照片', 'Allow Tracking', '允许跟踪',
  'Allow While Using App', 'Allow While Using the App', '使用App时允许', 'Allow', '允许',
  'Authorize', '授权', 'Trust', '信任', 'OK', '好', '确定', 'Continue', '继续', 'Agree', '同意',
  'Open', '打开', 'Confirm', '确认'];
const otherControls = ["Don't Allow", 'Don’t Allow', '不允许', '拒绝', 'Cancel', '取消',
  'Sign In', 'Log In', '登录', 'Delete', 'Erase', '删除', '抹掉', 'Buy', 'Pay', '购买', '支付'];
const tidy = value => String(value ?? '').normalize('NFKC').replace(/[“”「」]/g, '"').replace(/\s+/g, ' ').trim();
export function iosPromptStop(alert) {
  if (alert.editable) return 'credential';
  const text = [alert.text ?? '', ...(alert.buttons ?? [])].join('\n');
  if (/password|passcode|verification code|sign[ -]?in|log[ -]?in|密码|口令|验证码|登录/i.test(text)) return 'credential';
  if (/payment|purchase|subscription|subscribe|apple pay|pay now|\bbuy\b|付款|购买|支付/i.test(text)) return 'payment';
  if (/factory reset|erase|delete\s+(?:(?:this|your|the)\s+)?(?:all|account)|uninstall|抹掉|恢复出厂|删除(?:所有|账户|帐号)/i.test(text)) return 'destructive';
}
export function noIosPrompt(reason = 'NO_OWN_APP_PROMPT') {
  return { text: '', buttons: [], source: 'screenshot-ocr', alertReadback: 'NO_PROMPT_SEEN', advisory: true, reason };
}
export function classifyIosOcr(value, name) {
  if (!value || !Array.isArray(value.rows) || !Array.isArray(value.controls)
    || value.rows.length > 160 || value.controls.length > 160) return noIosPrompt('OCR_UNAVAILABLE');
  const valid = row => row && typeof row.text === 'string' && row.text.length <= 256
    && [row.x, row.y, row.width, row.height].every(Number.isFinite)
    && row.x > 0 && row.x < 1 && row.y > 0.1 && row.y < 0.9
    && row.width > 0 && row.width <= 1 && row.height > 0 && row.height < 0.15;
  const rows = value.rows.filter(valid).sort((a, b) => a.y - b.y);
  const controls = value.controls.filter(valid);
  const owner = name && rows.find(row => tidy(row.text).toLocaleLowerCase().includes(tidy(name).toLocaleLowerCase()));
  const panel = owner ? rows.filter(row => row.y >= owner.y - 0.02 && row.y < owner.y + 0.4) : rows;
  const text = panel.map(row => tidy(row.text)).join('\n');
  const stop = iosPromptStop({ text, buttons: controls.map(row => row.text) });
  // A dangerous central dialog may omit the app name; never export its text.
  if (stop && controls.length) return { text: '', buttons: [], source: 'screenshot-ocr', blocked: stop };
  if (!owner || !/(?:allow|would like|wants? to|request|permission|允许|想|访问|授权|使用)/i.test(text)) return noIosPrompt();
  const scoped = controls.filter(row => row.y > owner.y && row.y < owner.y + 0.5);
  const buttons = [...new Set(scoped.map(row => tidy(row.text)))];
  const button = iosOcrGrants.find(label => buttons.some(value => value.toLocaleLowerCase() === label.toLocaleLowerCase()));
  const selected = scoped.filter(row => button && tidy(row.text).toLocaleLowerCase() === button.toLocaleLowerCase());
  if (selected.length !== 1) return noIosPrompt('OCR_BUTTON_UNAVAILABLE');
  const label = tidy(selected[0].text);
  return { text, buttons, source: 'screenshot-ocr', ocrButton: label,
    ocrControls: { [label]: [selected[0].x, selected[0].y].map(value => value.toFixed(6)) } };
}
export async function readDoraOcr(png, labels, timeout, run = command) {
  const result = await run('/usr/bin/xcrun', ['swift', helper], 'local Dora screenshot OCR', {
    input: JSON.stringify({ image: png.toString('base64'), mode: 'dora-alert-lines', labels: JSON.stringify(labels) }),
    timeout: Math.min(timeout, 15_000), captureStderr: true,
  });
  if (result.code === 0) return JSON.parse(result.output);
}

export async function recognizeIosPrompt(png, name, timeout, run = command) {
  try { return classifyIosOcr(await readDoraOcr(png, [...iosOcrGrants, ...otherControls], timeout, run), name); }
  catch { return noIosPrompt('OCR_UNAVAILABLE'); }
}
