#!/usr/bin/python3
"""Chrome Native Messaging 主程式：收到字幕 → 呼叫 `claude -p` 翻譯 → 回傳譯文。

Chrome 會在插件連線時自動啟動這支程式，透過 stdin/stdout 交換訊息
（每則訊息前面是 4 bytes 的長度，後面是 JSON）。
"""
import datetime
import difflib
import json
import re
import os
import pwd
import shutil
import struct
import subprocess
import sys
import threading
import urllib.error
import urllib.request

# 瀏覽器啟動這支程式時 PATH 很陽春，所以除了 PATH 也直接找常見的安裝位置
SEARCH_PATH = os.pathsep.join([
    os.path.expanduser('~/.local/bin'),         # 官方安裝程式
    os.path.expanduser('~/.claude/local'),      # 舊版本機安裝
    '/opt/homebrew/bin',                        # Homebrew（Apple Silicon）
    '/usr/local/bin',                           # Homebrew（Intel）、npm 全域安裝
    '/usr/bin', '/bin',
    os.environ.get('PATH', ''),
])


CLAUDE_PATH_FILE = os.path.expanduser('~/.config/ylt/claude_path.txt')  # 裝在特殊位置時，把完整路徑寫在這裡


def find_claude():
    try:
        with open(CLAUDE_PATH_FILE) as f:
            custom = f.read().strip()
        if custom:
            return custom
    except OSError:
        pass
    return shutil.which('claude', path=SEARCH_PATH)


CLAUDE = find_claude()
TIMEOUT = 30
MAX_RUNNING = 3  # 同時最多跑幾個 claude；其餘的排隊
WORKDIR = os.path.dirname(os.path.abspath(__file__))

LANG_NAMES = {
    'zh-TW': '台灣繁體中文', 'zh-CN': '简体中文', 'en': 'English', 'ja': '日本語', 'ko': '한국어',
    'es': 'Español', 'fr': 'Français', 'de': 'Deutsch', 'vi': 'Tiếng Việt', 'th': 'ไทย',
}

