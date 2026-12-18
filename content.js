// ページ内テキストを日本語に翻訳するコンテンツスクリプト
// ブラウザ内蔵の Translator API / LanguageDetector API を使用（端末内で処理・APIキー不要）
(() => {
  if (window.__jaTranslator) return; // 二重注入防止

  const TARGET = 'ja';
  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'textarea', 'input', 'select', 'option',
    'code', 'pre', 'kbd', 'samp', 'svg', 'math', 'canvas', 'template', 'iframe',
    '[translate="no"]', '.notranslate', '[contenteditable=""]', '[contenteditable="true"]',
    '#__ja-translator-host',
  ].join(',');
  const KANA_RE = /[぀-ヿ]/;   // ひらがな・カタカナを含む → すでに日本語とみなす
  const LETTER_RE = /\p{L}/u;
  const CONCURRENCY = 4;

  const originals = new Map();            // Text ノード → 元の文字列
  const translatedValues = new WeakMap(); // Text ノード → 翻訳後の文字列（自分の書き換えの判別用）
  const translators = new Map();          // 言語コード → Translator | null(非対応)
  const cache = new Map();                // "lang\0text" → 翻訳結果
  let detector = null;
  let latinDefault = 'en'; // 判定できない短いラテン文字テキストに使う言語
  let active = false;
  let runId = 0;
  let observer = null;
  let pendingNodes = new Set();
  let pendingTimer = null;

  const langName = (code) => {
    try { return new Intl.DisplayNames(['ja'], { type: 'language' }).of(code) || code; }
    catch { return code; }
  };

  // ---------- 画面右下のステータス表示 (Shadow DOM でページのCSSから隔離) ----------
  let host, els;
  function ensureUI() {
    if (host?.isConnected) return;
    host = document.createElement('div');
    host.id = '__ja-translator-host';
    host.setAttribute('translate', 'no');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .box{display:flex;align-items:center;gap:8px;max-width:360px;padding:10px 12px;border-radius:10px;
             background:#1f2328;color:#fff;font:13px/1.4 system-ui,"Yu Gothic UI",sans-serif;
             box-shadow:0 4px 16px rgba(0,0,0,.3)}
        button{font:inherit;border:0;border-radius:6px;cursor:pointer;padding:5px 10px}
        .act{background:#1f6feb;color:#fff}
        .revert{background:#3d444d;color:#fff}
        .close{background:transparent;color:#9198a1;padding:2px 6px}
        [hidden]{display:none}
      </style>
      <div class="box">
        <span class="msg"></span>
        <button class="act" hidden></button>
        <button class="revert" hidden>元に戻す</button>
        <button class="close" title="閉じる">×</button>
      </div>`;
    els = {
      msg: shadow.querySelector('.msg'),
      act: shadow.querySelector('.act'),
      revert: shadow.querySelector('.revert'),
      close: shadow.querySelector('.close'),
    };
    els.close.onclick = () => host.remove();
    els.revert.onclick = () => revert();
    document.documentElement.appendChild(host);
  }
  let hideTimer = null;
  function status(text, { showRevert = false, autoHide = 0 } = {}) {
    ensureUI();
    clearTimeout(hideTimer);
    els.msg.textContent = text;
    els.act.hidden = true;
    els.revert.hidden = !showRevert;
    if (autoHide) hideTimer = setTimeout(() => host?.remove(), autoHide);
  }
  // モデルのダウンロードにはユーザー操作(クリック)が必要なので、ページ内にボタンを出して待つ
  function waitForClick(text, label) {
    ensureUI();
    clearTimeout(hideTimer);
    els.msg.textContent = text;
    els.revert.hidden = true;
    els.act.textContent = label;
    els.act.hidden = false;
    return new Promise((resolve) => {
      els.act.onclick = () => { els.act.hidden = true; resolve(); };
    });
  }
  const hasActivation = () => navigator.userActivation?.isActive ?? false;
  // ブラウザ側が応答しない場合に処理が止まらないようにする
  const withTimeout = (p, ms, fallback) =>
    Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms))]);

  // ---------- テキストノード収集 ----------
  function isTarget(node) {
    const text = node.nodeValue;
    if (!text || text.trim().length < 2 || !LETTER_RE.test(text) || KANA_RE.test(text)) return false;
    if (originals.has(node)) return false;
    const parent = node.parentElement;
    return parent && !parent.closest(SKIP_SELECTOR);
  }
  function collect(root) {
    const out = [];
    if (root.nodeType === Node.TEXT_NODE) {
      if (isTarget(root)) out.push(root);
      return out;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (isTarget(n) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    while (walker.nextNode()) out.push(walker.currentNode);
    return out;
  }
  // 画面内に見えている要素から先に翻訳する
  function sortByVisibility(nodes) {
    const h = innerHeight;
    const rank = (n) => {
      const r = n.parentElement.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return 2; // 非表示
      return r.bottom > 0 && r.top < h ? 0 : 1;
    };
    return nodes.map((n, i) => ({ n, i, k: rank(n) }))
      .sort((a, b) => a.k - b.k || a.i - b.i)
      .map((x) => x.n);
  }

  // ---------- 言語判定 ----------
  async function setupDetector() {
    if (detector || !('LanguageDetector' in self)) return;
    try {
      const a = await withTimeout(LanguageDetector.availability(), 15000, 'unavailable');
      if (a === 'unavailable') return;
      if (a !== 'available' && !hasActivation()) {
        await waitForClick('言語判定モデルのダウンロードが必要です。', 'ダウンロードして開始');
      }
      detector = await LanguageDetector.create({
        monitor(m) {
          m.addEventListener('downloadprogress', (e) =>
            status(`言語判定モデルをダウンロード中… ${Math.round(e.loaded * 100)}%`));
        },
      });
    } catch (e) {
      console.warn('[ja-translator] LanguageDetector 使用不可:', e);
    }
  }
  // 注意: <html lang> はサイトの「UIの言語」であることが多く、本文の言語とは限らない
  // (例: Steam の日本語UIで英語のパッチノート)。そのため文字種を優先して判定する。
  const htmlLang = () => (document.documentElement.lang || '').trim().toLowerCase();
  const baseOf = (code) => (code || '').toLowerCase().split('-')[0];
  const SCRIPT_LANGS = {
    cyrillic: ['ru', 'uk', 'bg', 'sr', 'be', 'kk', 'mk', 'mn'],
    arabic: ['ar', 'fa', 'ur'],
  };
  const NON_LATIN = new Set(['ja', 'zh', 'ko', 'th', 'hi', 'he', 'el', 'ka', 'hy',
    ...SCRIPT_LANGS.cyrillic, ...SCRIPT_LANGS.arabic]);

  // テキストで一番多く使われている文字種 (漢字・かなは1文字 ≒ 英語の1単語なので重み付け)
  function scriptOf(text) {
    const c = { kana: 0, han: 0, hangul: 0, latin: 0, cyrillic: 0, arabic: 0, thai: 0, deva: 0, other: 0 };
    for (const ch of text) {
      if (/[぀-ヿ]/.test(ch)) c.kana++;
      else if (/\p{Script=Han}/u.test(ch)) c.han++;
      else if (/\p{Script=Hangul}/u.test(ch)) c.hangul++;
      else if (/\p{Script=Latin}/u.test(ch)) c.latin++;
      else if (/\p{Script=Cyrillic}/u.test(ch)) c.cyrillic++;
      else if (/\p{Script=Arabic}/u.test(ch)) c.arabic++;
      else if (/\p{Script=Thai}/u.test(ch)) c.thai++;
      else if (/\p{Script=Devanagari}/u.test(ch)) c.deva++;
      else if (/\p{L}/u.test(ch)) c.other++;
    }
    const scores = {
      cjk: (c.kana + c.han) * 3, hangul: c.hangul * 2, latin: c.latin, cyrillic: c.cyrillic,
      arabic: c.arabic, thai: c.thai, deva: c.deva, other: c.other,
    };
    let best = null, max = 0;
    for (const [k, v] of Object.entries(scores)) if (v > max) { best = k; max = v; }
    if (best === 'cjk') return c.kana > 0 ? 'ja' : 'han';
    return best;
  }
  async function detectRaw(text) {
    if (!detector || text.length < 12) return null; // 短すぎる文は判定が当てにならない
    try {
      const [top] = await detector.detect(text);
      if (!top || top.detectedLanguage === 'und' || top.confidence < 0.5) return null;
      return top.detectedLanguage;
    } catch { return null; }
  }
  function compatible(lang, script) {
    const b = baseOf(lang);
    if (script === 'latin') return !NON_LATIN.has(b);
    if (script === 'cyrillic') return SCRIPT_LANGS.cyrillic.includes(b);
    if (script === 'arabic') return SCRIPT_LANGS.arabic.includes(b);
    return true;
  }
  async function detectLang(text) {
    if (!text) return null;
    const s = scriptOf(text);
    switch (s) {
      case null: return null;
      case 'ja': return 'ja';
      case 'han': {
        // かなの無い漢字だけの文: 日本語サイトなら日本語の見出し等とみなす
        if (baseOf(htmlLang()) === 'ja') return 'ja';
        const d = await detectRaw(text);
        return d && baseOf(d) === 'zh' ? d : 'zh';
      }
      case 'hangul': return 'ko';
      case 'thai': return 'th';
      case 'deva': return 'hi';
    }
    const d = await detectRaw(text);
    if (d && compatible(d, s)) return d;
    if (s === 'latin') return latinDefault;
    if (s === 'cyrillic') return 'ru';
    if (s === 'arabic') return 'ar';
    return null;
  }
  // 本文中の長めのラテン文字テキストから、ページの主なラテン文字言語を推定
  async function detectLatinDefault(nodes) {
    const sample = nodes.map((n) => n.nodeValue.trim())
      .filter((t) => t.length >= 25 && scriptOf(t) === 'latin')
      .join(' ').slice(0, 3000);
    const d = sample && await detectRaw(sample);
    if (d && compatible(d, 'latin')) return d;
    const h = htmlLang();
    return h && compatible(h, 'latin') ? h : 'en';
  }

  // ---------- 翻訳器の準備 ----------
  async function resolvePair(lang) {
    const candidates = [lang];
    if (lang.includes('-')) candidates.push(lang.split('-')[0]);
    for (const code of candidates) {
      try {
        const a = await withTimeout(
          Translator.availability({ sourceLanguage: code, targetLanguage: TARGET }), 15000, 'unavailable');
        if (a !== 'unavailable') return { code, availability: a };
      } catch { /* 不正なコードなど */ }
    }
    return null;
  }
  // allowDownload=false のときはダウンロード済みのモデルだけ使う（動的コンテンツ用）
  async function prepareTranslators(langs, allowDownload) {
    const needDownload = [];
    for (const lang of langs) {
      if (translators.has(lang)) continue;
      const pair = await resolvePair(lang);
      if (!pair) { translators.set(lang, null); continue; }
      if (pair.availability === 'available') {
        translators.set(lang, await Translator.create({ sourceLanguage: pair.code, targetLanguage: TARGET }));
      } else if (allowDownload) {
        needDownload.push({ lang, code: pair.code });
      }
    }
    if (needDownload.length === 0) return;
    if (!hasActivation()) {
      const names = needDownload.map((x) => langName(x.code)).join('、');
      await waitForClick(`${names}→日本語 の翻訳モデルのダウンロードが必要です（初回のみ）。`, 'ダウンロードして翻訳');
    }
    // クリック直後(ユーザー操作の有効期間内)にまとめて create を開始する
    const jobs = needDownload.map(({ lang, code }) =>
      Translator.create({
        sourceLanguage: code,
        targetLanguage: TARGET,
        monitor(m) {
          m.addEventListener('downloadprogress', (e) =>
            status(`${langName(code)}の翻訳モデルをダウンロード中… ${Math.round(e.loaded * 100)}%`));
        },
      }).then((t) => translators.set(lang, t))
        .catch((e) => { console.warn('[ja-translator]', code, e); translators.set(lang, null); }));
    await Promise.all(jobs);
  }

  // ---------- 翻訳実行 ----------
  // 太字やリンクで細切れになった文 ("Changed" "Hard to Kill" ...) も正しく判定できるよう、
  // テキストノード単体ではなく、それを含む段落・リスト項目などのブロック全体で言語を判定する
  const BLOCK_SELECTOR = 'p,li,dt,dd,h1,h2,h3,h4,h5,h6,td,th,caption,figcaption,blockquote,summary,'
    + 'div,section,article,header,footer,nav,main,aside,body';
  async function assignLanguages(nodes) {
    const blockLang = new Map();
    const items = [];
    for (const node of nodes) {
      const block = node.parentElement.closest(BLOCK_SELECTOR) || node.parentElement;
      let lang = blockLang.get(block);
      if (lang === undefined) {
        lang = await detectLang(block.textContent.replace(/\s+/g, ' ').trim().slice(0, 600));
        blockLang.set(block, lang);
      }
      if (lang && baseOf(lang) !== TARGET) items.push({ node, lang });
    }
    return items;
  }
  async function translateNode({ node, lang }, myRun) {
    const t = translators.get(lang);
    if (!t || !node.isConnected || originals.has(node)) return;
    const current = node.nodeValue;
    const [, lead, core, trail] = current.match(/^(\s*)([\s\S]*?)(\s*)$/);
    const key = lang + '\0' + core;
    let result = cache.get(key);
    if (result === undefined) {
      try { result = await t.translate(core); }
      catch (e) { console.warn('[ja-translator] 翻訳失敗:', e); return; }
      cache.set(key, result);
    }
    if (myRun !== runId || node.nodeValue !== current) return; // 中断 or 途中で書き換えられた
    const next = lead + result + trail;
    originals.set(node, current);
    translatedValues.set(node, next);
    node.nodeValue = next;
  }
  async function runQueue(items, myRun, onProgress) {
    let i = 0, done = 0;
    const worker = async () => {
      while (i < items.length && myRun === runId) {
        await translateNode(items[i++], myRun);
        done++;
        if (onProgress && (done % 10 === 0 || done === items.length)) onProgress(done, items.length);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }

  async function translate() {
    if (!('Translator' in self)) {
      status('このブラウザは内蔵翻訳(Translator API)に対応していません。Chromium 138 以降ベースのPC版ブラウザが必要です。', { autoHide: 8000 });
      return;
    }
    if (active) { status('翻訳済みです。', { showRevert: true, autoHide: 3000 }); return; }
    active = true;
    const myRun = ++runId;
    try {
      status('準備中…');
      await setupDetector();
      const nodes = collect(document.body);
      if (nodes.length === 0) { status('翻訳対象のテキストがありません。', { autoHide: 3000 }); active = false; return; }
      latinDefault = await detectLatinDefault(nodes);
      status('言語を判定中…');
      const items = await assignLanguages(sortByVisibility(nodes));
      if (myRun !== runId) return;
      if (items.length === 0) { status('このページはすでに日本語のようです。', { autoHide: 3000 }); active = false; return; }

      const langs = [...new Set(items.map((x) => x.lang))];
      await prepareTranslators(langs, true);
      if (myRun !== runId) return;
      const usable = items.filter((x) => translators.get(x.lang));
      const unsupported = langs.filter((l) => !translators.get(l));
      if (usable.length === 0) {
        status(`未対応の言語です: ${unsupported.map(langName).join('、')}`, { autoHide: 6000 });
        active = false;
        return;
      }

      startObserver();
      await runQueue(usable, myRun, (d, n) => status(`翻訳中… ${d} / ${n}`, { showRevert: true }));
      if (myRun !== runId) return;
      const note = unsupported.length ? `（未対応: ${unsupported.map(langName).join('、')}）` : '';
      status(`翻訳しました${note}`, { showRevert: true, autoHide: 5000 });
    } catch (e) {
      console.error('[ja-translator]', e);
      status(`エラー: ${e.message || e}`, { autoHide: 6000 });
      if (myRun === runId) active = false;
    }
  }

  function revert() {
    runId++; // 進行中の翻訳を中断
    active = false;
    observer?.disconnect();
    observer = null;
    pendingNodes.clear();
    for (const [node, orig] of originals) {
      if (node.isConnected && node.nodeValue === translatedValues.get(node)) node.nodeValue = orig;
    }
    originals.clear();
    status('元に戻しました。', { autoHide: 2000 });
  }

  // ---------- 後から追加・変更されたテキストも翻訳 (SNS・SPA など) ----------
  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'characterData') {
          const n = m.target;
          if (n.nodeValue === translatedValues.get(n)) continue; // 自分の書き換え
          originals.delete(n);
          pendingNodes.add(n);
        } else {
          m.addedNodes.forEach((n) => pendingNodes.add(n));
        }
      }
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(flushPending, 600);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  async function flushPending() {
    if (!active) return;
    const myRun = runId;
    const roots = [...pendingNodes];
    pendingNodes.clear();
    const nodes = roots.filter((r) => r.isConnected).flatMap(collect);
    if (nodes.length === 0) return;
    const items = await assignLanguages(nodes);
    await prepareTranslators([...new Set(items.map((x) => x.lang))], false);
    if (myRun !== runId) return;
    await runQueue(items.filter((x) => translators.get(x.lang)), myRun);
  }

  window.__jaTranslator = {
    translate,
    revert,
    toggle: () => (active ? revert() : translate()),
  };
})();
