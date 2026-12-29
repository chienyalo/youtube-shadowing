// 在頁面本身執行（MAIN world）：攔下 YouTube 播放器自己抓的字幕檔（/api/timedtext），
// 交給插件。這樣一開始就拿到整部影片的字幕和時間，可以提前翻譯。
(() => {
  const forward = (url, body) => {
    if (body) window.postMessage({ source: 'ylt-hook', url: String(url), body }, location.origin);
  };
  const isCaption = (u) => typeof u === 'string' && u.includes('/api/timedtext');

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__yltUrl = String(url);
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (isCaption(this.__yltUrl)) {
      this.addEventListener('load', () => {
        try { forward(this.__yltUrl, this.responseText); } catch {}
      });
    }
    return send.apply(this, arguments);
  };

  const origFetch = window.fetch;
  window.fetch = async function (input) {
    const res = await origFetch.apply(this, arguments);
    const url = typeof input === 'string' ? input : input?.url;
    if (isCaption(url)) res.clone().text().then((b) => forward(url, b)).catch(() => {});
    return res;
  };
})();
