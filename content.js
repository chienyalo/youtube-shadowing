(() => {
  const DEFAULTS = {
    enabled: true, targetLang: 'zh-TW', fontSize: 24, showYtCaptions: false,
    model: 'sonnet', showPanel: true,
    termStyle: 'annotate', glossary: '',
  };
  let settings = { ...DEFAULTS };
  let lastClaudeError = '';
  let shownId = 0; // 畫面上正在顯示的是第幾次請求的譯文
  let player = null;
  let video = null;
  let overlay = null;
  let observer = null;
  let lastText = '';
  let reqId = 0;
  let debounceTimer = null;
  let clearTimer = null;

  chrome.storage.sync.get(DEFAULTS, (s) => {
    settings = s;
    applySettings();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const k in changes) settings[k] = changes[k].newValue;
    if (['targetLang', 'model', 'termStyle', 'glossary'].some((k) => k in changes)) Ahead.retranslate();
    lastText = '';
    applySettings();
    onCaptionChange();
  });

  function applySettings() {
    if (!player) return;
    player.classList.toggle('ylt-hide-orig', settings.enabled && !settings.showYtCaptions);
    player.classList.toggle('ylt-with-orig', settings.enabled && settings.showYtCaptions);
    if (overlay) {
      overlay.style.fontSize = settings.fontSize + 'px';
      if (!settings.enabled) hide();
    }
    Panel.place();
  }

  // ---------- 讀字幕 ----------
  const ABBR = /\b(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|U\.S|a\.m|p\.m)\./gi;
  const clean = (t) => t.replace(/\s+/g, ' ').trim();

  // 只取「目前正在講的那一句」，畫面一次只顯示一句譯文
  function readCaption() {
    const lines = Array.from(player.querySelectorAll('.caption-visual-line'), (l) => clean(l.textContent)).filter(Boolean);
    if (!lines.length) {
      const segs = player.querySelectorAll('.ytp-caption-segment');
      return clean(Array.from(segs, (s) => s.textContent).join(' '));
    }
    // 「Mr.」「e.g.」這類縮寫的句點不算句尾，先換成佔位符
    const all = lines.join(' ').replace(ABBR, (m) => m.replace(/\./g, '\u2024'));
    // 有標點：切成句子，取最後一句（就是正在講的那句）
    const sentences = all.match(/[^.?!。？！]+(?:[.?!。？！]+["')\]」』]*|$)/g)?.map(clean).filter(Boolean) || [];
    const restore = (t) => t.replace(/\u2024/g, '.');
    if (sentences.length > 1) return restore(sentences[sentences.length - 1]);
    if (sentences.length === 1 && /[.?!。？！]/.test(all)) return restore(sentences[0]);
    // 沒標點（自動字幕常見）：上面那行是舊的，只取最新一行
    return lines[lines.length - 1];
  }

  // ---------- 影片上的譯文 ----------
  function show(text) {
    clearTimeout(clearTimer);
    overlay.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    overlay.appendChild(span);
    overlay.style.display = 'block';
  }
  function hide() {
    if (overlay) overlay.style.display = 'none';
  }

  function onCaptionChange() {
    clearTimeout(debounceTimer);
    // 自動字幕會一個字一個字冒出來，稍等一下再翻譯，減少請求次數
    debounceTimer = setTimeout(async () => {
      if (!settings.enabled || !player || Ahead.active()) return; // 已經拿到整份字幕，就用提前翻譯的結果
      const text = readCaption();
      if (!text) {
        lastText = '';
        clearTimer = setTimeout(hide, 600);
        return;
      }
      if (text === lastText) return;
      const growing = lastText && text.startsWith(lastText);
      lastText = text;
      const entry = Panel.add(text, growing);
      const id = ++reqId;

      // 自動字幕還在一個字一個字長出來時先不翻，等這句停住再送給 Claude
      await new Promise((r) => setTimeout(r, 450));
      if (entry.orig !== text) return; // 這句又變長了，交給新的那次處理
      // 換到下一句也照樣翻完，對照面板裡每一句才都有譯文
      await Cache.load();
      const saved = Cache.get(text);
      const res = saved ? { ok: true, text: saved.trans } : await send({
        type: 'translate-claude', text, tl: settings.targetLang, model: settings.model,
        context: Panel.recent(entry, 4), title: videoTitle(), channel: channelName(),
        description: videoDescription(), glossary: parseGlossary(), termStyle: settings.termStyle,
      });
      if (!res) return;
      if (res.ok) {
        lastClaudeError = '';
        Cache.put(text, res.text);
        Panel.setTranslation(entry, text, res.text);
        // 講話快時譯文會晚一句；只要比畫面上的新就顯示，不會一直空白
        if (id > shownId) {
          shownId = id;
          show(res.text);
          if (!lastText) clearTimer = setTimeout(hide, 2500); // 字幕已經結束了，譯文停留一下再收
        }
      } else if (res.error !== 'cancelled') {
        Panel.setError(entry, text, res.error);
        if (res.error !== lastClaudeError) {
          lastClaudeError = res.error; // 同樣的錯誤只印一次
          console.warn('[YLT] 翻譯失敗：', res.error);
        }
      }
    }, 250);
  }

  // ---------- 專有名詞 ----------
  // 詞彙表格式：一行一個「原文 = 譯法」
  function parseGlossary() {
    return (settings.glossary || '')
      .split('\n')
      .map((l) => l.split(/\s*[=＝→]\s*/))
      .filter((p) => p.length >= 2 && p[0].trim() && p[1].trim())
      .map((p) => [p[0].trim(), p.slice(1).join('=').trim()]);
  }
  function channelName() {
    return clean(document.querySelector('ytd-watch-metadata ytd-channel-name a, #owner #channel-name a')?.textContent || '');
  }
  // 說明欄常有正確拼法的人名、產品名，給 Claude 對照自動字幕聽錯的字
  function videoDescription() {
    const el = document.querySelector('ytd-watch-metadata #description-inline-expander, ytd-watch-metadata #description');
    return clean(el?.textContent || '').slice(0, 1200);
  }

  function videoTitle() {
    return document.querySelector('h1.ytd-watch-metadata')?.textContent.trim() || '';
  }
  function videoId() {
    return new URLSearchParams(location.search).get('v') || '';
  }

  async function send(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      console.warn('[YLT]', e); // 擴充功能重新載入後，舊分頁會進這裡，重新整理即可
      return null;
    }
  }

  // ---------- 翻譯存檔：同一支影片、同樣的設定，下次直接拿來用，不用再叫 Claude ----------
  const Cache = (() => {
    const MAX_VIDEOS = 500;
    let mem = {};
    let memKey = '';
    let saveTimer = null;

    const hash = (t) => {
      let h = 5381;
      for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
      return (h >>> 0).toString(36);
    };
    // 語言、模型、專有名詞翻法、詞彙表任何一個不同，就當成不同的翻譯
    const key = () =>
      'tr:' + videoId() + ':' + hash([settings.targetLang, settings.model, settings.termStyle, settings.glossary].join('|'));

    async function load() {
      const k = key();
      if (k === memKey) return;
      flush();
      const s = await chrome.storage.local.get(k);
      mem = s[k]?.lines || {};
      memKey = k;
    }
    // 存的值：舊版是譯文字串，新版是 { t: 譯文, n: 重點 }
    const get = (orig) => {
      const v = memKey === key() ? mem[orig] : undefined;
      return v == null ? undefined : typeof v === 'string' ? { trans: v, notes: null } : { trans: v.t, notes: v.n || [] };
    };
    function put(orig, trans, notes) {
      if (memKey !== key()) return;
      mem[orig] = notes ? { t: trans, n: notes } : trans;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 1500);
    }
    async function flush() {
      clearTimeout(saveTimer);
      saveTimer = null;
      if (!memKey || !Object.keys(mem).length) return;
      const k = memKey; // 先記下來：等待存檔時可能已經換到別支影片
      const lines = mem;
      const title = videoTitle();
      const { trIndex = {} } = await chrome.storage.local.get('trIndex');
      trIndex[k] = Date.now();
      // 存太多支影片時，刪掉最久沒看的
      const old = Object.keys(trIndex).sort((a, b) => trIndex[a] - trIndex[b]).slice(0, -MAX_VIDEOS);
      old.forEach((o) => delete trIndex[o]);
      await chrome.storage.local.set({ [k]: { lines, title }, trIndex });
      if (old.length) await chrome.storage.local.remove(old);
    }
    // 不滿意這次的翻譯：丟掉這支影片的存檔
    async function drop() {
      const k = key();
      mem = {};
      memKey = k;
      clearTimeout(saveTimer);
      await chrome.storage.local.remove(k);
    }
    window.addEventListener('pagehide', flush);
    return { load, get, put, drop, flush };
  })();

  // 把一句原文放進 el，片語和文法重點包上底線；onPick 是點底線時要做的事
  function fillNotes(el, text, notes, onPick) {
    const spans = [];
    const lower = text.toLowerCase();
    for (const n of notes || []) {
      const at = lower.indexOf(n.text.toLowerCase());
      if (at < 0 || spans.some((s) => at < s.end && at + n.text.length > s.at)) continue; // 找不到或重疊就不標
      spans.push({ at, end: at + n.text.length, n });
    }
    spans.sort((a, b) => a.at - b.at);
    let pos = 0;
    for (const sp of spans) {
      el.append(text.slice(pos, sp.at));
      const u = document.createElement('span');
      u.className = sp.n.kind === 'grammar' ? 'ylt-ng' : 'ylt-np';
      u.textContent = text.slice(sp.at, sp.end);
      u.title = sp.n.note;
      if (onPick) {
        u.addEventListener('click', (ev) => {
          ev.stopPropagation(); // 不要觸發「跳到這句」
          onPick(sp.n);
        });
      }
      el.append(u);
      pos = sp.end;
    }
    el.append(text.slice(pos));
  }

  // ---------- 旁邊的字幕對照面板 ----------
  const Panel = (() => {
    let root = null;
    let list = null;
    let countEl = null;
    let entries = []; // { t, orig, trans, src, el }，依時間排序
    let current = null;
    let forVideo = '';
    let userScrollAt = 0;
    const prefs = { autoScroll: true, blur: false, collapsed: false, notes: true };

    chrome.storage.local.get({ panelPrefs: prefs }, (s) => {
      Object.assign(prefs, s.panelPrefs);
      syncPrefs();
    });
    const savePrefs = () => chrome.storage.local.set({ panelPrefs: prefs });

    const fmt = (t) => {
      t = Math.max(0, Math.floor(t));
      const h = Math.floor(t / 3600);
      const m = Math.floor((t % 3600) / 60);
      const s = String(t % 60).padStart(2, '0');
      return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    };

    function button(label, title, onClick) {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', onClick);
      return b;
    }

    function build() {
      root = document.createElement('div');
      root.id = 'ylt-panel';
      const head = document.createElement('div');
      head.className = 'ylt-head';
      const title = document.createElement('div');
      title.className = 'ylt-title';
      title.textContent = '字幕對照';
      countEl = document.createElement('span');
      countEl.className = 'ylt-count';
      title.appendChild(countEl);
      const tools = document.createElement('div');
      tools.className = 'ylt-tools';
      tools.append(
        button('跟讀', '播一句、暫停讓你跟著唸，再播下一句（R 重聽、N 下一句、Esc 結束）', (e) => {
          Shadow.toggle();
          e.currentTarget.blur();
        }),
        button('自動捲動', '跟著影片自動捲到目前這句', (e) => {
          prefs.autoScroll = !prefs.autoScroll;
          savePrefs();
          syncPrefs();
          e.currentTarget.blur();
        }),
        button('遮住譯文', '先自己理解原文，滑鼠移上去才顯示譯文', () => {
          prefs.blur = !prefs.blur;
          savePrefs();
          syncPrefs();
        }),
        button('重點', '標出值得學的片語（藍）和文法（橘），點底線看解釋', () => {
          prefs.notes = !prefs.notes;
          savePrefs();
          syncPrefs();
        }),
        button('下載', '把字幕對照存成文字檔', download),
        button('重翻', '不用存檔，這支影片重新翻譯一次', async () => {
          if (!confirmRedo()) return;
          await Cache.drop();
          if (Ahead.active()) Ahead.retranslate();
          else clear();
        }),
        button('收合', '收合 / 展開面板', () => {
          prefs.collapsed = !prefs.collapsed;
          savePrefs();
          syncPrefs();
        }),
      );
      tools.children[0].dataset.shadow = '1';
      tools.children[1].dataset.pref = 'autoScroll';
      tools.children[2].dataset.pref = 'blur';
      tools.children[3].dataset.pref = 'notes';
      tools.children[6].dataset.pref = 'collapsed';
      head.append(title, tools);
      shBar = buildShadowBar();
      list = document.createElement('div');
      list.className = 'ylt-list';
      list.addEventListener('wheel', () => (userScrollAt = Date.now()), { passive: true });
      list.addEventListener('touchmove', () => (userScrollAt = Date.now()), { passive: true });
      const empty = document.createElement('div');
      empty.className = 'ylt-empty';
      empty.textContent = '播放影片後，字幕會一句一句出現在這裡。點任一句可以跳回那個時間點。';
      summaryEl = document.createElement('div');
      summaryEl.className = 'ylt-summary';
      summaryEl.hidden = true;
      root.append(head, shBar, summaryEl, list, empty);
      syncPrefs();
      updateCount();
      syncShadow(Shadow.on(), Shadow.opts);
    }

    // 點兩下才算數，避免不小心按到又多花額度
    let redoArmedAt = 0;
    function confirmRedo() {
      const btn = [...root.querySelectorAll('.ylt-tools button')].find((b) => b.textContent.startsWith('重翻') || b.textContent.startsWith('再按'));
      if (Date.now() - redoArmedAt < 3000) {
        redoArmedAt = 0;
        if (btn) btn.textContent = '重翻';
        return true;
      }
      redoArmedAt = Date.now();
      if (btn) {
        btn.textContent = '再按一次重翻';
        setTimeout(() => (btn.textContent = '重翻'), 3000);
      }
      return false;
    }

    let shBar = null;
    let summaryEl = null;
    let lastSummary = null;
    function buildShadowBar() {
      const bar = document.createElement('div');
      bar.className = 'ylt-shbar';
      const select = (label, key, options) => {
        const wrap = document.createElement('label');
        wrap.textContent = label + ' ';
        const sel = document.createElement('select');
        sel.dataset.key = key;
        for (const [v, t] of options) sel.add(new Option(t, v));
        sel.addEventListener('change', () => Shadow.setOpt(key, Number(sel.value)));
        wrap.appendChild(sel);
        return wrap;
      };
      const keys = document.createElement('span');
      keys.className = 'ylt-shkeys';
      keys.textContent = 'R 重來　P 我的讀音　N 下一句　Esc 結束';
      bar.append(
        select('重複', 'repeats', [[1, '1 次'], [2, '2 次'], [3, '3 次']]),
        select('速度', 'speed', [[0.5, '0.5×'], [0.75, '0.75×'], [0.9, '0.9×'], [1, '1×']]),
        select('停頓', 'pause', [[1, '短'], [1.5, '中'], [2.5, '長']]),
        select('評分', 'score', [[0, '關'], [1, 'Gemini']]),
        select('我的讀音', 'playback', [[1, '開'], [0, '關']]),
        keys,
      );
      return bar;
    }

    function syncShadow(isOn, opts) {
      if (!root) return;
      root.classList.toggle('ylt-shadowing', isOn);
      const b = root.querySelector('[data-shadow]');
      if (b) {
        b.classList.toggle('ylt-on', isOn);
        b.textContent = isOn ? '結束跟讀' : '跟讀';
      }
      for (const sel of root.querySelectorAll('.ylt-shbar select')) sel.value = String(opts[sel.dataset.key]);
    }

    let noteTimer = null;
    function hideSummary() {
      if (summaryEl) summaryEl.hidden = true;
    }

    // 跟讀結束時的回饋卡
    // open：true 展開、false 收合、不給就維持現在的樣子（跟讀中每句更新時用）
    function showSummary(sum, open) {
      place();
      if (!summaryEl || !sum?.count) return;
      const live = open === undefined;
      if (live) open = !summaryEl.hidden && !summaryEl.classList.contains('ylt-sum-closed');
      lastSummary = sum;
      summaryEl.classList.toggle('ylt-sum-closed', !open);
      const h = (tag, cls, text) => {
        const d = document.createElement(tag);
        if (cls) d.className = cls;
        if (text != null) d.textContent = text;
        return d;
      };
      summaryEl.textContent = '';
      const top = h('div', 'ylt-sum-top');
      const progress = sum.total ? `　${sum.count} / ${sum.total} 句` : `　${sum.count} 句`;
      const title = h('b', null, '跟讀回饋');
      title.append(h('span', 'ylt-sum-prog', progress + (sum.avg != null ? `・平均 ${sum.avg} 分` : '')));
      top.append(title);
      const acts = h('span', 'ylt-sum-acts');
      const dl = h('button', 'ylt-btn', '下載');
      dl.addEventListener('click', () => downloadSummary(Shadow.summary() || lastSummary));
      let clearAt = 0;
      const clr = h('button', 'ylt-btn', '清除');
      clr.title = '刪掉這支影片的跟讀紀錄，重新開始累積';
      clr.addEventListener('click', async () => {
        if (Date.now() - clearAt > 3000) {
          clearAt = Date.now();
          clr.textContent = '再按一次清除';
          setTimeout(() => (clr.textContent = '清除'), 3000);
          return;
        }
        await Shadow.clearLog();
        hideSummary();
      });
      const fold = h('button', 'ylt-btn', open ? '收合' : '展開');
      fold.addEventListener('click', () => {
        if (summaryEl.classList.contains('ylt-sum-closed')) return showSummary(Shadow.summary() || lastSummary, true); // 重算：重點可能是後來才載入的
        summaryEl.classList.add('ylt-sum-closed');
        fold.textContent = '展開';
      });
      acts.append(dl, clr, fold);
      top.append(acts);
      summaryEl.append(top);

      const stats = [`累計練了 ${sum.count} 句`, `約 ${sum.minutes} 分鐘`];
      if (sum.avg != null) stats.push(`平均 ${sum.avg} 分`, `90 分以上 ${sum.good} 句`);
      summaryEl.append(h('div', 'ylt-sum-stats', stats.join('　·　')));

      if (sum.weak.length) {
        summaryEl.append(h('div', 'ylt-sum-h', `需要加強（${sum.weak.length} 句）`));
        for (const r of sum.weak.slice(0, 6)) {
          const row = h('div', 'ylt-sum-row');
          const head = h('div', 'ylt-sum-line');
          const badge = h('span', 'ylt-score ' + (r.last.score >= 60 ? 'ylt-mid' : 'ylt-bad'), String(r.last.score));
          const orig = h('span', 'ylt-sum-orig');
          const miss = new Set(r.last.miss);
          r.u.orig.split(/(\s+)/).forEach((w) => {
            const sp = h('span', miss.has(w) ? 'ylt-miss' : null, w);
            orig.append(sp);
          });
          head.append(badge, orig);
          if (r.u.recUrl) {
            const play = h('button', 'ylt-play', '▶');
            play.title = '聽我的讀音';
            play.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (video && !video.paused) video.pause();
              Shadow.playMine(r.u);
            });
            head.append(play);
          }
          row.append(head);
          if (r.last.heard) row.append(h('div', 'ylt-sum-sub', '聽到：' + r.last.heard));
          if (r.last.tip) row.append(h('div', 'ylt-sum-sub', '💡 ' + r.last.tip));
          row.title = '點一下跳到這句';
          row.addEventListener('click', () => {
            if (!video) return;
            video.currentTime = r.u.t;
            r.u.el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          });
          summaryEl.append(row);
        }
      } else if (sum.avg != null) {
        summaryEl.append(h('div', 'ylt-sum-sub', '每句都在 80 分以上，做得很好！'));
      }

      if (sum.missed.length) {
        summaryEl.append(h('div', 'ylt-sum-h', '常唸錯的字'));
        const chips = h('div', 'ylt-sum-chips');
        for (const [w, n] of sum.missed) chips.append(h('span', 'ylt-chip', n > 1 ? `${w} ×${n}` : w));
        summaryEl.append(chips);
      }

      summaryEl.append(h('div', 'ylt-sum-h', `這次的片語和文法（${sum.notes.length}）`));
      if (!sum.notes.length) {
        summaryEl.append(h('div', 'ylt-sum-sub', prefs.notes
          ? '練過的句子裡沒有標到片語或文法（大部分句子不會標，多練幾句就會出現）'
          : '「重點」關著。打開工具列的「重點」，才會標出片語和文法'));
      } else {
        for (const n of sum.notes) {
          const row = h('div', 'ylt-sum-note');
          row.append(h('b', n.kind === 'grammar' ? 'ylt-ng' : 'ylt-np', (n.kind === 'grammar' ? '文法　' : '片語　') + n.text), document.createTextNode('　' + n.note));
          summaryEl.append(row);
        }
      }
      summaryEl.hidden = false;
      if (open && !live) summaryEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function downloadSummary(sum) {
      if (!sum) return;
      const L = [`${videoTitle()}　跟讀回饋`, location.href, new Date().toLocaleString('zh-TW'), ''];
      L.push(`累計練了 ${sum.count}${sum.total ? ' / ' + sum.total : ''} 句，約 ${sum.minutes} 分鐘` + (sum.avg != null ? `，平均 ${sum.avg} 分，90 分以上 ${sum.good} 句` : ''), '');
      if (sum.weak.length) {
        L.push('【需要加強】');
        for (const r of sum.weak) {
          L.push(`[${fmt(r.u.t)}] ${r.last.score} 分　${r.u.orig}`);
          if (r.last.miss.length) L.push(`        唸錯：${r.last.miss.join('、')}`);
          if (r.last.heard) L.push(`        聽到：${r.last.heard}`);
          if (r.last.tip) L.push(`        建議：${r.last.tip}`);
        }
        L.push('');
      }
      if (sum.missed.length) L.push('【常唸錯的字】', sum.missed.map(([w, n]) => (n > 1 ? `${w} ×${n}` : w)).join('、'), '');
      if (sum.notes.length) {
        L.push('【片語和文法】');
        for (const n of sum.notes) L.push(`${n.kind === 'grammar' ? '文法' : '片語'}　${n.text}：${n.note}`, `        例句：${n.from}`);
      }
      const blob = new Blob([L.join('\n')], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (videoTitle() || 'youtube').replace(/[\\/:*?"<>|]/g, '_') + '（跟讀回饋）.txt';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    function note(text) {
      if (!root) return;
      countEl.textContent = text;
      clearTimeout(noteTimer);
      noteTimer = setTimeout(updateCount, 4000);
    }

    function syncPrefs() {
      if (!root) return;
      root.classList.toggle('ylt-blur', prefs.blur);
      root.classList.toggle('ylt-collapsed', prefs.collapsed);
      root.classList.toggle('ylt-nonotes', !prefs.notes);
      for (const b of root.querySelectorAll('[data-pref]')) {
        b.classList.toggle('ylt-on', !!prefs[b.dataset.pref]);
        if (b.dataset.pref === 'collapsed') b.textContent = prefs.collapsed ? '展開' : '收合';
      }
    }

    function updateCount() {
      if (!root) return;
      countEl.textContent = entries.length ? `${entries.length} 句` : '';
      root.classList.toggle('ylt-has-items', entries.length > 0);
    }

    // 放到影片右邊（推薦影片上方）；視窗太窄時 YouTube 會把右欄移到下面，就放在影片下方
    function place() {
      const onWatch = location.pathname === '/watch';
      if (!settings.enabled || !settings.showPanel || !onWatch) {
        root?.remove();
        return;
      }
      if (!root) build();
      if (videoId() !== forVideo) {
        forVideo = videoId();
        clear();
      }
      const side = document.querySelector('#secondary-inner');
      const target = side && side.offsetParent !== null ? side : document.querySelector('#below');
      if (target && root.parentElement !== target) target.prepend(root);
    }

    function render(e) {
      const orig = e.el.querySelector('.ylt-orig');
      orig.textContent = '';
      fillNotes(orig, e.orig, e.notes, (n) => {
        const box = e.el.querySelector('.ylt-notes');
        const same = box.dataset.open === n.text;
        box.dataset.open = same ? '' : n.text;
        box.textContent = '';
        if (same) return;
        const k = document.createElement('b');
        k.className = n.kind === 'grammar' ? 'ylt-ng' : 'ylt-np';
        k.textContent = (n.kind === 'grammar' ? '文法　' : '片語　') + n.text;
        box.append(k, document.createTextNode('　' + n.note));
      });
      const tr = e.el.querySelector('.ylt-trans');
      tr.textContent = e.trans || (e.error ? '⚠ ' + e.error : e.state === undefined || e.state === 'pending' ? '翻譯中…' : '');
      tr.classList.toggle('ylt-error', !e.trans && !!e.error);
      e.el.querySelector('.ylt-play').style.display = e.recUrl ? '' : 'none';
      const badge = e.el.querySelector('.ylt-score');
      if (e.score != null) {
        badge.textContent = e.score;
        badge.className = 'ylt-score ' + (e.score >= 90 ? 'ylt-good' : e.score >= 60 ? 'ylt-mid' : 'ylt-bad');
        badge.title = e.tip ? '💡 ' + e.tip : '跟讀分數';
      }
    }

    function makeEl(e) {
      const el = document.createElement('div');
      el.className = 'ylt-item';
      el.innerHTML = '<div class="ylt-left"><span class="ylt-time"></span><span class="ylt-score"></span><button class="ylt-play" title="聽我的讀音">▶</button></div><div class="ylt-text"><div class="ylt-orig"></div><div class="ylt-trans"></div><div class="ylt-notes"></div></div>';
      el.querySelector('.ylt-time').textContent = fmt(e.t);
      el.querySelector('.ylt-play').addEventListener('click', (ev) => {
        ev.stopPropagation(); // 不要觸發「跳到這句」
        if (video && !video.paused) video.pause();
        Shadow.playMine(e);
      });
      el.addEventListener('click', () => {
        if (window.getSelection()?.toString()) return; // 正在選字（例如要查單字），不要跳
        if (!video) return;
        if (Shadow.on()) return Shadow.jumpTo(e.t + 0.01); // 跟讀中：從這句開始練
        video.currentTime = e.t;
        video.play();
      });
      e.el = el;
      render(e);
    }

    // 新的一句；如果只是同一句變長，更新最後那句就好
    function add(text, growing) {
      place();
      if (growing && current && entries.includes(current)) {
        current.orig = text;
        current.trans = '';
        current.error = '';
        render(current);
        return current;
      }
      const t = Math.max(0, (video?.currentTime || 0) - 0.6);
      // 倒帶重看時，同一句已經在清單裡就不重複加
      const existing = entries.find((e) => e.orig === text && Math.abs(e.t - t) < 30);
      if (existing) {
        current = existing;
        return existing;
      }
      const e = { t, orig: text, trans: '', error: '' };
      makeEl(e);
      let i = entries.length;
      while (i > 0 && entries[i - 1].t > t) i--;
      entries.splice(i, 0, e);
      if (list) list.insertBefore(e.el, entries[i + 1]?.el || null);
      current = e;
      updateCount();
      highlight();
      return e;
    }

    function setTranslation(e, forText, trans) {
      if (!e || e.orig !== forText) return; // 這句後來又變長了，舊譯文作廢
      e.trans = trans;
      e.error = '';
      if (e.el) render(e);
    }

    function setError(e, forText, error) {
      if (!e || e.orig !== forText || e.trans) return;
      e.error = error;
      if (e.el) render(e);
    }

    function highlight() {
      if (!video || !entries.length || !list) return;
      const now = video.currentTime + 0.3;
      let active = null;
      for (const e of entries) {
        if (e.t <= now) active = e;
        else break;
      }
      const prev = list.querySelector('.ylt-active');
      if (prev && prev !== active?.el) prev.classList.remove('ylt-active');
      if (!active || active.el.classList.contains('ylt-active')) return;
      active.el.classList.add('ylt-active');
      // 使用者剛自己捲動過就先不要搶畫面
      if (prefs.autoScroll && Date.now() - userScrollAt > 4000 && !prefs.collapsed) {
        list.scrollTo({ top: active.el.offsetTop - list.clientHeight / 3, behavior: 'smooth' });
      }
    }

    function clear() {
      entries = [];
      current = null;
      hideSummary(); // 換影片了，前一支的回饋卡收起來
      if (list) list.innerHTML = '';
      updateCount();
    }

    function download() {
      if (!entries.length) return;
      const lines = [videoTitle(), location.href, ''];
      for (const e of entries) {
        lines.push(`[${fmt(e.t)}] ${e.orig}`, `        ${e.trans}`);
        for (const n of e.notes || []) lines.push(`        ${n.kind === 'grammar' ? '【文法】' : '【片語】'}${n.text}：${n.note}`);
        lines.push('');
      }
      const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (videoTitle() || 'youtube') .replace(/[\\/:*?"<>|]/g, '_') + '（字幕對照）.txt';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    // 一次放入整部影片的字幕（提前翻譯模式）
    function load(items) {
      place();
      forVideo = videoId();
      clear();
      entries = items;
      const frag = document.createDocumentFragment();
      for (const e of entries) {
        makeEl(e);
        frag.appendChild(e.el);
      }
      list?.appendChild(frag);
      updateCount();
      highlight();
    }

    function refresh(e) {
      if (e.el) render(e);
    }

    // 這句之前的幾句（含譯文），讓 Claude 沿用前面的譯法
    function recent(e, n) {
      const i = entries.indexOf(e);
      return entries.slice(Math.max(0, i - n), i < 0 ? entries.length : i).map((x) => ({ orig: x.orig, trans: x.trans }));
    }

    return { place, add, setTranslation, setError, highlight, recent, load, refresh, syncShadow, note, showSummary, hideSummary, notesOn: () => prefs.notes };
  })();

  // ---------- 提前翻譯：拿到整部影片的字幕檔，趁還沒播到就先翻好 ----------
  const Ahead = (() => {
    let lang = 'en';
    let units = null; // [{ t, end, orig, trans, error, state: '' | 'pending' | 'done' | 'failed', tries }]
    let forVideo = '';
    let inflight = 0;
    let shown = '';
    let cursor = 0;
    const BATCH = 12; // 一次翻幾句：claude -p 每次啟動要約 2 秒，一次多翻幾句幾乎不會更慢
    const FIRST_BATCH = 4; // 剛開始或跳轉時先翻少一點，譯文更快出現
    const AHEAD_SEC = 120; // 最多提前翻到兩分鐘後，避免一打開就把整部影片翻完、浪費額度
    const MAX_INFLIGHT = 2;

    window.addEventListener('message', (ev) => {
      if (ev.source !== window || ev.data?.source !== 'ylt-hook') return;
      let url;
      try {
        url = new URL(ev.data.url, location.href);
      } catch {
        return;
      }
      const v = url.searchParams.get('v');
      if (!v || v !== videoId()) return; // 廣告或別支影片的字幕
      const trackLang = url.searchParams.get('lang') || 'en';
      if (url.searchParams.get('tlang')) return; // YouTube 自己的自動翻譯，不用
      let data;
      try {
        data = JSON.parse(ev.data.body);
      } catch {
        return; // 不是 json3 格式就退回即時模式
      }
      const list = buildUnits(data);
      if (!list.length) return;
      // 播放器常會重複抓同一份字幕，內容一樣就保留已經翻好的
      if (units && forVideo === v && units.length === list.length && units.every((u, i) => u.orig === list[i].orig)) return;
      units = list;
      forVideo = v;
      lang = trackLang;
      cursor = 0;
      shown = '';
      Panel.load(units);
      fillFromCache().then(tick);
    });

    // 之前翻過就直接用存檔
    async function fillFromCache() {
      const mine = units;
      await Cache.load();
      if (mine !== units) return;
      for (const u of units) {
        const saved = Cache.get(u.orig);
        if (saved && !u.trans) {
          Object.assign(u, { trans: saved.trans, notes: saved.notes || [], state: 'done', error: '' });
          Panel.refresh(u);
        }
      }
    }

    // 把字幕檔切成一句一句：遇到句尾標點、停頓、或太長就斷句
    function buildUnits(data) {
      const chunks = [];
      for (const ev of data.events || []) {
        if (!ev.segs) continue;
        const base = ev.tStartMs || 0;
        const evEnd = base + (ev.dDurationMs || 0);
        for (const sg of ev.segs) {
          const text = (sg.utf8 || '').replace(/\n/g, ' ');
          if (text.trim()) chunks.push({ t: base + (sg.tOffsetMs || 0), text, evEnd });
        }
      }
      chunks.sort((a, b) => a.t - b.t);
      const out = [];
      let cur = null;
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        const next = chunks[i + 1];
        if (!cur) cur = { t: c.t, text: '' };
        const needSpace = cur.text && !/\s$/.test(cur.text) && !/^\s/.test(c.text);
        cur.text += (needSpace ? ' ' : '') + c.text;
        const plain = cur.text.replace(ABBR, '');
        const endsSentence = /[.?!。？！]["')\]」』]*\s*$/.test(plain);
        const pause = next ? next.t - c.evEnd > 800 : true;
        if (!next || endsSentence || pause || cur.text.length > 110) {
          const endMs = next ? Math.min(next.t, Math.max(c.evEnd, c.t + 1000)) : Math.max(c.evEnd, c.t + 1000);
          const orig = clean(cur.text);
          if (orig) out.push({ t: cur.t / 1000, end: endMs / 1000, orig, trans: '', error: '', state: '', tries: 0 });
          cur = null;
        }
      }
      return out;
    }

    function active() {
      return !!units && forVideo === videoId();
    }

    function at(now) {
      if (!units.length) return null;
      // 通常是順著播放，從上次的位置往前後找就好
      if (cursor >= units.length) cursor = units.length - 1;
      while (cursor > 0 && units[cursor].t > now) cursor--;
      while (cursor < units.length - 1 && units[cursor + 1].t <= now) cursor++;
      const u = units[cursor];
      return u.t <= now && now < u.end ? u : null;
    }

    // 影片上的譯文跟著播放時間走
    function tick() {
      if (!active() || !video || !settings.enabled) return;
      if (player?.classList.contains('ad-showing')) {
        hide();
        shown = '';
        return;
      }
      if (Shadow.on()) {
        schedule(); // 跟讀模式自己畫字幕，這裡只負責繼續提前翻譯
        return;
      }
      const u = at(video.currentTime);
      const text = u?.trans || '';
      if (text !== shown) {
        shown = text;
        if (text) show(text);
        else hide();
      }
      schedule();
    }

    function schedule() {
      if (!active() || !video) return;
      const now = video.currentTime;
      while (inflight < MAX_INFLIGHT) {
        const i = units.findIndex((u) => !u.state && u.end > now - 1);
        if (i < 0 || units[i].t > now + AHEAD_SEC) return;
        const size = units[i].t <= now + 3 ? FIRST_BATCH : BATCH;
        const batch = [];
        for (let j = i; j < units.length && batch.length < size && !units[j].state; j++) batch.push(units[j]);
        run(batch, i);
      }
    }

    async function run(batch, i) {
      const mine = units;
      inflight++;
      batch.forEach((u) => {
        u.state = 'pending';
        Panel.refresh(u);
      });
      const context = mine.slice(Math.max(0, i - 3), i).filter((u) => u.trans).map((u) => ({ orig: u.orig, trans: u.trans }));
      const res = await send({
        type: 'translate-batch', lines: batch.map((u) => u.orig), tl: settings.targetLang, model: settings.model,
        context, title: videoTitle(), channel: channelName(), description: videoDescription(),
        glossary: parseGlossary(), termStyle: settings.termStyle, notes: true,
      });
      inflight--;
      if (mine !== units) return; // 已經換影片了
      batch.forEach((u, k) => {
        const tr = res?.ok ? res.lines?.[k] : '';
        if (tr) {
          u.notes = res.notes?.[k] || [];
          Cache.put(u.orig, tr, u.notes);
          u.trans = tr;
          u.error = '';
          u.state = 'done';
        } else {
          u.tries++;
          u.state = u.tries < 2 ? '' : 'failed'; // 失敗的句子重試一次
          u.error = u.state === 'failed' ? (res?.error || '這句沒翻到') : '';
        }
        Panel.refresh(u);
      });
      if (!res?.ok && res?.error !== lastClaudeError) {
        lastClaudeError = res?.error || '';
        console.warn('[YLT] 翻譯失敗：', res?.error);
      }
      if (res?.ok) tick();
      else setTimeout(tick, 2000); // 出錯時稍等再試，不要一直狂叫 claude
    }

    // 換了語言、模型或詞彙表：先找有沒有這組設定的存檔，沒有的才重翻
    function retranslate() {
      if (!units) return;
      for (const u of units) Object.assign(u, { trans: '', notes: null, error: '', state: '', tries: 0 });
      units.forEach(Panel.refresh);
      shown = '';
      fillFromCache().then(tick);
    }

    function reset() {
      if (forVideo !== videoId()) {
        units = null;
        forVideo = '';
        shown = '';
      }
    }

    // 跟讀用：找出這個時間點正在講（或下一句要講）的句子
    function indexAt(time) {
      if (!active()) return -1;
      const i = units.findIndex((u) => time < u.end);
      return i;
    }

        // 語音辨識要用地區代碼（en → en-US）
    const REGION = { en: 'en-US', ja: 'ja-JP', ko: 'ko-KR', zh: 'zh-TW', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', it: 'it-IT', pt: 'pt-BR', vi: 'vi-VN', th: 'th-TH' };
    const speechLang = () => (lang.includes('-') ? lang : REGION[lang] || lang);

    return { active, tick, retranslate, reset, indexAt, lang: speechLang, units: () => (active() ? units : null) };
  })();

  // ---------- 跟讀（shadowing）：播一句 → 暫停讓你跟著唸 → 下一句 ----------
  const Shadow = (() => {
    const opts = { repeats: 1, speed: 1, pause: 1.5, score: 1, playback: 1 }; // 重複次數、速度、停頓 = 句長 × pause、評分（0 關、1 Gemini）、回放自己的錄音
    let on = false;
    let cur = -1; // 目前在練的句子
    let left = 0; // 這句還要再重複幾次
    let phase = 'idle'; // listen：正在播這句；turn：換你唸
    let timer = null;
    let raf = 0;
    let painted = '';
    let selfSeek = false;
    let prevRate = 1;
    // 跟讀紀錄：每支影片一份，存在 chrome.storage.local，中途休息、重新整理都會接著累積
    // { vid, ms: 累計練習時間, items: { 原句: { t, tries: [{ score, heard, miss, tip }] } } }
    let log = null;
    let sessionStart = 0;
    let logTimer = null;
    const logKey = (vid) => 'shlog:' + vid;
    async function loadLog() {
      const vid = videoId();
      if (log?.vid === vid) return log;
      const r = await chrome.storage.local.get(logKey(vid));
      log = { vid, ms: 0, items: {}, ...(r[logKey(vid)] || {}) };
      log.vid = vid;
      return log;
    }
    function saveLog() {
      clearTimeout(logTimer);
      const l = log;
      if (!l) return;
      logTimer = setTimeout(() => chrome.storage.local.set({ [logKey(l.vid)]: { ms: l.ms, items: l.items } }), 500);
    }
    function logItem(u) {
      if (!log || log.vid !== videoId()) return null;
      return (log.items[u.orig] ||= { t: u.t, tries: [] });
    }
    async function clearLog() {
      const vid = videoId();
      await chrome.storage.local.remove(logKey(vid));
      log = { vid, ms: 0, items: {} };
      if (on) sessionStart = Date.now();
    }

    chrome.storage.local.get({ shadowPrefs: opts }, (r) => {
      Object.assign(opts, r.shadowPrefs);
      opts.score = opts.score ? 1 : 0; // 舊版的「分數＋建議」(2) 也當作開
      Panel.syncShadow(on, opts);
    });
    const save = () => chrome.storage.local.set({ shadowPrefs: opts });

    function toggle() {
      on ? stop() : start();
    }

    async function start() {
      if (!video) return;
      await loadLog();
      if (on) return;
      if (!Ahead.active()) {
        Panel.note('這支影片還沒拿到完整字幕，暫時不能跟讀（先開 CC 播一下）');
        return;
      }
      cur = Ahead.indexAt(video.currentTime);
      if (cur < 0) return;
      on = true;
      prevRate = video.playbackRate;
      video.playbackRate = opts.speed;
      left = opts.repeats - 1;
      sessionStart = Date.now();
      Panel.syncShadow(on, opts);
      // 按下「跟讀」時就開麥克風：第一次會跳出權限詢問，也確保錄音可以啟動
      if (opts.score || opts.playback) openMic().then((m) => m.ctx.resume()).catch(() => {
        recBroken = true;
        Panel.note('要允許 YouTube 使用麥克風才能評分');
      });
      playCurrent();
      raf = requestAnimationFrame(loop);
    }

    function stop(silent) {
      if (on && log && sessionStart) {
        log.ms += Date.now() - sessionStart;
        saveLog();
        if (!silent && Object.keys(log.items).length) Panel.showSummary(summarize(), true);
      }
      sessionStart = 0;
      on = false;
      phase = 'idle';
      clearTimeout(timer);
      closeMic();
      stopMine();
      cancelAnimationFrame(raf);
      if (video) video.playbackRate = prevRate;
      painted = '';
      hide();
      Panel.syncShadow(on, opts);
      Ahead.tick();
    }

    function seekTo(t) {
      selfSeek = true;
      video.currentTime = t;
    }

    function playCurrent() {
      const u = Ahead.units()?.[cur];
      if (!u) return stop();
      clearTimeout(timer);
      stopCapture();
      stopMine();
      phase = 'listen';
      seekTo(Math.max(0, u.t - 0.05));
      paint(u, false);
      video.play();
    }

    // 每一格畫面檢查一次：播到句尾就暫停（timeupdate 一秒只有 4 次，不夠準）
    function loop() {
      if (!on) return;
      raf = requestAnimationFrame(loop);
      const units = Ahead.units();
      const u = units?.[cur];
      if (!u) return;
      if (phase === 'listen') {
        paint(u, false);
        if (!video.paused && video.currentTime >= u.end - 0.05) yourTurn(u);
      }
    }

    function yourTurn(u) {
      phase = 'turn';
      video.pause();
      // 輪到你唸才算練了這句
      if (logItem(u)) {
        saveLog();
        Panel.showSummary(summarize()); // 更新回饋卡（維持展開或收合）
      }
      const wait = Math.max(1.5, ((u.end - u.t) / opts.speed) * opts.pause);
      if ((opts.score || opts.playback) && !recBroken) return listen(u, wait);
      paint(u, 'turn', { wait });
      timer = setTimeout(next, wait * 1000);
    }

    // ---------- 發音評分：自己錄音，交給 Gemini 聽（語音辨識＋評分都由 Gemini 做） ----------
    let mic = null; // { stream, ctx, source, node }：跟讀期間麥克風一直開著，不用每句重新要權限
    let capture = null; // 這一句正在錄的狀態

    async function openMic() {
      if (mic) return mic;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) => capture?.push(e.inputBuffer.getChannelData(0));
      source.connect(node);
      node.connect(ctx.destination); // 不接上去 Chrome 不會呼叫 onaudioprocess；輸出是靜音
      mic = { stream, ctx, source, node };
      return mic;
    }

    function closeMic() {
      stopCapture();
      if (!mic) return;
      mic.node.disconnect();
      mic.source.disconnect();
      mic.stream.getTracks().forEach((t) => t.stop());
      mic.ctx.close();
      mic = null;
    }

    function stopCapture() {
      if (capture) capture.cancelled = true;
      capture = null;
    }

    // 錄這一句：偵測到開口後開始算，安靜 0.9 秒就當作講完
    function listen(u, wait) {
      const idx = cur;
      paint(u, 'turn', { wait, listening: true });
      openMic()
        .then(async (m) => {
          if (m.ctx.state === 'suspended') await m.ctx.resume();
          record(m, u, idx, wait);
        })
        .catch(() => {
          recBroken = true;
          Panel.note('要允許 YouTube 使用麥克風才能評分');
          timer = setTimeout(next, wait * 1000);
        });
    }

    let recBroken = false;

    function record(m, u, idx, wait) {
      if (!on || cur !== idx || phase !== 'turn') return;
      const rate = m.ctx.sampleRate;
      const frameSec = 4096 / rate;
      const c = { chunks: [], cancelled: false, spoke: false, startAt: 0, quiet: 0, floor: null, frames: 0 };
      c.push = (data) => {
        if (c.cancelled) return;
        const buf = new Float32Array(data); // 要複製：瀏覽器會重複使用同一塊記憶體
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        c.frames++;
        // 前 0.3 秒當作背景噪音的基準
        if (c.frames * frameSec < 0.3) c.floor = Math.max(c.floor || 0, rms);
        const loud = rms > Math.max(0.015, (c.floor || 0) * 3);
        c.chunks.push(buf);
        if (!c.spoke) {
          if (c.chunks.length > Math.ceil(0.4 / frameSec)) c.chunks.shift(); // 開口前只留 0.4 秒
          if (loud) {
            c.spoke = true;
            clearTimeout(timer);
            timer = setTimeout(finish, 15000); // 一句最多錄 15 秒
          }
        } else {
          c.quiet = loud ? 0 : c.quiet + frameSec;
          if (c.quiet >= 0.9) finish();
        }
        meter(rms);
      };
      const finish = () => {
        if (c.cancelled) return;
        c.cancelled = true;
        if (capture === c) capture = null;
        clearTimeout(timer);
        if (!c.spoke) {
          paint(u, 'result', { score: null });
          timer = setTimeout(next, 1200);
          return;
        }
        grade(u, idx, toWav(c.chunks, rate));
      };
      capture = c;
      timer = setTimeout(() => !c.spoke && finish(), (wait + 1) * 1000); // 倒數完還沒開口就跳過
    }

    function meter(rms) {
      const fill = overlay.querySelector('.ylt-sh-level i');
      if (fill) fill.style.transform = `scaleX(${Math.min(1, rms * 12)})`;
    }

    // 轉成 16kHz 單聲道 WAV（Gemini 支援 WAV；檔案也比較小）
    function toWav(chunks, rate) {
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const ratio = rate / 16000;
      const n = Math.floor(total / ratio);
      const pcm = new Int16Array(n);
      let src = 0;
      let ci = 0;
      let off = 0;
      const sample = () => {
        while (ci < chunks.length && off >= chunks[ci].length) {
          off -= chunks[ci].length;
          ci++;
        }
        return ci < chunks.length ? chunks[ci][off] : 0;
      };
      for (let i = 0; i < n; i++) {
        // 每個輸出樣本取對應那段的平均，避免降頻時出現雜音
        const end = Math.floor((i + 1) * ratio);
        let sum = 0;
        let cnt = 0;
        for (; src < end; src++, off++, cnt++) sum += sample();
        const v = Math.max(-1, Math.min(1, cnt ? sum / cnt : 0));
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      const buf = new ArrayBuffer(44 + pcm.length * 2);
      const dv = new DataView(buf);
      const str = (o, t) => [...t].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
      str(0, 'RIFF');
      dv.setUint32(4, 36 + pcm.length * 2, true);
      str(8, 'WAVE');
      str(12, 'fmt ');
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, 16000, true);
      dv.setUint32(28, 32000, true);
      dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true);
      str(36, 'data');
      dv.setUint32(40, pcm.length * 2, true);
      new Int16Array(buf, 44).set(pcm);
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return { b64: btoa(bin), blob: new Blob([buf], { type: 'audio/wav' }) };
    }

    async function grade(u, idx, wav) {
      phase = 'result';
      if (u.recUrl) URL.revokeObjectURL(u.recUrl);
      u.recUrl = URL.createObjectURL(wav.blob); // 留著，之後可以在面板上重聽
      Panel.refresh(u);
      if (!opts.score) {
        // 只回放、不評分
        paint(u, 'result', { playing: true });
        await playMine(u);
        if (on && cur === idx && phase === 'result') timer = setTimeout(next, 400);
        return;
      }
      paint(u, 'result', { pending: true, playing: !!opts.playback });
      // 一邊播你的錄音，一邊讓 Gemini 評分，兩個都好了才顯示結果
      const [res] = await Promise.all([
        send({ type: 'assess-audio', audio: wav.b64, mime: 'audio/wav', target: u.orig, lang: Ahead.lang() }),
        opts.playback ? playMine(u) : null,
      ]);
      if (!on || cur !== idx || phase !== 'result') return; // 等結果時已經換句了
      if (!res?.ok) {
        paint(u, 'result', { error: res?.error || '評分失敗' });
        timer = setTimeout(next, 3000);
        return;
      }
      const r = res.result;
      u.score = r.score;
      u.tip = [r.tip, r.fluency].filter(Boolean).join('　');
      const item = logItem(u);
      if (item) {
        item.tries.push({ score: r.score, heard: r.heard, miss: (r.words || []).filter((w) => !w.ok).map((w) => w.word), tip: r.tip });
        item.tries = item.tries.slice(-3); // 每句留最近 3 次就好
        saveLog();
        Panel.showSummary(summarize()); // 分數出來就更新回饋卡
      }
      Panel.refresh(u);
      paint(u, 'result', { score: r.score, heard: r.heard, marks: marksFor(u.orig, r.words), tip: r.tip, fluency: r.fluency });
      timer = setTimeout(next, r.score >= 90 ? 2500 : 5000); // 分數低時留久一點讓你看建議
    }

    // 整理這一輪的練習：分數、要加強的句子、常錯的字、出現過的重點
    function summarize() {
      const byOrig = new Map((Ahead.units() || []).map((u) => [u.orig, u]));
      const rows = Object.entries(log.items)
        .map(([orig, it]) => ({ u: byOrig.get(orig) || { orig, t: it.t, notes: [] }, last: it.tries[it.tries.length - 1] }))
        .sort((a, b) => a.u.t - b.u.t);
      const scored = rows.filter((r) => r.last);
      const missCount = new Map();
      for (const r of scored) {
        for (const w of r.last.miss || []) {
          const k = w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
          if (k) missCount.set(k, (missCount.get(k) || 0) + 1);
        }
      }
      const notes = [];
      const seen = new Set();
      for (const { u } of rows) {
        for (const n of u.notes || []) {
          const k = n.kind + '|' + n.text.toLowerCase();
          if (!seen.has(k)) {
            seen.add(k);
            notes.push({ ...n, from: u.orig });
          }
        }
      }
      const ms = log.ms + (on && sessionStart ? Date.now() - sessionStart : 0);
      return {
        minutes: Math.max(1, Math.round(ms / 60000)),
        count: rows.length,
        total: Ahead.units()?.length || 0,
        avg: scored.length ? Math.round(scored.reduce((a, r) => a + r.last.score, 0) / scored.length) : null,
        good: scored.filter((r) => r.last.score >= 90).length,
        weak: scored.filter((r) => r.last.score < 80).sort((a, b) => a.last.score - b.last.score),
        missed: [...missCount].sort((a, b) => b[1] - a[1]).slice(0, 10),
        notes,
      };
    }

    // 播放自己的錄音
    let player2 = null;
    function playMine(u) {
      stopMine();
      if (!u?.recUrl) return Promise.resolve();
      const a = new Audio(u.recUrl);
      player2 = a;
      return new Promise((resolve) => {
        a.onended = a.onerror = a.onpause = () => resolve();
        a.play().catch(resolve);
      });
    }
    function stopMine() {
      if (player2) {
        player2.pause();
        player2 = null;
      }
    }

    // Gemini 逐字回傳對錯；字數和原句一樣就用原句（保留大小寫、標點），不然直接用 Gemini 的字
    function marksFor(orig, words = []) {
      const parts = orig.split(/\s+/).filter(Boolean);
      const src = parts.length === words.length ? parts : words.map((w) => w.word);
      const out = [];
      src.forEach((w, i) => {
        if (i) out.push({ w: ' ', ok: null });
        out.push({ w, ok: words[i] ? !!words[i].ok : null });
      });
      return out;
    }

    function next() {
      clearTimeout(timer);
      if (left > 0) {
        left--;
      } else {
        cur++;
        left = opts.repeats - 1;
        if (cur >= (Ahead.units()?.length || 0)) return stop();
      }
      playCurrent();
    }

    function jumpTo(time) {
      const i = Ahead.indexAt(time);
      if (i < 0) return;
      cur = i;
      left = opts.repeats - 1;
      playCurrent();
    }

    function replay() {
      left = Math.max(left, 0);
      playCurrent();
    }

    function skip() {
      left = 0;
      next();
    }

    // mode：listen 播放中、turn 換你說、result 評分結果
    function paint(u, mode, extra = {}) {
      if (typeof mode === 'boolean') mode = mode ? 'turn' : 'listen';
      const key = mode + ':' + cur + ':' + !!u.trans;
      if (mode === 'listen' && painted === key) return;
      painted = key;
      clearTimeout(clearTimer);
      overlay.innerHTML = '';
      const box = document.createElement('div');
      box.className = 'ylt-sh' + (mode !== 'listen' ? ' ylt-sh-turn' : '');
      box.style.fontSize = settings.fontSize + 'px';
      const el = (cls, text) => {
        const d = document.createElement('div');
        d.className = cls;
        if (text != null) d.textContent = text;
        return d;
      };
      const orig = el('ylt-sh-orig');
      if (extra.marks) {
        for (const m of extra.marks) {
          const sp = document.createElement('b');
          sp.textContent = m.w;
          if (m.ok === true) sp.className = 'ylt-ok';
          if (m.ok === false) sp.className = 'ylt-miss';
          orig.appendChild(sp);
        }
      } else fillNotes(orig, u.orig, Panel.notesOn() ? u.notes : null);
      box.append(orig, el('ylt-sh-trans', u.trans || ''));
      // 聽和換你說的時候，直接把重點解釋放在譯文下面
      if (mode !== 'result' && Panel.notesOn()) {
        for (const n of u.notes || []) {
          const line = el('ylt-sh-note');
          const k = document.createElement('b');
          k.className = n.kind === 'grammar' ? 'ylt-ng' : 'ylt-np';
          k.textContent = (n.kind === 'grammar' ? '文法 ' : '片語 ') + n.text;
          line.append(k, document.createTextNode('　' + n.note));
          box.append(line);
        }
      }
      if (mode === 'turn') {
        const again = left > 0 ? `（這句再練 ${left} 次）` : '';
        box.append(el('ylt-sh-cue', '🎙 換你說' + again));
        if (extra.listening && !recBroken) {
          const lv = el('ylt-sh-level');
          lv.appendChild(document.createElement('i'));
          box.append(lv);
        }
        if (extra.wait) {
          const bar = el('ylt-sh-bar');
          const fill = document.createElement('i');
          fill.style.animationDuration = extra.wait + 's';
          bar.appendChild(fill);
          box.append(bar);
        }
      } else if (mode === 'result') {
        if (extra.playing && !extra.pending) box.append(el('ylt-sh-cue', '🔊 播放你的跟讀…'));
        else if (extra.pending) box.append(el('ylt-sh-cue ylt-dim', (extra.playing ? '🔊 播放你的跟讀　' : '') + '🎧 Gemini 正在聽…'));
        else if (extra.error) box.append(el('ylt-sh-tip ylt-bad', '⚠ ' + extra.error));
        else if (extra.score == null) box.append(el('ylt-sh-cue', '沒聽到聲音，下一句'));
        else {
          const sc = el('ylt-sh-score', `${extra.score} 分`);
          sc.classList.add(extra.score >= 90 ? 'ylt-good' : extra.score >= 60 ? 'ylt-mid' : 'ylt-bad');
          box.append(sc);
          if (extra.heard) box.append(el('ylt-sh-heard', '聽到：' + extra.heard));
          if (extra.tip) box.append(el('ylt-sh-tip', '💡 ' + extra.tip));
          if (extra.fluency) box.append(el('ylt-sh-tip', '🎵 ' + extra.fluency));
        }
      }
      overlay.appendChild(box);
      overlay.style.display = 'block';
    }

    function setOpt(k, v) {
      opts[k] = v;
      save();
      if (k === 'speed' && on && video) video.playbackRate = v;
      if (k === 'repeats' && on) left = Math.min(left, v - 1);
    }

    // 使用者自己拖進度條或點面板上的句子：從那句開始練
    function onSeeked() {
      if (selfSeek) {
        selfSeek = false;
        return;
      }
      if (!on) return;
      const i = Ahead.indexAt(video.currentTime);
      if (i < 0) return stop();
      cur = i;
      left = opts.repeats - 1;
      clearTimeout(timer);
      phase = 'listen';
      painted = '';
    }

    // 換你說的時候按播放鍵：不等倒數，直接下一句
    function onPlay() {
      if (on && (phase === 'turn' || phase === 'result')) skip();
    }

    document.addEventListener(
      'keydown',
      (e) => {
        if (!on || e.metaKey || e.ctrlKey || e.altKey) return;
        const tag = e.target?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
        const k = e.key.toLowerCase();
        if (k === 'r') replay();
        else if (k === 'p') playMine(Ahead.units()?.[cur]);
        else if (k === 'n') skip();
        else if (k === 'escape') stop();
        else return;
        e.preventDefault();
        e.stopPropagation();
      },
      true,
    );

    return { toggle, stop, setOpt, onSeeked, onPlay, jumpTo, playMine, clearLog, summary: () => (log && log.vid === videoId() ? summarize() : null), on: () => on, opts };
  })();

  // ---------- 掛到播放器上 ----------
  // 插件要讀 CC 字幕的文字才能翻譯，所以會在背景把 CC 打開；畫面上的 YouTube 字幕用 CSS 藏起來
  function tryAutoCC() {
    const btn = player.querySelector('.ytp-subtitles-button');
    if (btn && btn.getAttribute('aria-pressed') === 'false' && btn.offsetParent !== null) btn.click();
  }

  function attach() {
    const p = document.querySelector('#movie_player');
    if (p && p !== player) {
      player = p;
      observer?.disconnect();
      overlay = document.createElement('div');
      overlay.id = 'ylt-overlay';
      player.appendChild(overlay);
      observer = new MutationObserver(onCaptionChange);
      observer.observe(player, { childList: true, subtree: true, characterData: true });
      applySettings();
    }
    const v = player?.querySelector('video');
    if (v && v !== video) {
      video = v;
      video.addEventListener('timeupdate', Panel.highlight);
      video.addEventListener('timeupdate', Ahead.tick);
      video.addEventListener('seeked', Ahead.tick);
      video.addEventListener('seeked', Shadow.onSeeked);
      video.addEventListener('play', Shadow.onPlay);
    }
  }

  // YouTube 是單頁應用，換影片時播放器可能被替換，定期檢查
  setInterval(() => {
    attach();
    Panel.place();
    if (player && settings.enabled) tryAutoCC();
  }, 1500);
  document.addEventListener('yt-navigate-finish', () => {
    if (Shadow.on()) Shadow.stop(true); // 換影片了，不用整理回饋
    lastText = '';
    Ahead.reset();
    hide();
    Panel.place();
    setTimeout(() => player && settings.enabled && tryAutoCC(), 1500);
  });
  attach();
})();
