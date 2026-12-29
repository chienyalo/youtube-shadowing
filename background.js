// 字幕翻譯：透過本機小程式呼叫 claude -p
let port = null;
let nextId = 1;
const pending = new Map(); // id -> resolve

function getPort() {
  if (port) return port;
  port = chrome.runtime.connectNative('com.ylt.claude');
  port.onMessage.addListener((msg) => {
    const resolve = pending.get(msg.id);
    if (!resolve) return;
    pending.delete(msg.id);
    resolve(msg);
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || '本機小程式斷線';
    port = null;
    for (const resolve of pending.values()) resolve({ ok: false, error: '無法連到 claude 小程式：' + err });
    pending.clear();
  });
  return port;
}

function claudeTranslate(msg) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    try {
      const { type, ...rest } = msg;
      const hostType = { 'translate-batch': 'translate-batch', 'assess-audio': 'assess-audio', usage: 'usage' }[type] || 'translate';
      getPort().postMessage({ ...rest, type: hostType, id });
    } catch (e) {
      pending.delete(id);
      resolve({ ok: false, error: String(e) });
    }
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!['translate-claude', 'translate-batch', 'assess-audio', 'usage'].includes(msg?.type)) return;
  claudeTranslate(msg).then(sendResponse);
  return true;
});