out_lock = threading.Lock()
run_lock = threading.Lock()
slots = threading.Semaphore(MAX_RUNNING)
running = []  # [Popen]


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode('utf-8')
    with out_lock:
        sys.stdout.buffer.write(struct.pack('<I', len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (n,) = struct.unpack('<I', raw)
    return json.loads(sys.stdin.buffer.read(n).decode('utf-8'))


# ---------- 用量記錄：存在 ~/.config/ylt/usage.json，只記次數和 token，不記內容 ----------
USAGE_FILE = os.path.expanduser('~/.config/ylt/usage.json')
usage_lock = threading.Lock()
KEEP_DAYS = 60


def _today_local():
    return datetime.date.today().isoformat()


def _today_pacific():
    # Gemini 免費額度在太平洋時間午夜重置，用同一個日期才好對照上限
    try:
        from zoneinfo import ZoneInfo
        return datetime.datetime.now(ZoneInfo('America/Los_Angeles')).date().isoformat()
    except Exception:  # noqa: BLE001
        return (datetime.datetime.utcnow() - datetime.timedelta(hours=8)).date().isoformat()


def _load_usage():
    try:
        with open(USAGE_FILE) as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return {'claude': {}, 'gemini': {}}


def record_usage(kind, day, key, **add):
    """把 add 裡的數字加到 usage[kind][day][key]。"""
    with usage_lock:
        u = _load_usage()
        days = u.setdefault(kind, {})
        slot = days.setdefault(day, {}).setdefault(key, {})
        for k, v in add.items():
            slot[k] = slot.get(k, 0) + v
        for old in sorted(days)[:-KEEP_DAYS]:
            del days[old]
        os.makedirs(os.path.dirname(USAGE_FILE), exist_ok=True)
        tmp = USAGE_FILE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(u, f)
        os.replace(tmp, USAGE_FILE)


def usage_report():
    with usage_lock:
        u = _load_usage()
    return {'ok': True, 'usage': u, 'today': _today_local(), 'todayPacific': _today_pacific()}


TERM_RULES = {
    'annotate': '專有名詞、技術術語、人名第一次出現時寫成「中文譯名（原文）」，之後只用中文譯名。沒有通用中文譯名的（產品名、程式名稱等）直接保留原文。',
    'keep': '專有名詞、技術術語、人名、產品名一律保留原文不翻譯（例如 Transformer、token、OpenAI）。',
    'translate': '專有名詞、技術術語使用該領域在台灣最通用的中文譯名；人名、品牌、產品名保留原文。',
}


def build_prompt(msg):
    lang = LANG_NAMES.get(msg.get('tl'), msg.get('tl', '台灣繁體中文'))
    term_rule = TERM_RULES.get(msg.get('termStyle'), TERM_RULES['annotate'])
    system = (
        f'你是專業的影片字幕翻譯。把「目前字幕」翻譯成{lang}。\n'
        '- 只輸出譯文本身，不要引號、說明或原文。\n'
        '- 字幕可能是自動產生的：沒有標點、有聽錯的字、或句子被切斷。'
        '人名、產品名、術語常被聽錯（例如「cloud code」其實是「Claude Code」），'
        '請對照影片標題、頻道、說明欄把它們改回正確的寫法再翻譯。\n'
        f'- {term_rule}\n'
        '- 如果有「詞彙表」，表中的詞一定要照表翻譯，優先於其他規則。\n'
        '- 同一個詞在整部影片中保持同一個譯法，參考前面字幕已經用過的譯法。\n'
        '- 譯文長度和原文相近，適合當字幕閱讀。'
    )
    parts = []
    if msg.get('title'):
        parts.append(f"影片標題：{msg['title']}")
    if msg.get('channel'):
        parts.append(f"頻道：{msg['channel']}")
    if msg.get('description'):
        parts.append(f"影片說明欄（用來確認專有名詞的正確寫法）：\n{msg['description']}")
    glossary = msg.get('glossary') or []
    if glossary:
        parts.append('詞彙表（原文 → 譯法）：\n' + '\n'.join(f'{g[0]} → {g[1]}' for g in glossary))
    ctx = msg.get('context') or []
    if ctx:
        lines = []
        for c in ctx:
            if isinstance(c, dict):
                lines.append(f"原文：{c.get('orig', '')}" + (f"\n譯文：{c['trans']}" if c.get('trans') else ''))
            else:
                lines.append(str(c))
        parts.append('前面的字幕（僅供參考，不要翻譯）：\n' + '\n\n'.join(lines))
    parts.append(f"目前字幕：\n{msg['text']}")
    return system, '\n\n'.join(parts)


def build_batch_prompt(msg):
    """一次翻好幾句：輸入編號字幕，要求輸出同樣編號的譯文。"""
    system, _ = build_prompt(dict(msg, text=''))
    system = system.replace('把「目前字幕」翻譯成', '把「要翻譯的字幕」每一行分別翻譯成') + (
        '\n- 輸入的每一行前面有編號。輸出同樣的編號和同樣的行數，格式為「編號. 譯文」，一行一句。'
        '不要合併、拆分或略過任何一行，也不要輸出其他內容。'
    )
    if msg.get('notes'):
        lang = LANG_NAMES.get(msg.get('tl'), msg.get('tl', '台灣繁體中文'))
        system += (
            '\n\n另外，這些字幕是給語言學習者看的。在某一句的譯文那一行下面，'
            '可以加上這句值得學的片語或文法重點，格式為：\n'
            '編號+ 片語｜原文中的片語｜解釋\n'
            '編號+ 文法｜原文中的句型片段｜解釋\n'
            '規則：\n'
            '- 每句最多 2 個重點，大部分句子不用標；只標中級學習者值得學、在日常或這類影片常用的。\n'
            '- 不要標太基礎的（冠詞、現在式、常見單字）、專有名詞或單純的生字。\n'
            '- 「原文中的片語／句型片段」必須一字不差地出現在那句原文裡，越短越好（例如 put off、If I had known）。\n'
            f'- 解釋用{lang}，白話、20 字以內，少用文法術語，可以補一個常見搭配（例如：拖延，後面接 V-ing）。'
        )
    _, user = build_prompt(dict(msg, text='__LINES__'))
    numbered = '\n'.join(f'{i + 1}. {line}' for i, line in enumerate(msg['lines']))
    user = user.replace('目前字幕：\n__LINES__', '要翻譯的字幕：\n' + numbered)
    return system, user


# ---------- 發音評估：把錄音交給 Gemini 聽 ----------
GEMINI_KEY_FILE = os.path.expanduser('~/.config/ylt/gemini_key.txt')
# 依序嘗試：前面的忙線（503）、額度用完（429）或太慢，就換下一個
GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest']
GEMINI_TIMEOUT = 15
# 第三步只要 Gemini 寫建議；分數和逐字對錯由程式比對算出來
TIP_SCHEMA = {
    'type': 'OBJECT',
    'properties': {
        'tip': {'type': 'STRING', 'description': '最重要的一句改進建議，台灣繁體中文，40 字以內'},
        'fluency': {'type': 'STRING', 'description': '語調、重音、連音、節奏的簡短評語，台灣繁體中文，25 字以內'},
    },
    'required': ['tip', 'fluency'],
}


def _gemini(key, parts, schema=None):
    """依序試 GEMINI_MODELS，回傳 (文字, 錯誤)。"""
    body = {'contents': [{'parts': parts}]}
    if schema:
        body['generationConfig'] = {'responseMimeType': 'application/json', 'responseSchema': schema}
    last_err = '連不到 Gemini'
    for model in GEMINI_MODELS:
        req = urllib.request.Request(
            f'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
            data=json.dumps(body).encode('utf-8'),
            headers={'x-goog-api-key': key, 'Content-Type': 'application/json'},
        )
        try:
            with urllib.request.urlopen(req, timeout=GEMINI_TIMEOUT) as r:
                data = json.load(r)
            meta = data.get('usageMetadata') or {}
            record_usage('gemini', _today_pacific(), model, calls=1,
                         tin=meta.get('promptTokenCount', 0), tout=meta.get('candidatesTokenCount', 0))
            return ''.join(p.get('text', '') for p in data['candidates'][0]['content'].get('parts', [])), None
        except urllib.error.HTTPError as e:
            record_usage('gemini', _today_pacific(), model, calls=1, **({'limited': 1} if e.code == 429 else {'failed': 1}))
            detail = e.read().decode('utf-8', 'replace')
            try:
                detail = json.loads(detail)['error']['message']
            except Exception:  # noqa: BLE001
                pass
            hint = '（免費額度用完了，稍後再試）' if e.code == 429 else ''
            last_err = f'Gemini 錯誤 {e.code}{hint}：{detail[:200]}'
            if e.code not in (429, 500, 503, 404):
                break  # 金鑰錯誤這類問題，換模型也沒用
        except (KeyError, IndexError):
            last_err = 'Gemini 沒有回傳內容'
        except Exception as e:  # noqa: BLE001
            last_err = f'Gemini 沒有回應：{e}'
    return None, last_err


def _norm(w):
    return re.sub(r'[^\w]+', '', w.lower())  # 撇號也去掉：轉錄常把 it's 寫成 its，不算唸錯


def compare_words(target, heard):
    """把原句和實際聽到的內容逐字對齊，回傳 (每個原句字的對錯, 分數)。"""
    tgt = target.split()
    t_norm = [_norm(w) for w in tgt]
    h_norm = [w for w in (_norm(w) for w in heard.split()) if w]
    ok = [False] * len(tgt)
    sm = difflib.SequenceMatcher(None, t_norm, h_norm, autojunk=False)
    for a, b, size in sm.get_matching_blocks():
        for i in range(size):
            ok[a + i] = True
    for i, w in enumerate(t_norm):
        if not w:
            ok[i] = True  # 單獨的標點、破折號不算
    scored = [i for i, w in enumerate(t_norm) if w]
    hit = sum(ok[i] for i in scored)
    extra = max(0, len(h_norm) - hit - (len(scored) - hit))  # 多唸的字
    score = round(100 * hit / max(1, len(scored) + extra)) if scored else 0
    return [{'word': w, 'ok': ok[i]} for i, w in enumerate(tgt)], score


def assess_audio(msg):
    try:
        with open(GEMINI_KEY_FILE) as f:
            key = f.read().strip()  # strip：去掉存檔時多出來的換行
    except OSError:
        key = ''
    if not key:
        return {'ok': False, 'error': '還沒設定 Gemini 金鑰（~/.config/ylt/gemini_key.txt）'}
    target = msg.get('target', '')
    audio = {'inline_data': {'mime_type': msg.get('mime', 'audio/webm'), 'data': msg.get('audio', '')}}

    # 第一步：不告訴 Gemini 原句，只請它照實轉錄。知道原句的話，它會把唸錯的音腦補成正確。
    heard, err = _gemini(key, [audio, {'text': (
        f"Transcribe this audio ({msg.get('lang', 'en-US')}) verbatim, exactly as pronounced. "
        'The speaker is a language learner and may mispronounce words (for example saying "sink" instead of "think"). '
        'Do NOT correct mistakes and do not guess the intended sentence; write what you actually hear. '
        'If there is no speech, output nothing. Output only the transcript.'
    )}])
    if heard is None:
        return {'ok': False, 'error': err}
    heard = heard.strip().strip('"')
    if not re.search(r'\w', heard):
        return {'ok': True, 'result': {'heard': '', 'score': 0, 'words': [{'word': w, 'ok': False} for w in target.split()],
                                       'tip': '沒聽到聲音，靠近麥克風再試一次', 'fluency': ''}}

    # 第二步：程式逐字比對，算分數和紅字
    words, score = compare_words(target, heard)
    wrong = [w['word'] for w in words if not w['ok']]

    # 第三步：把比對結果交給 Gemini，寫一句建議（失敗也沒關係，分數照樣顯示）
    tip_text, _ = _gemini(key, [audio, {'text': (
        '你是親切的外語發音教練，學生是台灣人，正在做跟讀練習。\n'
        f'原句：{target}\n'
        f'學生實際唸出來（逐字轉錄）：{heard}\n'
        f"唸錯或漏掉的字：{'、'.join(wrong) if wrong else '沒有'}\n"
        '請根據上面的比對和錄音，給最重要的一句改進建議（例如 th 要咬舌、字尾子音不要吞掉），'
        '再用一句話評語調、重音、連音和節奏。都沒錯就具體稱讚做得好的地方。'
    )}], TIP_SCHEMA)
    tip = {}
    if tip_text:
        try:
            tip = json.loads(tip_text)
        except Exception:  # noqa: BLE001
            tip = {}
    return {'ok': True, 'result': {'heard': heard, 'score': score, 'words': words,
                                   'tip': tip.get('tip', ''), 'fluency': tip.get('fluency', '')}}


def run_assess(msg):
    out = assess_audio(msg)
    out['id'] = msg.get('id')
    send(out)


def parse_numbered(text, n):
    out = [''] * n
    for line in text.splitlines():
        m = re.match(r'^\s*(\d+)\s*[.、:：)）]\s*(.*)$', line)
        if m and 1 <= int(m.group(1)) <= n:
            out[int(m.group(1)) - 1] = m.group(2).strip()
    return out


def parse_notes(text, n, lines):
    """讀出「編號+ 片語｜原文｜解釋」，只留原文真的出現在那句裡的。"""
    out = [[] for _ in range(n)]
    for line in text.splitlines():
        m = re.match(r'^\s*(\d+)\s*\+\s*(片語|文法)\s*[｜|]\s*(.+?)\s*[｜|]\s*(.+?)\s*$', line)
        if not m or not 1 <= int(m.group(1)) <= n:
            continue
        i = int(m.group(1)) - 1
        span = m.group(3).strip('「」"\'')
        if span and span.lower() in lines[i].lower() and len(out[i]) < 2:
            out[i].append({'kind': 'phrase' if m.group(2) == '片語' else 'grammar', 'text': span, 'note': m.group(4)})
    return out


def translate(msg):
    with slots:
        _translate(msg)


def _translate(msg):
    rid = msg.get('id')
    batch = msg.get('type') == 'translate-batch'
    if batch:
        system, user = build_batch_prompt(msg)
    else:
        system, user = build_prompt(msg)
    if not CLAUDE:
        send({'id': rid, 'ok': False, 'error': '找不到 claude 指令：請先安裝並登入 Claude Code，或把 claude 的完整路徑寫進 ~/.config/ylt/claude_path.txt'})
        return
    cmd = [
        CLAUDE, '-p',
        '--model', msg.get('model') or 'sonnet',
        '--tools', '',               # 不給任何工具，純翻譯
        '--strict-mcp-config',       # 不載入 MCP 伺服器，啟動比較快
        '--setting-sources', '',     # 不讀使用者設定 / CLAUDE.md
        '--no-session-persistence',  # 不留對話紀錄
        '--system-prompt', system,
        '--output-format', 'json',   # 回傳 JSON，才拿得到 token 用量
    ]
    env = dict(os.environ)
    env.setdefault('USER', pwd.getpwuid(os.getuid()).pw_name)  # claude 要靠 USER 找鑰匙圈裡的登入資訊
    env['PATH'] = SEARCH_PATH
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             cwd=WORKDIR, env=env)
    except Exception as e:  # noqa: BLE001
        send({'id': rid, 'ok': False, 'error': f'無法啟動 claude：{e}'})
        return
    with run_lock:
        running.append(p)
    try:
        out, err = p.communicate(user.encode('utf-8'), timeout=TIMEOUT * (2 if batch else 1))
        if p.returncode == 0 and out.strip():
            try:
                res = json.loads(out.decode('utf-8'))
                use = res.get('usage') or {}
                record_usage('claude', _today_local(), msg.get('model') or 'sonnet', calls=1,
                             lines=len(msg['lines']) if batch else 1,
                             tin=use.get('input_tokens', 0) + use.get('cache_creation_input_tokens', 0)
                             + use.get('cache_read_input_tokens', 0),
                             tout=use.get('output_tokens', 0), cost=res.get('total_cost_usd') or 0)
                out = (res.get('result') or '').encode('utf-8') if not res.get('is_error') else b''
                if res.get('is_error'):
                    err = (res.get('result') or 'claude 回報錯誤').encode('utf-8')
                    p.returncode = 1
            except ValueError:
                pass  # 不是 JSON（舊版 claude）：照原本的純文字處理
        if p.returncode == 0 and out.strip() and batch:
            text = out.decode('utf-8')
            reply = {'id': rid, 'ok': True, 'lines': parse_numbered(text, len(msg['lines']))}
            if msg.get('notes'):
                reply['notes'] = parse_notes(text, len(msg['lines']), msg['lines'])
            send(reply)
        elif p.returncode == 0 and out.strip():
            send({'id': rid, 'ok': True, 'text': out.decode('utf-8').strip()})
        elif p.returncode < 0:
            send({'id': rid, 'ok': False, 'error': 'cancelled'})
        else:
            detail = (err or out).decode('utf-8', 'replace').strip()[-300:]
            send({'id': rid, 'ok': False, 'error': f'claude 結束碼 {p.returncode}：{detail}'})
    except subprocess.TimeoutExpired:
        p.kill()
        send({'id': rid, 'ok': False, 'error': 'claude 逾時'})
    finally:
        with run_lock:
            running.remove(p)


def main():
    while True:
        msg = read()
        if msg is None:
            break
        if msg.get('type') == 'usage':
            send(dict(usage_report(), id=msg.get('id')))
        elif msg.get('type') == 'ping':
            send({'id': msg.get('id'), 'ok': True, 'text': 'pong'})
        elif msg.get('type') == 'assess-audio':
            threading.Thread(target=run_assess, args=(msg,), daemon=True).start()
        elif msg.get('type') in ('translate', 'translate-batch'):
            threading.Thread(target=translate, args=(msg,), daemon=True).start()
    with run_lock:
        for p in running:
            p.kill()


if __name__ == '__main__':
    main()
