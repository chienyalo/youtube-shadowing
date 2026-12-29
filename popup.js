const DEFAULTS = {
  enabled: true, targetLang: 'zh-TW', fontSize: 24, showYtCaptions: false,
  model: 'sonnet', showPanel: true,
  termStyle: 'annotate', glossary: '',
};
const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, (s) => {
  $('enabled').checked = s.enabled;
  $('targetLang').value = s.targetLang;
  $('fontSize').value = s.fontSize;
  $('fsVal').textContent = s.fontSize;
  $('showYtCaptions').checked = s.showYtCaptions;
  $('showPanel').checked = s.showPanel;
  $('termStyle').value = s.termStyle;
  $('glossary').value = s.glossary;
  $('model').value = s.model;
});

for (const id of ['enabled', 'showYtCaptions', 'showPanel']) {
  $(id).addEventListener('change', (e) => chrome.storage.sync.set({ [id]: e.target.checked }));
}
for (const id of ['targetLang', 'model', 'termStyle']) {
  $(id).addEventListener('change', (e) => chrome.storage.sync.set({ [id]: e.target.value }));
}
$('fontSize').addEventListener('input', (e) => {
  $('fsVal').textContent = e.target.value;
  chrome.storage.sync.set({ fontSize: Number(e.target.value) });
});
$('glossary').addEventListener('change', (e) => chrome.storage.sync.set({ glossary: e.target.value }));

// ---------- 用量（插件自己的記錄，不含你在其他地方用的 Claude / Gemini） ----------
const GEMINI_DAILY = { 'gemini-3.5-flash-lite': 500 }; // 免費方案每日上限（AI Studio 上看到的）
const k = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + 'K' : String(n || 0));
const sum = (days, from) => {
  const out = { calls: 0, lines: 0, tin: 0, tout: 0, cost: 0, limited: 0 };
  for (const [day, models] of Object.entries(days || {})) {
    if (day < from) continue;
    for (const m of Object.values(models)) for (const f of Object.keys(out)) out[f] += m[f] || 0;
  }
  return out;
};
const daysAgo = (iso, n) => {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
};

function renderUsage(r) {
  const box = $('usage');
  if (!r?.ok) {
    box.textContent = '讀不到用量：' + (r?.error || '本機小程式沒有回應');
    return;
  }
  const { claude = {}, gemini = {} } = r.usage;
  const c1 = sum({ [r.today]: claude[r.today] }, r.today);
  const c7 = sum(claude, daysAgo(r.today, 6));
  const c30 = sum(claude, daysAgo(r.today, 29));
  const g1 = gemini[r.todayPacific] || {};
  const g7 = sum(gemini, daysAgo(r.todayPacific, 6));
  const rows = Object.entries(g1).map(([m, v]) => {
    const cap = GEMINI_DAILY[m];
    return `<tr><td>${m.replace('gemini-', '')}</td><td class="n">${v.calls || 0}${cap ? ' / ' + cap : ''}</td>${v.limited ? `<td class="muted">被限流 ${v.limited}</td>` : '<td></td>'}</tr>`;
  });
  box.innerHTML = `
    <b>Claude 翻譯</b>（訂閱額度）
    <table>
      <tr><td>今天</td><td class="n">${c1.calls} 次・${c1.lines} 句</td><td class="n">${k(c1.tin + c1.tout)} tokens</td></tr>
      <tr><td>近 7 天</td><td class="n">${c7.calls} 次・${c7.lines} 句</td><td class="n">${k(c7.tin + c7.tout)} tokens</td></tr>
      <tr><td>近 30 天</td><td class="n">${c30.calls} 次・${c30.lines} 句</td><td class="n">${k(c30.tin + c30.tout)} tokens</td></tr>
    </table>
    <div class="muted">換算 API 價格：今天 $${c1.cost.toFixed(2)}・近 30 天 $${c30.cost.toFixed(2)}（訂閱不另外收費）</div>
    <div style="margin-top:6px"><b>Gemini 評分</b>（免費額度，太平洋時間午夜重置）</div>
    <table>${rows.join('') || '<tr><td class="muted">今天還沒用</td></tr>'}</table>
    <div class="muted">近 7 天 ${g7.calls} 次・約 ${Math.round(g7.calls / 2)} 句${g7.limited ? `・被限流 ${g7.limited} 次` : ''}</div>`;
}

$('usageBox').addEventListener('toggle', (e) => {
  if (e.target.open) chrome.runtime.sendMessage({ type: 'usage' }).then(renderUsage, (err) => renderUsage({ ok: false, error: String(err) }));
});
