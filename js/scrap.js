// 電腦財產報廢點收 — 拍照 → AI 辨識 → 比對財產清冊 → 寫入 GAS 報廢試算表
(function () {
  const C = window.SMES_CONFIG;
  const $ = (id) => document.getElementById(id);
  const ROC_NOW = new Date().getFullYear() - 1911;
  const SCHOOL_YEAR = new Date().getMonth() >= 7 ? ROC_NOW : ROC_NOW - 1;
  const LS_BATCH = 'smes_scrap_batch';
  const LS_LOC = 'smes_scrap_location';
  const LS_AUTO = 'smes_scrap_auto_add';
  const LS_PG_OPEN = 'smes_scrap_progress_open';
  const SHOW_FIRST = 5;
  const ADD_TIMEOUT_MS = 25000;

  const state = {
    inventory: [],
    byId: new Map(),
    items: [],          // 目前批次的報廢清單（來自試算表）
    batches: {},
    sheetUrl: '',
    part: '主機',
    shot: null,         // 目前這張照片
    lastCandidates: [],
    showAll: false,
    pending: [],        // 網路不穩時先存在手機、等待補送的項目（IndexedDB）
    recent: [],         // 最近拍的照片（IndexedDB，只在這支手機）
    official: null,     // 學校財產資料裡有、系統清冊沒有的電腦（Map：財產序號 → 資料）
    lastTag: null,      // 這張照片讀到的標籤編號在清冊找不到時的資訊
    tagRec: null,
    flushing: false,
  };

  // ================= 小工具 =================
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => String(s ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const money = (n) => (n === '' || n == null || isNaN(Number(n))) ? '' : 'NT$' + Number(n).toLocaleString('zh-TW');

  let toastTimer = null;
  function toast(msg, action) {
    const t = $('toast');
    t.innerHTML = esc(msg) + (action ? ` <button type="button" class="toast-action">${esc(action.label)}</button>` : '');
    t.classList.add('show');
    if (action) t.querySelector('.toast-action').onclick = () => { t.classList.remove('show'); action.fn(); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), action ? 6000 : 2600);
  }

  // ================= GAS 後端 =================
  function netError(msg) { const e = new Error(msg); e.network = true; return e; }

  async function gas(action, payload = {}, timeoutMs = 0) {
    if (!C.SCRAP_GAS_URL) throw new Error('尚未設定報廢試算表網址');
    if (navigator.onLine === false) throw netError('目前沒有網路');
    const token = await SMES_AUTH.getFreshAccessToken();
    let res, text;
    const ctrl = timeoutMs ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      // 不設 Content-Type → text/plain，避免 CORS 預檢
      res = await fetch(C.SCRAP_GAS_URL, { method: 'POST', body: JSON.stringify({ action, token, ...payload }), signal: ctrl?.signal });
      text = await res.text();
    } catch (e) {
      throw netError(e.name === 'AbortError' ? '網路太慢，等不到試算表回應' : '連不到報廢試算表（網路不穩或中斷）');
    } finally {
      if (timer) clearTimeout(timer);
    }
    let data;
    try { data = JSON.parse(text); } catch (e) {
      throw new Error('報廢試算表後端尚未啟用，請擁有者在 Apps Script 編輯器執行一次 setup 並按允許');
    }
    if (!data.ok) throw new Error(data.error || '報廢試算表回應錯誤');
    return data;
  }

  // ================= 網路不穩時的手機暫存（IndexedDB）=================
  // 就算關掉網頁或手機沒電，存進來的項目也還在，下次打開會自動補送
  const QDB = { name: 'smes-scrap-queue', store: 'q' };
  function qOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(QDB.name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(QDB.store, { keyPath: 'qid' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function qTx(mode, fn) { return idbTx(qOpen, QDB.store, mode, fn); }
  async function idbTx(open, store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const out = fn(tx.objectStore(store));
      tx.oncomplete = () => { db.close(); resolve(out && 'result' in out ? out.result : undefined); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }
  const qAll = () => qTx('readonly', (s) => s.getAll());
  const qPut = (rec) => qTx('readwrite', (s) => s.put(rec));
  const qDel = (qid) => qTx('readwrite', (s) => s.delete(qid));

  // ================= 最近拍的照片（只存在這支手機）=================
  // 網頁上的「拍照」按鈕拍的照片，iPhone 不會存進相簿；所以這裡自己留一份縮圖和 AI 讀到的結果。
  // 點回來就能再用：不用再請 AI 讀一次（不花 AI 用量），加入時照片一樣會送到試算表。
  const SDB = { name: 'smes-scrap-shots', store: 's' };
  const SHOT_KEEP = 200;      // 一整間教室主機＋螢幕都拍也放得下
  const SHOT_DAYS = 7;
  const SHOT_SHOW = 40;       // 畫面一次最多排 40 張（手機才不會卡），其餘用「只看還沒加入」找
  function sOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(SDB.name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(SDB.store, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  const sTx = (mode, fn) => idbTx(sOpen, SDB.store, mode, fn);

  const shotAdded = (r) => !!(r.added && r.added.length);

  // 保留規則：超過 7 天的刪掉；超過上限時「先刪已加入的（最舊的先）」，還沒加入、AI 沒讀到的盡量留住
  function pruneShots(rows, keepN = SHOT_KEEP) {
    const cutoff = Date.now() - SHOT_DAYS * 86400000;
    const fresh = rows.filter((r) => r.id >= cutoff).sort((a, b) => b.id - a.id);
    let extra = fresh.length - keepN;
    const dropIds = new Set(rows.filter((r) => r.id < cutoff).map((r) => r.id));
    if (extra > 0) {
      const added = fresh.filter(shotAdded).sort((a, b) => a.id - b.id);
      const rest = fresh.filter((r) => !shotAdded(r)).sort((a, b) => a.id - b.id);
      for (const r of [...added, ...rest]) { if (extra <= 0) break; dropIds.add(r.id); extra--; }
    }
    return { keep: fresh.filter((r) => !dropIds.has(r.id)), dropIds: [...dropIds] };
  }

  async function applyPrune(rows, keepN) {
    const { keep, dropIds } = pruneShots(rows, keepN);
    if (dropIds.length) await sTx('readwrite', (s) => { dropIds.forEach((id) => s.delete(id)); });
    dropIds.forEach(forgetShotUrl);
    state.recent = keep;
    return dropIds.length;
  }

  async function loadRecent() {
    try {
      const rows = (await sTx('readonly', (s) => s.getAll())) || [];
      await applyPrune(rows);
    } catch (e) {
      console.warn('[scrap] 讀取最近照片失敗', e);
      state.recent = [];
    }
    renderRecent();
    renderPhotoBar();
    // 請瀏覽器盡量不要在空間吃緊時自動清掉這些照片（不支援就算了）
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* 忽略 */ }
  }

  // 照片縮好就先存（AI 讀失敗也留得住），讀到結果、加入清單後再更新
  async function saveShot(shot) {
    if (!shot || shot.source !== 'photo' || !shot.thumbP) return;
    try {
      const thumb = await shot.thumbP;
      if (!thumb) return;
      const rec = { id: shot.id, at: new Date(shot.id).toISOString(), part: shot.part || state.part, thumb, ai: shot.ai || null, added: shot.added || [] };
      try {
        await sTx('readwrite', (s) => s.put(rec));
      } catch (e) {
        // 手機空間不夠：先刪一批已加入的舊照片再試一次
        if (!/quota/i.test(e && (e.name + e.message))) throw e;
        const n = await applyPrune(state.recent || [], Math.max(0, (state.recent || []).length - 20));
        if (!n) throw e;
        await sTx('readwrite', (s) => s.put(rec));
      }
      const others = (state.recent || []).filter((r) => r.id !== rec.id);
      await applyPrune([rec, ...others]);
      renderRecent();
    } catch (e) {
      console.warn('[scrap] 照片存在手機失敗', e);
      if (!state.shotSaveWarned) { state.shotSaveWarned = true; toast('⚠️ 照片沒能存在手機（空間可能不夠），這張請記得加入'); }
    }
  }

  // 縮圖用 blob 網址顯示，不把整串照片資料塞進畫面（200 張也不卡）
  const shotUrls = new Map();
  function shotUrl(r) {
    if (!shotUrls.has(r.id)) shotUrls.set(r.id, URL.createObjectURL(b64ToFile(r.thumb, `shot-${r.id}.jpg`)));
    return shotUrls.get(r.id);
  }
  function forgetShotUrl(id) {
    const u = shotUrls.get(id);
    if (u) { URL.revokeObjectURL(u); shotUrls.delete(id); }
  }

  function recentTag(r) {
    const inList = listPNSet();
    const added = (r.added || []).filter((pn) => inList.has(pn));
    if (added.length) return `<span class="rs-tag ok">✅ 已加入${added.length > 1 ? ` ${added.length} 台` : ` ${esc(added[0])}`}</span>`;
    if (!r.ai) return '<span class="rs-tag warn">⚠️ AI 沒讀到</span>';
    return '<span class="rs-tag no">還沒加入</span>';
  }

  function renderRecent() {
    const box = $('recentShots');
    if (!box) return;
    const rows = state.recent || [];
    box.hidden = !rows.length;
    if (!rows.length) { box.innerHTML = ''; return; }
    const cur = state.shot && state.shot.id;
    const notAdded = rows.filter((r) => !shotAdded(r));
    const onlyTodo = state.recentTodo && notAdded.length > 0;
    const list = (onlyTodo ? notAdded : rows).slice(0, SHOT_SHOW);
    const more = (onlyTodo ? notAdded : rows).length - list.length;
    box.innerHTML = `<div class="rs-head"><b>🕘 最近拍的照片（${rows.length} 張）</b><small>只存在這支手機，保留 ${SHOT_DAYS} 天、最多 ${SHOT_KEEP} 張，空間不夠先刪已加入的；點一下就能再用，不用再請 AI 讀</small>
      <button type="button" class="rs-clear" data-shot-clear="1">清除</button></div>
      ${notAdded.length ? `<button type="button" class="rs-filter${onlyTodo ? ' on' : ''}" data-shot-todo="1">${onlyTodo ? '顯示全部照片' : `只看還沒加入的（${notAdded.length} 張）`}</button>` : ''}
      <div class="rs-strip">${list.map((r) => {
        const t = new Date(r.id);
        const day = t.toDateString() === new Date().toDateString() ? '今天' : `${t.getMonth() + 1}/${t.getDate()}`;
        const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
        const what = r.ai ? [r.ai.brand, r.ai.model || r.ai.property_number, r.ai.roc_year && `民國${r.ai.roc_year}`].filter(Boolean).join(' ') : '';
        return `<button type="button" class="rs-item${r.id === cur ? ' active' : ''}" data-shot="${r.id}" aria-label="${esc(day + ' ' + hm + ' ' + (r.part || ''))}">
          <img src="${shotUrl(r)}" alt="" loading="lazy">
          <span class="rs-time">${day} ${hm}・${esc(r.part || '')}</span>
          ${what ? `<span class="rs-what">${esc(what)}</span>` : ''}
          ${recentTag(r)}
        </button>`;
      }).join('')}${more > 0 ? `<span class="rs-more">還有 ${more} 張較舊的</span>` : ''}</div>`;
  }

  function b64ToFile(b64, name) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: 'image/jpeg' });
  }

  // 點回之前拍的照片：用存下來的 AI 結果直接比對，不再呼叫 AI
  async function openSavedShot(id) {
    const r = (state.recent || []).find((x) => x.id === id);
    if (!r) return;
    if (r.part && r.part !== state.part) {
      state.part = r.part;
      document.querySelectorAll('.part-btn').forEach((x) => x.classList.toggle('active', x.dataset.part === r.part));
    }
    const shot = {
      id: r.id, source: 'photo', part: r.part, file: b64ToFile(r.thumb, `shot-${r.id}.jpg`), ai: r.ai ? { ...r.ai } : null,
      thumbP: Promise.resolve(r.thumb), photoFor: new Set(r.added || []), added: [...(r.added || [])], reused: true,
    };
    showShot(shot);
    renderRecent();
    if (!shot.ai) { await recognizeShot(shot); return; }
    await processShot(shot, { reuse: true });
    toast('♻️ 用這張照片之前讀到的結果，沒有再請 AI 讀');
  }

  async function reloadPending() {
    try {
      const rows = (await qAll()) || [];
      state.pending = rows.sort((a, b) => a.qid - b.qid);
    } catch (e) {
      console.warn('[scrap] 讀取暫存失敗', e);
      state.pending = [];
    }
  }

  function pendingAsItem(q) {
    const it = q.payload.item || {};
    return {
      ...it, id: 'q:' + q.qid, batch: q.payload.batch, parts: q.payload.part, method: q.payload.method,
      score: q.payload.score, addedAt: q.createdAt, pending: true, note: '',
    };
  }

  async function flushQueue(manual) {
    if (state.flushing || !state.pending.length) return;
    if (navigator.onLine === false) { if (manual) toast('目前沒有網路，連上後會自動補送'); return; }
    state.flushing = true;
    let sent = 0, stopMsg = '';
    try {
      for (const q of [...state.pending]) {
        try {
          const data = await gas('add', q.payload, ADD_TIMEOUT_MS);
          await qDel(q.qid);
          state.pending = state.pending.filter((p) => p.qid !== q.qid);
          if (q.payload.batch === currentBatch()) {
            const idx = state.items.findIndex((i) => i.id === data.item.id);
            if (idx >= 0) state.items[idx] = data.item; else state.items.push(data.item);
          }
          sent++;
        } catch (e) {
          stopMsg = e.message;
          if (e.network) break;           // 還是沒網路 → 下次再試
          q.error = e.message;            // 其他錯誤（例如登入過期）→ 留在手機、標示原因，繼續送下一筆
          await qPut(q).catch(() => {});
        }
      }
    } finally {
      state.flushing = false;
      renderList(); rerenderCandidates(); setStatus();
      if (sent) syncInventoryStatus();
    }
    if (sent) toast(`📤 已補送 ${sent} 筆到試算表${state.pending.length ? `，還有 ${state.pending.length} 筆等待中` : ''}`);
    else if (manual && stopMsg) toast('補送失敗：' + stopMsg);
  }

  // ================= 比對引擎 =================
  const BRANDS = {
    ASUS: ['ASUS', '華碩'], ACER: ['ACER', '宏碁', '宏基'], LENOVO: ['LENOVO', 'LENVO', '聯想', 'THINKCENTRE'],
    HP: ['HEWLETT', '惠普'], DELL: ['DELL', '戴爾'], VIEWSONIC: ['VIEWSONIC', '優派'], PHILIPS: ['PHILIPS', '飛利浦'],
    BENQ: ['BENQ', '明基'], AOC: ['AOC'], SAMSUNG: ['SAMSUNG', '三星'], MSI: ['MSI', '微星'], GIGABYTE: ['GIGABYTE', '技嘉'],
  };
  function brandsIn(text) {
    const up = String(text || '').toUpperCase();
    const out = new Set();
    for (const [k, names] of Object.entries(BRANDS)) if (names.some((n) => up.includes(n))) out.add(k);
    if (/(^|[^A-Z])HP([^A-Z]|$)/.test(up)) out.add('HP');
    return out;
  }

  function modelTokens(s) {
    const parts = String(s || '').toUpperCase().split(/[^0-9A-Z]+/).filter(Boolean);
    const out = new Set();
    const add = (t) => {
      if (t.length < 3 || !/\d/.test(t)) return;
      const digitsOnly = /^\d+$/.test(t);
      if (digitsOnly && (t.length < 4 || (+t >= 1990 && +t <= 2035))) return;
      out.add(t);
    };
    parts.forEach((p, i) => { add(p); if (parts[i + 1]) add(p + parts[i + 1]); });
    return [...out];
  }

  function prepareRecord(r) {
    const text = `${r.model || ''} ${r.specification || ''}`;
    r._text = norm(text);
    r._tokens = modelTokens(text);
    r._brands = brandsIn(`${r.brand || ''} ${text}`);
    r._pn = norm(r.property_number);
    r._sn = norm(r.serial_number);
    r._group = norm(r.model) + '|' + (r.acquired_year || '');
    r._loc = r.location_text || r.classroom_code || '';
    r._search = `${r.property_number} ${r.model} ${r.specification} ${r.location_text} ${r.classroom_code}`.toUpperCase();
  }

  // 從 AI 讀到的財產編號抽出 6 碼「財產序號」。
  // 新標籤：314010103-000713；桃園縣時期的舊標籤：3140101-03-3000505（舊序號 3000505 就是現在的 000505）。
  // 回傳 { serial, cat, other, raw }；other=true 是別類財產（例：3140307 顯示設備），不在電腦清冊裡。
  function labelSerial(aiPN) {
    const raw = String(aiPN || '').trim();
    const groups = raw.match(/\d+/g) || [];
    if (!groups.length) return null;
    const compact = groups.join('');
    const last = groups[groups.length - 1];
    let cat = '', serial = '';
    if (groups.length >= 2 && last.length >= 4 && last.length <= 7) {
      cat = groups.slice(0, -1).join('');
      serial = last.length === 7 ? (last[0] === '3' ? last.slice(1) : '') : last.padStart(6, '0');
    } else if (/^314\d{12,}$/.test(compact)) {
      cat = compact.slice(0, 9); serial = compact.slice(9, 15);
    } else if (groups.length === 1 && !/^[\d\s\-_.]+$/.test(raw)) {
      return null;                                      // 夾著英文字母的（型號、序號）不是財產編號
    } else if (groups.length === 1 && last.length >= 4 && last.length <= 6) {
      serial = last.padStart(6, '0');
    } else if (groups.length === 1 && last.length === 7 && last[0] === '3') {
      serial = last.slice(1);
    }
    if (cat && !cat.startsWith('314')) return null;     // 不像財產標籤
    const other = !!cat && !cat.startsWith('3140101');
    if (!serial && !other) return null;
    return { serial, cat, other, raw };
  }

  function pnMatch(aiPN, rec) {
    const raw = String(aiPN || '');
    if (!raw || !rec._pn) return null;
    if (norm(raw) === rec._pn) return 'exact';
    const tag = labelSerial(raw);
    if (tag && tag.other) return null;                  // 相機、顯示器等別類財產的序號會跟電腦重複，不能拿來比
    const groups = raw.match(/\d+/g) || [];
    if (!/^\d+$/.test(rec._pn)) return null;
    const target = rec._pn.padStart(6, '0');
    if (tag && tag.serial === target) return 'exact';
    // 標籤常寫成「3140101-03-000812」，最後一段才是財產序號
    const last = groups[groups.length - 1] || '';
    if (last.length >= 3 && last.length <= 6 && last.padStart(6, '0') === target) return 'exact';
    if (groups.some((g) => g.length >= 5 && g.length <= 6 && g.padStart(6, '0') === target)) return 'exact';
    // 條碼常把整串編號連在一起（例：314010103000734），最後 6 碼才是財產序號
    const compact = raw.replace(/[\s\-_.\/]/g, '');
    if (/^\d{12,18}$/.test(compact) && compact.endsWith(target)) return 'exact';
    if (last.length >= 4 && last.length <= 6 && window._generatePNVariants) {
      if (window._generatePNVariants(last.padStart(6, '0')).includes(target)) return 'fuzzy';
    }
    // AI 把數字看成字母（0→O、1→I、8→B、5→S、2→Z），換回數字後再比一次
    const tail = (raw.toUpperCase().match(/[0-9A-Z]+/g) || []).pop() || '';
    const fixed = tail.replace(/O/g, '0').replace(/[IL]/g, '1').replace(/B/g, '8').replace(/S/g, '5').replace(/Z/g, '2');
    if (fixed !== tail && /^\d{3,6}$/.test(fixed) && fixed.padStart(6, '0') === target) return 'fuzzy';
    return null;
  }

  // 編號完全相符時再多看一眼：標籤上一起讀到的廠牌／型號／年份，跟清冊這一筆兜不兜得起來。
  // AI 看不清楚時可能猜一個號碼，而清冊的號碼很密集，猜錯也常常剛好是另一台真的電腦；
  // 兜不起來就不自動加入，交給老師核對。（同一批採購的隔壁號碼型號年份都一樣，這裡擋不住。）
  function shareChunk(a, b, n) {
    // 一樣的那一段要含兩個以上數字才算（不然「ACER」四個字母、或「VERITON M275」的「ONM2」會把不同型號當成一樣）
    for (let i = 0; i + n <= a.length; i++) {
      const chunk = a.slice(i, i + n);
      if (/\d.*\d/.test(chunk) && b.includes(chunk)) return true;
    }
    return false;
  }
  function pnConflicts(rec, ai) {
    const out = [];
    if (!ai) return out;
    // 拍的是螢幕時，廠牌型號是螢幕的，清冊那一筆記的是主機，不拿來比（只比年份）
    const monitorShot = state.part === '螢幕' || ai.photo_type === '螢幕';
    const aiBrands = monitorShot ? new Set() : brandsIn(ai.brand);
    if (aiBrands.size && rec._brands.size && ![...aiBrands].some((b) => rec._brands.has(b))) {
      out.push(`廠牌（照片讀到 ${ai.brand}，清冊是 ${rec.brand || [...rec._brands].join('／')}）`);
    }
    const aiModel = monitorShot ? '' : String(ai.model || '');
    const aiTokens = modelTokens(aiModel).filter((t) => t.length >= 4);
    if (aiTokens.length && rec._tokens.length) {
      // 容許 AI 把型號看錯一兩個字：只要有連續 4 個字一樣就算同一型號
      const hit = aiTokens.some((t) => shareChunk(t, rec._text, 4));
      if (!hit) out.push(`型號（照片讀到 ${aiModel}，清冊是 ${rec.model || rec.item_name || ''}）`);
    }
    const y = Number(ai.roc_year);
    if (y && rec.acquired_year && Math.abs(y - rec.acquired_year) >= 2) {
      out.push(`年份（照片讀到民國 ${y}，清冊是民國 ${rec.acquired_year}）`);
    }
    return out;
  }

  function scoreRecord(rec, ai, loc) {
    const reasons = [];
    const pn = pnMatch(ai.property_number, rec);
    const aiSN = norm(ai.serial_number);
    if (pn === 'exact') return { score: 100, method: '財產編號', reasons: ['財產編號完全相同'], conflicts: pnConflicts(rec, ai) };
    if (aiSN.length >= 5 && rec._sn && aiSN === rec._sn) return { score: 100, method: '序號', reasons: ['序號完全相同'] };

    let modelPts = 0, extra = 0;
    const aiModelText = `${ai.model || ''} ${ai.notes || ''}`;
    const aiTokens = modelTokens(aiModelText);
    const aiNorm = norm(aiModelText);
    let best = 0;
    aiTokens.forEach((t) => { if (rec._text.includes(t)) best = Math.max(best, t.length); });
    rec._tokens.forEach((t) => { if (aiNorm.includes(t)) best = Math.max(best, t.length); });
    if (best >= 5) modelPts = 55; else if (best === 4) modelPts = 48; else if (best === 3) modelPts = 35;
    if (modelPts) reasons.push('型號相符');

    const aiBrands = brandsIn(ai.brand);
    if (aiBrands.size && rec._brands.size) {
      if ([...aiBrands].some((b) => rec._brands.has(b))) { extra += 15; reasons.push('廠牌相符'); }
      else extra -= 20;
    }
    const y = Number(ai.roc_year);
    if (y && rec.acquired_year) {
      const d = Math.abs(y - rec.acquired_year);
      if (d === 0) { extra += 12; reasons.push('年份相同'); }
      else if (d === 1) { extra += 5; reasons.push('年份差一年'); }
    }
    if (loc && rec._loc === loc) { extra += 10; reasons.push('地點相符'); }

    if (pn === 'fuzzy') {
      return { score: Math.min(95, 82 + Math.max(0, Math.round((modelPts + extra) / 10))), method: '財產編號相近', reasons: ['財產編號只差一個易看錯的字', ...reasons] };
    }
    if (modelPts) return { score: Math.max(0, Math.min(89, modelPts + extra)), method: '型號比對', reasons };
    return { score: Math.max(0, Math.min(40, extra)), method: '廠牌年份', reasons };
  }

  function findCandidates(ai) {
    const loc = $('locationSelect').value;
    const inList = listPNSet();
    const list = state.inventory.map((rec) => ({ rec, ...scoreRecord(rec, ai, loc) }))
      .filter((c) => c.score >= 30)
      .sort((a, b) => b.score - a.score
        || (inList.has(a.rec.property_number) - inList.has(b.rec.property_number))
        || String(a.rec.property_number).localeCompare(String(b.rec.property_number)));
    const tag = tagStatus(ai, list);
    state.lastTag = tag;
    // 標籤上明明寫著編號、清冊卻沒有這台：型號相近的「別台」不是眼前這台，不列出來，免得加錯台
    // （學校財產資料有一模一樣的編號時，「只差一個字」的清冊候選也不列）
    if (tag && tag.kind !== 'inv') return list.filter((c) => c.method === '序號' || (c.method === '財產編號相近' && tag.kind !== 'official')).slice(0, 60);
    return list.slice(0, 60);
  }

  const isMonitorShot = (ai) => state.part === '螢幕' || (ai && ai.photo_type === '螢幕');

  // ===== 報廢物件：一張照片＝一個實體物件 =====
  // 很多財產是「主機含螢幕」一起登記成一個編號（規格寫著含螢幕、＋螢幕、顯示器），
  // 但報廢時主機和螢幕是分開的兩樣東西：拍到螢幕就只報廢螢幕，拍到主機就只報廢主機。
  function isBundle(x) {
    const t = `${x.item_name || x.itemName || ''} ${x.model || ''} ${x.specification || x.spec || ''}`;
    return /螢幕|顯示器/.test(t) && !/筆記型|筆電|平板|NOTEBOOK/i.test(t);
  }
  const PART_ORDER = ['主機', '筆電', '螢幕', '財產標籤'];
  const partsOf = (v) => [...new Set(String(v || '').split('、').map((x) => x.trim()).filter(Boolean))]
    .sort((a, b) => (PART_ORDER.indexOf(a) + 1 || 99) - (PART_ORDER.indexOf(b) + 1 || 99));
  // 只報廢螢幕（主機沒有報廢）→ 財產清冊的狀態不改成「待報廢」
  const monitorOnly = (i) => { const ps = partsOf(i.parts); return ps.length > 0 && ps.every((x) => x === '螢幕'); };
  const bodyPartFor = (rec) => (/筆記型|筆電/.test(`${rec.item_name || rec.itemName || ''} ${rec.model || ''}`) ? '筆電' : '主機');
  // 照片看起來是哪個物件：只用來決定哪個按鈕放前面，最後由老師按按鈕決定
  function guessObject(shot) {
    const ai = (shot && shot.ai) || {};
    if (['主機', '螢幕', '筆電'].includes(ai.photo_type)) return ai.photo_type;
    if (['主機', '螢幕', '筆電'].includes(ai.label_on)) return ai.label_on;
    return '';
  }
  // 這次要寫進清單的「報廢物件」
  function partFor(rec, chosen) {
    if (chosen) return chosen;
    const p = shotPart();
    if (!isBundle(rec)) return p === '螢幕' ? p : bodyPartFor(rec);
    return ['主機', '螢幕'].includes(p) ? p : (guessObject(state.shot) === '螢幕' ? '螢幕' : '主機');
  }
  // 一起登記的財產：讓老師按「報廢主機」或「報廢螢幕」
  function objectButtonsHTML(rec, attr) {
    const have = partsOf(listItemByPN(rec.property_number)?.parts);
    const g = guessObject(state.shot);
    const opts = ['主機', '螢幕'].filter((x) => !have.includes(x));
    if (!opts.length) return '<small class="cand-parts">主機、螢幕都已在清單</small>';
    return opts.map((x) => `<button type="button" class="btn ${!g || g === x ? 'btn-primary' : 'btn-ghost'} obj-btn" ${attr} data-part="${x}">${have.length ? '補記' : '＋ 報廢'}${x === '主機' ? '🖥️ 主機' : '🖵 螢幕'}</button>`).join('')
      + (have.length ? `<small class="cand-parts">已在清單：${esc(have.join('、'))}</small>` : '');
  }
  function objectText(i) {
    const ps = partsOf(i.parts);
    if (!ps.length) return '';
    if (isBundle(i) && monitorOnly(i)) return `${ps.join('＋')}（主機未報廢）`;
    if (isBundle(i) && !ps.includes('螢幕')) return `${ps.join('＋')}（螢幕未報廢）`;
    return ps.join('＋');
  }

  // 照片讀到財產標籤編號時，查它在哪裡：inv＝清冊有、official＝清冊沒有但學校財產資料有、
  // unknown＝兩邊都查不到（可能已除帳或 AI 讀錯）、other＝別類財產的標籤
  function tagStatus(ai, cands) {
    if (!ai || (state.shot && state.shot.source === 'qr' && state.shot.weak)) return null;
    const tag = labelSerial(ai.property_number);
    if (!tag) return null;
    if (tag.other) return { ...tag, kind: 'other' };
    if ((cands || []).some((c) => c.method === '財產編號')) return { ...tag, kind: 'inv' };
    const off = state.official && state.official.get(tag.serial);
    return { ...tag, kind: off ? 'official' : 'unknown', off: off || null };
  }

  // 清冊外的財產做成跟清冊一樣的格式，才能用同一套「加入報廢清單」
  function tagRec(tag, ai) {
    const o = tag.off;
    const pn = tag.kind === 'other' ? tag.raw : tag.serial;
    const y = o ? parseInt(o.date, 10) : (Number(ai.roc_year) || null);
    const aiModel = [ai.brand, ai.model].filter(Boolean).join(' ');
    return {
      id: 'tag:' + pn, property_number: pn,
      item_name: o ? o.name : (tag.kind === 'other' ? '' : (ai.photo_type === '筆電' ? '筆記型電腦' : '個人電腦')),
      brand: o ? '' : (ai.brand || ''), model: o ? o.spec : aiModel, specification: o ? o.spec : '',
      acquired_year: y || null, unit_price: o ? o.price : '',
      raw_data: o ? { 購置日期民國: o.date, 原始單價: o.price, 保管單位: o.unit } : {},
      _loc: o ? o.loc : '', status: '', _outside: tag.kind,
    };
  }

  function tagMethod(tag) {
    if (tag.kind === 'official') return '財產編號（系統清冊沒有，依學校財產資料）';
    if (tag.kind === 'other') return '標籤編號（非電腦類財產，請總務處核對）';
    return '標籤編號（查無財產資料，請總務處核對）';
  }
  function tagNote(tag) {
    if (tag.kind === 'official') return '系統清冊沒有這台，資料取自學校財產資料（0524 財產資料）';
    if (tag.kind === 'other') return `標籤是別類財產（分類 ${tag.cat.slice(0, 7)}），不在電腦清冊`;
    return '系統清冊與學校財產資料都查不到這個編號（可能已除帳），請總務處核對';
  }

  // 同型號的財產編號（清冊＋學校財產資料），讓老師對照標籤是不是其中一個
  function sameModelNumbers(ai) {
    const tokens = String(ai.model || '').toUpperCase().split(/[^0-9A-Z]+/).filter((t) => t.length >= 4 && /\d/.test(t));
    if (!tokens.length) return [];
    const hit = (text) => tokens.some((t) => text.includes(t));
    const out = state.inventory.filter((r) => hit(r._text)).map((r) => r.property_number);
    if (state.official) state.official.forEach((o) => { if (hit(norm(o.spec))) out.push(o.pn); });
    return [...new Set(out)].sort();
  }

  function tagNoticeHTML(tag, ai) {
    const rec = tagRec(tag, ai);
    state.tagRec = rec;
    const pn = rec.property_number;
    const inList = listPNSet().has(pn);
    const o = tag.off;
    let title, body;
    if (tag.kind === 'official') {
      title = `📄 照片上的編號是 ${esc(pn)}：系統清冊沒有，但學校財產資料有這台`;
      body = `<div class="tn-info"><b>${esc(o.spec || o.name)}</b><br>取得 ${esc(o.date)}・${esc(o.loc || '-')}${o.unit ? `・${esc(o.unit)}` : ''}${o.price ? `・${money(o.price)}` : ''}</div>
        <div class="tn-sub">會用學校財產資料加入，試算表會註記「系統清冊沒有」，清冊狀態不會變動。</div>`;
    } else if (tag.kind === 'other') {
      title = `🏷️ 這是別類財產的標籤（${esc(tag.raw)}）`;
      body = `<div class="tn-sub">分類 ${esc(tag.cat.slice(0, 7))} 不是個人電腦，電腦清冊不會有它。要一起報廢的話，可以照標籤編號加入，試算表會註記請總務處核對。</div>`;
    } else {
      const near = sameModelNumbers(ai).filter((x) => x !== pn);
      title = `❓ 照片上的編號是 ${esc(pn)}：清冊和學校財產資料都查不到`;
      body = `<div class="tn-sub">可能這台已經除帳，或 AI 看錯了一個數字。請對照標籤上的號碼${near.length ? `；同型號的財產編號有：<b>${near.slice(0, 12).map(esc).join('、')}</b>${near.length > 12 ? ' 等' : ''}` : ''}。<br>確定號碼沒錯，可以照標籤加入，試算表會註記請總務處核對。</div>`;
    }
    const btn = isBundle(rec)
      ? objectButtonsHTML(rec, 'data-tagadd="1"') + '<div class="tn-sub" style="flex-basis:100%">📺 這個編號是「主機含螢幕」一起登記的，這次報廢的是哪一樣？</div>'
      : inList
      ? '<button type="button" class="btn btn-ghost" data-tagadd="1">已在清單・補記這張照片</button>'
      : `<button type="button" class="btn ${tag.kind === 'official' ? 'btn-primary' : 'btn-warn'}" data-tagadd="1">＋ 加入 ${esc(pn)}${tag.kind === 'official' ? '' : '（請總務處核對）'}</button>`;
    return `<div class="tag-notice ${tag.kind}">
      <div class="tn-title">${title}</div>${body}
      <div class="tn-keep">不會用同一批的其他台代替，才不會加錯台。</div>
      <div class="gn-btns">${btn}</div>
    </div>`;
  }

  // 整批採購的同款電腦長得一模一樣、通常也沒有各自的財產標籤，報廢時挑哪一台都可以。
  // 只要照片讀到廠牌或型號（再加上年份更準），就把清冊裡兜得起來的「那一批」列出來，
  // 讓老師按一下就加入其中一台還沒加入的，不用卡在「找不到相近的設備」。
  function batchGroups(ai, cands) {
    if (!ai || !state.inventory) return [];
    const top = cands && cands[0];
    if (top && (top.score >= 100 || top.method === '財產編號相近')) return [];
    // 標籤上讀得到編號，就照那個編號處理，不拿同一批的別台代替（之前 000713 被換成 000706 加入）
    if (labelSerial(ai.property_number) && !(state.shot && state.shot.source === 'qr' && state.shot.weak)) return [];
    const monitor = isMonitorShot(ai);
    const aiBrands = brandsIn(ai.brand);
    const aiTokens = modelTokens(String(ai.model || '')).filter((t) => t.length >= 4);
    if (!aiBrands.size && !aiTokens.length) return [];
    // 螢幕要看型號：清冊的規格欄寫著「含 xx 螢幕」才算同一組；只靠廠牌年份會配到筆電或不含螢幕的主機
    if (monitor && !aiTokens.length) return [];
    let pool = state.inventory;
    if (aiBrands.size) pool = pool.filter((r) => [...aiBrands].some((b) => r._brands.has(b)));
    if (aiTokens.length) {
      const byModel = pool.filter((r) => aiTokens.some((t) => shareChunk(t, r._text, 4)));
      if (byModel.length) pool = byModel;       // 型號對得到就只留那一批
      else return [];   // 讀到型號卻對不到（例：Aspire M1641），不要只靠廠牌年份硬猜別款
    }
    const y = Number(ai.roc_year);
    if (y) {
      const exact = pool.filter((r) => r.acquired_year === y);
      pool = exact.length ? exact : pool.filter((r) => r.acquired_year && Math.abs(r.acquired_year - y) <= 1);
    }
    if (!pool.length) return [];
    const loc = $('locationSelect').value;
    const inList = listPNSet();
    const map = new Map();
    pool.forEach((r) => { if (!map.has(r._group)) map.set(r._group, []); map.get(r._group).push(r); });
    return [...map.entries()].map(([key, recs]) => {
      const remain = recs.filter((r) => !inList.has(r.property_number) && r.status !== SCRAP_STATUS)
        .sort((a, b) => ((b._loc === loc) - (a._loc === loc)) || String(a.property_number).localeCompare(String(b.property_number)));
      const here = loc ? recs.filter((r) => r._loc === loc).length : 0;
      return { key, recs, remain, here, sample: recs[0], locs: [...new Set(recs.map((r) => r._loc).filter(Boolean))] };
    }).sort((a, b) => (b.here > 0) - (a.here > 0) || b.recs.length - a.recs.length).slice(0, 4);
  }

  function batchMethod(g) {
    const r = g.sample;
    return `同批推定（${r.model || r.item_name || ''}${r.acquired_year ? ` 民國${r.acquired_year}` : ''}，同批 ${g.recs.length} 台）`;
  }

  function groupNoticeHTML(groups, ai) {
    if (!groups.length) return '';
    const loc = $('locationSelect').value;
    const read = [ai.brand, ai.model, ai.roc_year && `民國 ${ai.roc_year} 年`].filter(Boolean).join('、');
    const monitor = isMonitorShot(ai);
    const rows = groups.map((g) => {
      const r = g.sample;
      const done = g.recs.length - g.remain.length;
      // 螢幕跟主機是同一個財產：清單裡這批已有主機還沒拍到螢幕，就補記到那一台，不要多佔一台
      const sameSet = (it) => g.recs.some((x) => x.property_number === it.propertyNumber) || norm(`${it.model} ${it.spec}`).includes(norm(r.model));
      const host = monitor ? [...allItems()].reverse().find((it) => it.propertyNumber && !/螢幕/.test(it.parts || '') && sameSet(it)) : null;
      const attach = host
        ? `<button type="button" class="btn btn-warn" data-attach="${esc(host.propertyNumber)}">📎 補記到已加入的 ${esc(host.propertyNumber)}（還沒有螢幕照片）</button>` : '';
      return `<div class="gn-row">
        <div class="gn-row-title">${esc(r.model || r.item_name || '')}${r.acquired_year ? `・民國 ${r.acquired_year} 年` : ''}</div>
        <div class="gn-row-meta">清冊共 <b>${g.recs.length}</b> 台${g.locs.length ? `・📍 ${esc(g.locs.slice(0, 3).join('、'))}${g.locs.length > 3 ? ' 等' : ''}` : ''}${done ? `・已加入或已列報廢 ${done} 台` : ''}</div>
        ${host ? '<div class="gn-row-meta">📺 螢幕跟主機算同一個財產，建議補記到清單裡還沒有螢幕照片的主機。</div>'
          : monitor ? '<div class="gn-row-meta">📺 螢幕跟主機算同一個財產。建議先拍這組<b>主機的財產標籤</b>，再到上方「最近拍的照片」點這張螢幕，就能補記到那台主機（不用再請 AI 讀）。</div>' : ''}
        ${g.remain.length || host
          ? `<div class="gn-btns">${attach}
              ${g.remain.length ? `<button type="button" class="btn ${host || monitor ? 'btn-ghost gn-multi' : 'btn-warn'}" data-next="${esc(g.remain[0].id)}" data-gkey="${esc(g.key)}">＋ ${host ? '另外' : ''}加入一台（${esc(g.remain[0].property_number)}）</button>` : ''}
              ${g.remain.length > 1 && !monitor ? `<button type="button" class="btn btn-ghost gn-multi" data-multi="${esc(g.key)}">一次加入多台…</button>` : ''}
            </div>`
          : '<div class="gn-done">✓ 這批已經全部加入清單</div>'}
      </div>`;
    }).join('');
    return `<div class="group-notice">
      <div class="gn-title">🧮 照片讀到「${esc(read)}」，清冊裡${groups.length === 1 ? '是這一批' : `有 ${groups.length} 批符合`}</div>
      <div class="gn-body">整批買進來的同款電腦長得一模一樣，報廢時<b>挑哪一台都可以</b>。按「加入一台」系統會自動挑一台還沒加入的${loc ? '（先挑上方選的地點）' : ''}，試算表會註記「同批推定」。${groups.length > 1 ? '<br>請選跟眼前這台一樣的那一批。' : ''}</div>
      ${rows}
    </div>`;
  }

  // 一次從同一批加入好幾台（例如整間電腦教室一起汰換）
  async function addManyFromGroup(key) {
    const g = (state.lastGroups || []).find((x) => x.key === key);
    if (!g || !g.remain.length) return;
    if (!currentBatch()) { toast('請先在上方輸入「報廢批次」名稱'); $('batchInput').focus(); return; }
    const max = g.remain.length;
    const ans = prompt(`要從「${g.sample.model || g.sample.item_name || ''}」這批加入幾台？\n（還有 ${max} 台沒加入，會依財產編號順序挑）`, String(Math.min(max, 5)));
    if (ans == null) return;
    const n = Math.floor(Number(String(ans).trim()));
    if (!(n >= 1)) { toast('請輸入 1 以上的數字'); return; }
    const picks = g.remain.slice(0, Math.min(n, max));
    const method = batchMethod(g);
    let ok = 0, queued = 0;
    try {
      for (const [k, rec] of picks.entries()) {
        state.bulkShot = state.shot;
        state.bulkStatus = `<span class="spin"></span> 加入中 ${k + 1}/${picks.length}：${esc(rec.property_number)}`;
        $('shotStatus').innerHTML = state.bulkStatus;
        const r = await addToList(rec, method, '', null, { stay: true, quiet: true });
        if (!r.ok) break;
        ok++; if (r.queued) queued++;
      }
    } finally {
      // 結果留在狀態列，直到下一次拍照或按「加入一台」
      state.bulkStatus = `✅ 這批已加入 ${ok} 台${queued ? `（${queued} 台先存在手機，連上後自動補送）` : ''}`;
      state.bulkShot = state.shot;
      rerenderCandidates();
    }
    if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
    toast(`✅ 已從同一批加入 ${ok} 台（清單共 ${allItems().length} 台）`);
  }

  // ================= 報廢清單 =================
  function currentBatch() { return $('batchInput').value.trim(); }
  // 目前批次的清單 = 試算表裡的 + 還在手機等待補送的
  function allItems() {
    const batch = currentBatch();
    const pend = state.pending.filter((q) => q.payload.batch === batch).map(pendingAsItem);
    const merged = state.items.map((i) => ({ ...i }));
    pend.forEach((p) => {
      const ex = merged.find((i) => i.propertyNumber === p.propertyNumber);
      const union = (a, b) => [...new Set(`${a || ''}、${b || ''}`.split('、').filter(Boolean))].join('、');
      if (!ex) merged.push(p);
      else if (ex.pending) ex.parts = union(ex.parts, p.parts);
      else ex._pendingParts = union(ex._pendingParts, p.parts);
    });
    return merged;
  }
  function listPNSet() { return new Set(allItems().map((i) => i.propertyNumber)); }
  function listItemByPN(pn) { return allItems().find((i) => i.propertyNumber === pn); }

  async function loadList() {
    const batch = currentBatch();
    $('listBatch').textContent = batch || '（請先輸入報廢批次）';
    try {
      const data = await gas('list', { batch });
      state.items = data.items || [];
      state.batches = data.batches || {};
      state.sheetUrl = data.sheetUrl || '';
      renderBatchOptions();
      setSheetLinks();
      setStatus('ok');
      setTimeout(() => flushQueue(), 300);
      syncInventoryStatus();
    } catch (e) {
      state.items = [];
      setStatus('gasError', e.message);
    }
    renderList();
    rerenderCandidates();
  }

  function renderBatchOptions() {
    $('batchList').innerHTML = Object.entries(state.batches)
      .map(([b, n]) => `<option value="${esc(b)}">${esc(b)}（${n} 台）</option>`).join('');
  }

  function setSheetLinks() {
    ['btnSheet', 'footerSheetLink'].forEach((id) => {
      const a = $(id);
      if (state.sheetUrl) { a.href = state.sheetUrl; a.removeAttribute('aria-disabled'); }
      else { a.href = '#'; a.setAttribute('aria-disabled', 'true'); }
    });
  }

  function syncSummary(items) {
    if (!state.inventory.length) return '';
    const sent = items.filter((i) => !i.pending && !monitorOnly(i) && recByPN(i.propertyNumber));
    if (!sent.length) return '';
    const marked = sent.filter((i) => recByPN(i.propertyNumber).status === SCRAP_STATUS).length;
    return `<br>📌 財產清冊已標「待報廢」<b>${marked}／${sent.length}</b>`;
  }

  // ===== 手機照片補到清單 =====
  // 依辨識紀錄補列的物件，備註會有「【待補照片 11/30 13:24:40】」（辨識紀錄的時間）。
  // 照片還在當天拍照那支手機裡（最近拍的照片），用拍照時間＋AI 讀到的序號／編號對回那一列，一鍵補上。
  const PHOTO_TAG = /【待補照片 (\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})】/;
  function photoTagTime(note) {
    const m = String(note || '').match(PHOTO_TAG);
    if (!m) return 0;
    return new Date(new Date().getFullYear(), +m[1] - 1, +m[2], +m[3], +m[4], +m[5]).getTime();
  }
  function photoMatches() {
    const items = state.items.filter((i) => photoTagTime(i.note));
    const pairs = [];
    items.forEach((it) => {
      const t = photoTagTime(it.note);
      const sum = norm(it.aiSummary);
      (state.recent || []).forEach((r) => {
        if (!r.thumb) return;
        const d = t - r.id;            // 辨識紀錄是拍完、AI 讀完才寫的，所以在拍照時間之後
        if (d < -5000 || d > 180000) return;
        const ai = r.ai || {};
        let sc = 1 - Math.abs(d) / 180000;   // 時間越近越好（0～1）
        if (ai.serial_number && norm(ai.serial_number).length >= 5 && sum.includes(norm(ai.serial_number))) sc += 3;
        if (ai.property_number && sum.includes(norm(ai.property_number))) sc += 3;
        if (ai.model && norm(ai.model).length >= 3 && sum.includes(norm(ai.model))) sc += 1;
        pairs.push({ it, shot: r, sc });
      });
    });
    pairs.sort((a, b) => b.sc - a.sc);
    const usedIt = new Set(), usedShot = new Set(), out = [];
    pairs.forEach((p) => {
      if (usedIt.has(p.it.id) || usedShot.has(p.shot.id)) return;
      usedIt.add(p.it.id); usedShot.add(p.shot.id); out.push(p);
    });
    return out;
  }
  function renderPhotoBar() {
    const bar = $('photoBar');
    if (!bar) return;
    const tagged = state.items.filter((i) => photoTagTime(i.note)).length;
    if (!tagged) { bar.hidden = true; bar.innerHTML = ''; return; }
    const m = photoMatches();
    bar.hidden = false;
    bar.innerHTML = m.length
      ? `<span>📤 這支手機裡有 <b>${m.length}</b> 張照片可以補到清單${tagged > m.length ? `（另有 ${tagged - m.length} 筆在這支手機找不到照片）` : ''}</span>
         <button type="button" class="btn btn-primary" id="btnPhotoUp">${state.photoUploading ? '補照片中…' : '一鍵補上照片'}</button>`
      : `<span>📷 清單有 <b>${tagged}</b> 筆還缺照片，這支手機裡找不到。照片存在當天拍照的手機，請用那支手機打開這一頁（拍照後 7 天內）。</span>`;
    const b = $('btnPhotoUp');
    if (b) { b.disabled = !!state.photoUploading; b.onclick = () => uploadPhotoMatches(b); }
  }
  async function uploadPhotoMatches(btn) {
    const list = photoMatches();
    if (!list.length || state.photoUploading) return;
    state.photoUploading = true;
    let ok = 0;
    try {
      for (const [k, { it, shot }] of list.entries()) {
        if (btn) btn.textContent = `補照片中 ${k + 1}/${list.length}…`;
        try {
          await gas('add', {
            batch: it.batch || currentBatch(), item: { ...it }, part: partsOf(it.parts)[0] || '', method: it.method,
            score: it.score, aiSummary: it.aiSummary, photo: shot.thumb,
          }, ADD_TIMEOUT_MS);
          const note = String(it.note).replace(PHOTO_TAG, '').replace(/；\s*$/, '');
          await gas('update', { id: it.id, note });
          it.note = note;
          shot.added = [...new Set([...(shot.added || []), it.propertyNumber])];
          sTx('readwrite', (st) => st.put(shot)).catch(() => {});
          ok++;
        } catch (e) {
          toast(`補照片停在 ${it.propertyNumber}：${e.message}（再按一次會接著補）`);
          break;
        }
      }
    } finally {
      state.photoUploading = false;
    }
    if (ok) toast(`📤 已補上 ${ok} 張照片`);
    loadList();
  }

  function renderList() {
    renderRecent();
    renderPhotoBar();
    const items = allItems().sort((a, b) => (b.pending === true) - (a.pending === true) || String(b.addedAt).localeCompare(String(a.addedAt)));
    const nPend = state.pending.length;
    $('pendingBar').innerHTML = nPend
      ? `<span>⏳ 有 <b>${nPend}</b> 筆先存在這支手機，連上網路會自動補送</span>
         <button type="button" class="btn btn-ghost" id="btnFlush">${state.flushing ? '補送中…' : '立即重送'}</button>`
      : '';
    $('pendingBar').hidden = !nPend;
    if (nPend) $('btnFlush').onclick = () => flushQueue(true);
    $('listCount').textContent = items.length;
    $('topCount').textContent = items.length;
    const total = items.reduce((s, i) => s + (Number(i.price) || 0), 0);
    const host = items.filter((i) => /主機|筆電|財產標籤/.test(i.parts)).length;
    const mon = items.filter((i) => /螢幕/.test(i.parts)).length;
    $('listSum').innerHTML = items.length
      ? `原始單價合計 <b>${money(total)}</b> · 已點到主機 ${host} · 螢幕 ${mon}${syncSummary(items)}`
      : '';
    renderProgress(items);
    if (!items.length) {
      $('listItems').innerHTML = '<div class="list-empty">尚未加入任何設備<br><small>拍照後按「加入報廢清單」就會出現在這裡</small></div>';
      return;
    }
    const LF = [
      ['all', '全部', () => true],
      ['host', '🖥️ 主機', (i) => partsOf(i.parts).some((x) => x !== '螢幕')],
      ['mon', '🖵 螢幕', (i) => partsOf(i.parts).includes('螢幕')],
      ['check', '⚠️ 待確認', (i) => /核對|推定|未確認/.test(`${i.note || ''} ${i.method || ''}`)],
      ['nophoto', '📷 缺照片', (i) => !i.pending && !String(i.photos || '').trim()],
    ];
    const cur = LF.find((f) => f[0] === state.listFilter) || LF[0];
    $('listFilter').hidden = items.length < 6;
    $('listFilter').innerHTML = LF.map(([k, label, fn]) => {
      const n = items.filter(fn).length;
      return (k === 'all' || n) ? `<button type="button" class="lf-chip ${k === cur[0] ? 'on' : ''}" data-lf="${k}">${label} <b>${n}</b></button>` : '';
    }).join('');
    const shown = items.filter(cur[2]);
    if (!shown.length) { $('listItems').innerHTML = '<div class="list-empty">這個分類目前沒有項目</div>'; return; }
    $('listItems').innerHTML = shown.map((i) => `
      <div class="li-row ${i.pending ? 'pending' : ''}">
        <div class="li-main">
          <div class="li-pn">${esc(i.propertyNumber)}${i.pending ? '<span class="li-wait">⏳ 待補送</span>' : ''}${i._pendingParts ? `<span class="li-wait">⏳ 補記${esc(i._pendingParts)}</span>` : ''}<span class="li-age">${i.acquiredDate ? esc(i.acquiredDate) : ''}${i.age ? ` · ${esc(i.age)} 年` : ''}</span></div>
          <div class="li-model">${esc(i.model || i.itemName)}</div>
          <div class="li-meta">📍${esc(i.location || '-')}${i.parts ? ` · 報廢 ${partsOf(i.parts).map((p) => `<span class="li-part">${esc(p)}</span>`).join('')}` : ''}
            ${isBundle(i) && monitorOnly(i) ? '<span class="li-obj">主機沒有報廢</span>' : isBundle(i) && i.parts && !partsOf(i.parts).includes('螢幕') ? '<span class="li-obj">螢幕沒有報廢</span>' : ''}
            ${/推定|手動/.test(i.method) ? `<span class="li-method warn">${esc(i.method)}</span>` : ''}
            ${isBundle(i) && !i.pending ? `<select class="li-parts" data-parts="${esc(i.id)}" aria-label="修改 ${esc(i.propertyNumber)} 報廢的物件">
              ${['主機', '螢幕', '主機、螢幕'].map((v) => `<option value="${v}" ${partsOf(i.parts).join('、') === v ? 'selected' : ''}>改成：只報廢${v === '主機、螢幕' ? '主機＋螢幕' : v}</option>`).join('')}
              ${['主機', '螢幕', '主機、螢幕'].includes(partsOf(i.parts).join('、')) ? '' : `<option value="" selected>${esc(i.parts || '未填')}（請選）</option>`}
            </select>` : ''}</div>
        </div>
        <button type="button" class="li-del" data-del="${esc(i.id)}" aria-label="移除 ${esc(i.propertyNumber)}">✕</button>
      </div>`).join('');
  }

  // ================= 同步財產清冊狀態（待報廢）=================
  // 加入報廢清單 → 把盤點系統財產清冊的狀態改成「待報廢」，並寫一筆異動紀錄
  // 移出報廢清單 → 改回原本的狀態（從異動紀錄查回，查不到就還原成「使用中」）
  const SCRAP_STATUS = '待報廢';
  const syncing = new Set();
  let syncWarned = false;

  function recByPN(pn) { return state.inventory.find((r) => r.property_number === pn); }

  function auditRow(rec, oldV, newV, notes) {
    const user = SMES_AUTH.getUser?.();
    return {
      inventory_id: rec.id, property_number: rec.property_number,
      changed_by: user?.id || null, changed_by_email: user?.email || null,
      field_changed: 'status', old_value: oldV, new_value: newV, source: 'scrap_list', notes,
    };
  }

  async function setInvStatus(rec, newStatus, notes) {
    const old = rec.status || null;
    if (old === newStatus) return;
    await SMES_DB.updateInventoryItem(rec.id, { status: newStatus });
    rec.status = newStatus;
    SMES_DB.insertAuditLogs([auditRow(rec, old, newStatus, notes)]).catch((e) => console.warn('[scrap] 異動紀錄寫入失敗', e));
  }

  // 清單裡已送達試算表的項目，清冊狀態還不是「待報廢」的就補標（也負責補救先前失敗的）
  async function syncInventoryStatus() {
    if (!state.inventory.length || navigator.onLine === false) return;
    // 只報廢螢幕的（主機沒有報廢）不改清冊狀態；之前因為這樣被標成待報廢的，還原回去
    state.items.filter((i) => monitorOnly(i) && !state.items.some((o) => o.propertyNumber === i.propertyNumber && !monitorOnly(o)))
      .forEach((i) => {
        const rec = recByPN(i.propertyNumber);
        if (rec && rec.status === SCRAP_STATUS && !syncing.has(rec.id)) revertInventoryStatus(i.propertyNumber, i.batch || currentBatch(), { monitorOnly: true });
      });
    const todo = state.items.filter((i) => !monitorOnly(i)).map((i) => ({ i, rec: recByPN(i.propertyNumber) }))
      .filter((x) => x.rec && x.rec.status !== SCRAP_STATUS && !syncing.has(x.rec.id));
    if (!todo.length) return;
    todo.forEach((x) => syncing.add(x.rec.id));
    let failed = 0;
    await Promise.all(todo.map(async ({ i, rec }) => {
      try { await setInvStatus(rec, SCRAP_STATUS, `加入報廢批次「${i.batch || currentBatch()}」`); }
      catch (e) { failed++; console.warn('[scrap] 標記待報廢失敗', rec.property_number, e); }
      finally { syncing.delete(rec.id); }
    }));
    if (failed && !syncWarned) { syncWarned = true; toast(`⚠️ 有 ${failed} 筆沒能在財產清冊標成待報廢，下次重新整理會再試`); }
    renderList(); rerenderCandidates();
  }

  // 移出清單後還原狀態；若同一台還在別的報廢批次裡就不還原
  async function revertInventoryStatus(pn, batch, opts = {}) {
    const rec = recByPN(pn);
    // 剛加入就按復原：等「標記待報廢」先跑完，才不會還原之後又被標回去
    for (let n = 0; rec && syncing.has(rec.id) && n < 80; n++) await new Promise((r) => setTimeout(r, 100));
    if (!rec || rec.status !== SCRAP_STATUS) return;
    if (opts.monitorOnly) syncing.add(rec.id);
    try {
      const all = await gas('list', {});
      // 同一台還在某個批次報廢主機（或整台）就不還原；只報廢螢幕的不算
      if ((all.items || []).some((i) => i.propertyNumber === pn && !(opts.monitorOnly && monitorOnly(i)))) return;
      let prev = '使用中';
      try {
        const logs = await SMES_DB.listAuditByInventory(rec.id, 50);
        const hit = (logs || []).find((l) => l.field_changed === 'status' && l.new_value === SCRAP_STATUS);
        // 只還原「報廢點收」標的待報廢；後台手動標的不動
        if (opts.monitorOnly && hit && hit.source && hit.source !== 'scrap_list') return;
        if (hit && hit.old_value && hit.old_value !== SCRAP_STATUS) prev = hit.old_value;
      } catch (e) { if (opts.monitorOnly) return; /* 查不到就用預設 */ }
      await setInvStatus(rec, prev, opts.monitorOnly ? `報廢批次「${batch}」只報廢螢幕，主機沒有報廢` : `移出報廢批次「${batch}」`);
      renderList(); rerenderCandidates();
    } catch (e) {
      console.warn('[scrap] 還原狀態失敗', pn, e);
      if (!opts.monitorOnly) toast(`⚠️ ${pn} 已移出清單，但財產清冊的狀態沒能還原，請到管理後台確認`);
    } finally {
      if (opts.monitorOnly) syncing.delete(rec.id);
    }
  }

  // 📊 各教室／型號點收進度：清單裡每個「地點＋型號」在清冊中共有幾台、點到幾台、還差哪幾台
  function progressGroups(items) {
    if (!state.inventory.length) return [];
    const picked = new Set(items.map((i) => i.propertyNumber));
    const keys = new Map();
    items.forEach((i) => {
      const rec = state.inventory.find((r) => r.property_number === i.propertyNumber);
      if (!rec) return;
      const k = rec._loc + '｜' + (rec.model || '');
      if (!keys.has(k)) keys.set(k, { loc: rec._loc || '未填地點', model: rec.model || rec.item_name || '', recs: [] });
    });
    keys.forEach((g, k) => {
      g.recs = state.inventory.filter((r) => (r._loc + '｜' + (r.model || '')) === k)
        .sort((a, b) => String(a.property_number).localeCompare(String(b.property_number)));
      g.done = g.recs.filter((r) => picked.has(r.property_number)).length;
      g.missing = g.recs.filter((r) => !picked.has(r.property_number));
    });
    return [...keys.values()].sort((a, b) => a.loc.localeCompare(b.loc, 'zh-Hant') || a.model.localeCompare(b.model));
  }

  function renderProgress(items) {
    const groups = progressGroups(items);
    const box = $('progressBox');
    if (!groups.length) { box.innerHTML = ''; box.hidden = true; return; }
    box.hidden = false;
    const nFull = groups.filter((g) => g.done === g.recs.length).length;
    // 組數一多會把清單擠到很下面：預設收起來（記住老師的選擇）
    let open = null;
    try { open = localStorage.getItem(LS_PG_OPEN); } catch (e) { /* 忽略 */ }
    const isOpen = open == null ? groups.length <= 4 : open === '1';
    box.innerHTML = `<details class="pg-wrap" ${isOpen ? 'open' : ''}><summary class="pg-title">📊 各教室點收進度 <small>（${groups.length} 組，${nFull} 組已全部點到；點一下${isOpen ? '收起' : '展開'}）</small></summary>` + groups.map((g) => {
      const pct = Math.round((g.done / g.recs.length) * 100);
      const full = g.done === g.recs.length;
      return `<details class="pg-row ${full ? 'full' : ''}">
        <summary>
          <span class="pg-name"><b>${esc(g.loc)}</b> ${esc(g.model)}</span>
          <span class="pg-num">${g.done}／${g.recs.length}${full ? ' ✓' : ''}</span>
          <span class="pg-bar"><i style="width:${pct}%"></i></span>
        </summary>
        <div class="pg-missing">${full ? '這組已全部點到 👍'
          : `還沒點到 ${g.missing.length} 台：${g.missing.map((r) => `<code>${esc(r.property_number)}</code>`).join(' ')}`}</div>
      </details>`;
    }).join('') + '</details>';
    const wrap = box.querySelector('.pg-wrap');
    wrap.addEventListener('toggle', () => {
      try { localStorage.setItem(LS_PG_OPEN, wrap.open ? '1' : '0'); } catch (e) { /* 忽略 */ }
      const sm = wrap.querySelector('.pg-title small');
      if (sm) sm.textContent = `（${groups.length} 組，${nFull} 組已全部點到；點一下${wrap.open ? '收起' : '展開'}）`;
    });
  }

  async function removeItem(id, skipConfirm) {
    if (String(id).startsWith('q:')) {
      const qid = Number(String(id).slice(2));
      const q = state.pending.find((p) => p.qid === qid);
      if (!q) return;
      if (!skipConfirm && !confirm(`${q.payload.item.propertyNumber} 還沒送到試算表，要直接取消嗎？`)) return;
      await qDel(qid).catch(() => {});
      state.pending = state.pending.filter((p) => p.qid !== qid);
      renderList(); rerenderCandidates(); setStatus();
      toast(`已取消 ${q.payload.item.propertyNumber}`);
      return;
    }
    const it = state.items.find((i) => i.id === id);
    if (!it) return;
    if (!skipConfirm && !confirm(`要把 ${it.propertyNumber}（${it.model}）移出報廢清單嗎？\n試算表會保留紀錄並標成「已移除」。`)) return;
    try {
      await gas('remove', { id });
      state.items = state.items.filter((i) => i.id !== id);
      renderList(); rerenderCandidates();
      revertInventoryStatus(it.propertyNumber, it.batch || currentBatch());
      toast(`已移除 ${it.propertyNumber}`, { label: '復原', fn: () => restoreItem(it) });
    } catch (e) { toast('移除失敗：' + e.message); }
  }

  async function restoreItem(it) {
    try {
      await gas('restore', { id: it.id });
      state.items.push(it);
      renderList(); rerenderCandidates();
      syncInventoryStatus();
      toast(`已復原 ${it.propertyNumber}`);
    } catch (e) { toast('復原失敗：' + e.message); }
  }

  function mapRec(r) {
    const raw = r.raw_data || {};
    let acquiredDate = raw['購置日期民國'] || '';
    if (!acquiredDate && r.acquired_date) {
      const d = new Date(r.acquired_date);
      acquiredDate = `${d.getFullYear() - 1911}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    }
    if (!acquiredDate && r.acquired_year) acquiredDate = `${r.acquired_year} 年`;
    return {
      propertyNumber: r.property_number,
      itemName: r.item_name || '',
      brand: r.brand || '',
      model: r.model || '',
      spec: r.specification || '',
      acquiredDate,
      age: r.acquired_year ? ROC_NOW - r.acquired_year : '',
      price: r.unit_price ?? raw['原始單價'] ?? '',
      location: r._loc || '',
      keeper: raw['保管人'] || '',
      unit: raw['保管單位'] || '',
    };
  }

  function shotPart() {
    const s = state.shot;
    if (s?.source === 'qr') return '財產標籤';
    const t = s?.ai?.photo_type;
    if (state.part !== '財產標籤' && ['主機', '螢幕', '筆電'].includes(t)) return t;
    return state.part;
  }

  // 回傳 { ok, queued, merged, itemId }
  async function addToList(rec, method, score, btn, opts = {}) {
    const batch = currentBatch();
    if (!batch) { toast('請先在上方輸入「報廢批次」名稱'); $('batchInput').focus(); return { ok: false }; }
    if (btn) { btn.disabled = true; btn.textContent = '寫入中…'; }
    const s = state.shot;
    const ai = s?.ai;
    // 同一張照片加入不同財產編號時，每一台都附照片（總務處要每台都有照片）；同一台補記就不再重複附
    const photo = s && s.thumbP && !(s.photoFor && s.photoFor.has(rec.property_number)) ? await s.thumbP.catch(() => '') : '';
    const payload = {
      batch,
      item: mapRec(rec),
      part: partFor(rec, opts.part),
      method,
      score,
      note: opts.note || '',
      aiSummary: s?.source === 'qr'
        ? `條碼：${ai?.property_number || ''}`
        : ai ? [ai.photo_type, ai.brand, ai.model, ai.property_number && `編號 ${ai.property_number}`, ai.serial_number && `S/N ${ai.serial_number}`].filter(Boolean).join(' ') : '',
      photo,
    };
    const prefix = opts.auto ? '🎯 自動加入' : '✅ 已加入';
    const undo = (id) => ({ label: '復原', fn: () => removeItem(id, true) });
    try {
      const data = await gas('add', payload, ADD_TIMEOUT_MS);
      markShotAdded(s, rec.property_number, photo);
      const idx = state.items.findIndex((i) => i.id === data.item.id);
      if (idx >= 0) state.items[idx] = data.item; else state.items.push(data.item);
      renderList(); rerenderCandidates();
      if (!opts.quiet) {
        if (navigator.vibrate) navigator.vibrate(opts.auto ? [40, 40, 40] : 40);
        if (data.merged) toast(`${rec.property_number} 已在清單，補記「${payload.part}」`);
        else toast(`${prefix} ${rec.property_number}（清單共 ${allItems().length} 台）`, undo(data.item.id));
      }
      if (!opts.stay) setTimeout(() => $('captureCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 700);
      flushQueue();
      syncInventoryStatus();
      return { ok: true, merged: data.merged, itemId: data.item.id };
    } catch (e) {
      if (!e.network) {
        toast('寫入失敗：' + e.message);
        if (btn) { btn.disabled = false; btn.textContent = '＋ 加入報廢清單'; }
        return { ok: false };
      }
      // 📶 網路不穩：先存在手機，連上後自動補送
      const q = { qid: Date.now() + Math.random(), createdAt: new Date().toISOString(), payload };
      try {
        await qPut(q);
      } catch (err) {
        toast('網路不穩，而且手機暫存也失敗：' + err.message);
        if (btn) { btn.disabled = false; btn.textContent = '＋ 加入報廢清單'; }
        return { ok: false };
      }
      markShotAdded(s, rec.property_number, photo);
      state.pending.push(q);
      renderList(); rerenderCandidates(); setStatus();
      if (!opts.quiet) {
        if (navigator.vibrate) navigator.vibrate([40, 60, 40]);
        toast(`📶 網路不穩，${rec.property_number} 先存在手機，連上後自動補送`, undo('q:' + q.qid));
      }
      if (!opts.stay) setTimeout(() => $('captureCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 700);
      return { ok: true, queued: true };
    }
  }

  function markShotAdded(s, pn, photo) {
    if (!s) return;
    if (photo) (s.photoFor = s.photoFor || new Set()).add(pn);
    if (s.source !== 'photo') return;
    s.added = [...new Set([...(s.added || []), pn])];
    saveShot(s);
  }

  // 🎯 標籤／序號 100% 相符、只有一筆、還沒在清單 → 自動加入（可在畫面上關掉）
  function autoAddCandidate(cands) {
    if (!$('autoAddToggle').checked) return null;
    if (state.shot && state.shot.source === 'qr' && state.shot.weak) return null;
    const top = cands[0];
    if (!top || top.score < 100) return null;
    if (top.conflicts && top.conflicts.length) return null;
    if (isBundle(top.rec)) return null;     // 主機含螢幕一起登記的：要老師選這次報廢主機還是螢幕
    if (cands.filter((c) => c.score >= 100).length !== 1) return null;
    if (listPNSet().has(top.rec.property_number)) return null;
    return top;
  }

  // ================= 拍照與辨識 =================
  async function makeThumb(file) {
    const small = await SMES_GEMINI.compressImage(file, 1000, 0.72);
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = reject;
      r.readAsDataURL(small);
    });
  }

  async function handleFile(file) {
    if (!file) return;
    const shot = { id: Date.now(), source: 'photo', part: state.part, file, ai: null, photoFor: new Set(), added: [], thumbP: makeThumb(file) };
    shot.thumbP.catch(() => {});
    saveShot(shot);
    showShot(shot);
    await recognizeShot(shot);
  }

  function showShot(shot) {
    state.shot = shot;
    state.showAll = false;
    $('resultCard').style.display = '';
    $('shotPreview').hidden = false;
    const prev = $('shotPreview').src;
    if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
    $('shotPreview').src = URL.createObjectURL(shot.file);
    $('shotStatus').innerHTML = shot.ai ? '比對中…' : '<span class="spin"></span> AI 辨識中…';
    $('aiChips').innerHTML = '';
    $('groupNotice').innerHTML = '';
    $('candList').innerHTML = '';
    $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function recognizeShot(shot) {
    const hint = state.part === '財產標籤' ? 'label' : 'device';
    // 等超過 8 秒就顯示已等幾秒與上限，讓人知道還在等、最多等多久
    const limitSec = Math.round((SMES_GEMINI.RECOGNIZE_TIMEOUT_MS || 30000) / 1000);
    const startedAt = Date.now();
    const waitTimer = setInterval(() => {
      if (state.shot !== shot) return;
      const sec = Math.round((Date.now() - startedAt) / 1000);
      if (sec >= 8) $('shotStatus').innerHTML = `<span class="spin"></span> AI 辨識中…網路有點慢，已等 ${sec} 秒（最多等 ${limitSec} 秒）`;
    }, 1000);
    try {
      let parsed;
      try {
        let meta;
        ({ parsed, meta } = await SMES_GEMINI.recognize(shot.file, hint));
        shot.meta = meta || null;
      } finally {
        clearInterval(waitTimer);
      }
      if (state.shot !== shot) return;
      shot.ai = parsed || {};
      saveShot(shot);
      await processShot(shot);
    } catch (e) {
      if (state.shot !== shot) return;
      const offline = navigator.onLine === false || e.timeout === true || /fetch|network|連線|網路/i.test(e.message);
      const why = e.timeout ? `等了 ${limitSec} 秒 AI 還沒回應，網路不穩` : (offline ? '網路不穩，AI 辨識送不出去' : e.message);
      $('shotStatus').innerHTML = `<span class="err">⚠️ ${esc(why)}</span>`;
      $('candList').innerHTML = `<div class="cand-empty">${offline
        ? '沒網路時可以改用 <b>📱 掃條碼</b> 或下方「直接搜尋財產清冊」，加入的項目會先存在手機。'
        : '可以重拍一次，或在下方「直接搜尋財產清冊」手動找。'}
        <button type="button" class="btn btn-ghost" data-retry="1">🔁 用這張再辨識一次</button></div>`;
    }
  }

  // 辨識（或掃碼）完成後：列出候選 → 寫辨識紀錄 → 100% 相符就自動加入
  async function processShot(shot, opts = {}) {
    renderAiChips(shot.ai);
    // 清冊還沒載好就比對，會變成「找不到」（11/30 的 000855 就是這樣漏掉）→ 先等清冊載好
    if (!invOk || !state.official) {
      $('shotStatus').innerHTML = '<span class="spin"></span> 財產清冊還在載入，載好就自動比對…';
      const ok = await ensureInventory();
      if (state.shot !== shot) return { auto: false, cands: [] };
      if (!ok) {
        $('shotStatus').innerHTML = '<span class="err">⚠️ 財產清冊載不下來，這張照片先存在手機</span>';
        $('candList').innerHTML = '<div class="cand-empty">網路好了以後重新整理頁面，再到上方「最近拍的照片」點這張，就能重新比對（不用再請 AI 讀）。</div>';
        return { auto: false, cands: [] };
      }
    }
    const cands = findCandidates(shot.ai);
    state.lastCandidates = cands;
    renderShotCandidates();
    const groups = batchGroups(shot.ai, cands);
    // 點回舊照片時不再寫辨識紀錄（第一次拍的時候已經記過了）
    if (!opts.reuse) gas('log', {
      part: shotPart(), ai: { ...shot.ai, photo_type: shot.source === 'qr' ? '條碼' : shot.ai.photo_type },
      best: cands[0] ? { propertyNumber: cands[0].rec.property_number, model: cands[0].rec.model, score: cands[0].score } : {},
      candidateCount: cands.length, sameModelCount: groups.length ? groups[0].recs.length : 0,
    }).catch((e) => console.warn('[scrap] log 失敗', e));
    const auto = autoAddCandidate(cands);
    if (!auto) return { auto: false, cands };
    $('shotStatus').innerHTML = '<span class="spin"></span> 編號完全相符，自動加入中…';
    const r = await addToList(auto.rec, auto.method, 100, null, { auto: true, stay: shot.source === 'qr' });
    if (state.shot === shot) {
      $('shotStatus').innerHTML = r.ok
        ? `🎯 ${esc(auto.rec.property_number)} 已自動加入${r.queued ? '（先存在手機）' : ''}`
        : '🎯 找到了！財產編號完全相符';
    }
    return { auto: r.ok, cands, rec: auto.rec, queued: r.queued };
  }

  // ================= 掃條碼（一維、二維都可以） =================
  let qrScanner = null;
  let qrBusy = false;
  let qrLast = { text: '', at: 0 };

  // 掃描框：寬的長方形，長條形條碼（一維）和方形條碼（二維）都放得進去
  function qrBoxSize(w, h) {
    const bw = Math.max(120, Math.floor(w * 0.88));
    const bh = Math.max(100, Math.min(Math.floor(h * 0.7), Math.floor(bw * 0.55)));
    return { width: Math.min(bw, w), height: Math.min(bh, h) };
  }

  // 條碼內容像不像財產編號：只有數字和分隔符號，或是本系統自己印的 QR（網址帶 ?pn=）
  function qrLooksLikePN(text) {
    const t = String(text || '').trim();
    return /[?&]pn=[\w\-]+/i.test(t) || /^[\d\s\-_.\/]{3,24}$/.test(t);
  }

  function loadQrLib() {
    if (window.Html5Qrcode) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('條碼元件載入失敗（需要網路，或先在有網路時開一次）'));
      document.head.appendChild(s);
    });
  }

  function qrMsg(html, kind) {
    const el = $('qrMsg');
    el.innerHTML = html;
    el.className = 'qr-msg' + (kind ? ' ' + kind : '');
  }

  async function openQR() {
    if (!currentBatch()) { toast('請先在上方輸入「報廢批次」名稱'); $('batchInput').focus(); return; }
    $('qrModal').hidden = false;
    document.body.style.overflow = 'hidden';
    qrMsg('把財產標籤上的條碼放進框內（長條形、方形都可以），掃到會自動找財產');
    try {
      await loadQrLib();
      qrScanner = new window.Html5Qrcode('qrReader', { verbose: false, experimentalFeatures: { useBarCodeDetectorIfSupported: true } });
      await qrScanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: qrBoxSize },
        onQrDecoded,
        () => {}
      );
    } catch (e) {
      qrMsg('⚠️ 相機開啟失敗：' + esc(e.message || e) + '<br>請確認已允許瀏覽器使用相機', 'err');
    }
  }

  async function closeQR() {
    if (qrScanner) {
      try { await qrScanner.stop(); } catch (e) { /* 已停止 */ }
      try { qrScanner.clear(); } catch (e) { /* ignore */ }
      qrScanner = null;
    }
    $('qrModal').hidden = true;
    document.body.style.overflow = '';
  }

  async function onQrDecoded(text) {
    const now = Date.now();
    if (qrBusy || (text === qrLast.text && now - qrLast.at < 4000)) return;
    qrBusy = true;
    qrLast = { text, at: now };
    try { qrScanner.pause(true); } catch (e) { /* ignore */ }
    if (navigator.vibrate) navigator.vibrate(30);
    qrMsg(`<span class="spin"></span> 掃到「${esc(String(text).slice(0, 40))}」，比對中…`);

    const shot = { id: now, source: 'qr', file: null, ai: { photo_type: '財產標籤', property_number: String(text).trim() }, photoFor: new Set(), thumbP: null, weak: !qrLooksLikePN(text) };
    state.shot = shot;
    state.showAll = false;
    $('resultCard').style.display = '';
    $('shotPreview').hidden = true;
    $('groupNotice').innerHTML = '';
    const r = await processShot(shot);
    qrBusy = false;

    if (r.auto) {
      // 連續掃描：加入成功就留在掃描畫面，直接掃下一台
      qrMsg(`✅ <b>${esc(r.rec.property_number)}</b> ${esc(r.rec.model || '')} 已加入${r.queued ? '（先存在手機）' : ''}<br>清單共 ${allItems().length} 台，請掃下一台`, 'ok');
      setTimeout(() => { try { qrScanner && qrScanner.resume(); } catch (e) { /* ignore */ } }, 900);
      return;
    }
    const top = r.cands[0];
    if (top && top.score >= 100 && listPNSet().has(top.rec.property_number)) {
      qrMsg(`ℹ️ <b>${esc(top.rec.property_number)}</b> 已經在清單裡了，請掃下一台`, 'warn');
      setTimeout(() => { try { qrScanner && qrScanner.resume(); } catch (e) { /* ignore */ } }, 1200);
      return;
    }
    // 沒有 100% 相符（或關掉自動加入）→ 關掉掃描，讓老師看候選清單自己選
    await closeQR();
    if (top && shot.weak) {
      $('shotStatus').innerHTML = '<span class="err">⚠️ 這個條碼不像財產編號（可能掃到旁邊的序號貼紙），請核對後再按「加入」</span>';
    }
    if (!top) {
      $('shotStatus').innerHTML = '🤔 條碼內容在清冊裡找不到';
      $('candList').innerHTML = `<div class="cand-empty">條碼內容：<code>${esc(text)}</code><br>可以改拍照辨識，或用下方搜尋手動找。</div>`;
    }
    $('resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderAiChips(ai) {
    if (state.shot?.source === 'qr') {
      $('aiChips').innerHTML = `<span class="ai-chip"><small>條碼內容</small>${esc(String(ai.property_number || '').slice(0, 60))}</span>`;
      return;
    }
    const chips = [
      ai.photo_type && ['類型', ai.photo_type],
      ai.brand && ['廠牌', ai.brand],
      ai.model && ['型號', ai.model],
      ai.property_number && ['財產編號', ai.property_number],
      ai.serial_number && ['序號', ai.serial_number],
      ai.roc_year && ['年份', `民國 ${ai.roc_year}`],
      ['主機', '螢幕', '筆電'].includes(ai.label_on) && ai.photo_type === '財產標籤' && ['標籤貼在', ai.label_on],
    ].filter(Boolean);
    const meta = state.shot && state.shot.meta;
    const modelChip = meta && meta.model
      ? `<span class="ai-chip muted"><small>AI 模型</small>${esc(meta.model)}</span>` : '';
    const fallbackNote = meta && meta.fallbackFrom
      ? `<div class="ai-hint">⚠️ 後台選的模型「${esc(meta.fallbackFrom)}」目前無法使用，這次先改用預設模型。請到後台「🤖 AI 模型」重新選一個。</div>` : '';
    const wantLabel = state.part === '財產標籤' || ai.photo_type === '財產標籤';
    const retakeHint = ai.example_echo || (!ai.property_number && wantLabel)
      ? '<div class="ai-hint">📏 沒讀到財產編號，標籤可能太小或太糊。請靠近到標籤佔畫面一半以上再拍一次，或改用「📱 掃條碼」。</div>' : '';
    $('aiChips').innerHTML = (chips.length
      ? chips.map(([k, v]) => `<span class="ai-chip"><small>${esc(k)}</small>${esc(v)}</span>`).join('')
      : '<span class="ai-chip muted">照片裡沒有讀到文字</span>') + modelChip + retakeHint + fallbackNote;
  }

  function renderShotCandidates() {
    const cands = state.lastCandidates;
    const shot = state.shot;
    if (!shot || !shot.ai) return;
    // 清冊還沒載好時不畫任何候選（不然會顯示「清冊沒有」，按下去就加錯）；processShot 會等它載好再比對
    if (!invOk || !state.official) return;
    const inList = listPNSet();
    const top = cands[0];
    const groups = batchGroups(shot.ai, cands);
    state.lastGroups = groups;
    if (state.bulkShot !== shot) state.bulkStatus = '';
    const tag = state.lastTag;
    const tagHTML = tag && tag.kind !== 'inv' ? tagNoticeHTML(tag, shot.ai) : '';
    $('groupNotice').innerHTML = tagHTML + groupNoticeHTML(groups, shot.ai);
    if (tagHTML && !top) {
      $('shotStatus').innerHTML = state.bulkStatus || (tag.kind === 'official'
        ? '📄 系統清冊沒有這台，但學校財產資料查得到'
        : '❓ 這個編號清冊裡沒有，請核對後再決定');
      $('candList').innerHTML = '';
      return;
    }
    if (!top) {
      if (groups.length) {
        $('shotStatus').innerHTML = state.bulkStatus || '🧮 這是整批採購的同款電腦，挑一台加入就好';
        $('candList').innerHTML = '<div class="cand-empty">如果上面都不是眼前這台，再改拍<b>財產標籤</b>或<b>機身銘牌（型號貼紙）</b>，或用下方搜尋手動找。</div>';
        return;
      }
      $('shotStatus').innerHTML = '🤔 清冊裡找不到相近的設備';
      const onlyBrand = shot.ai.brand && !shot.ai.model && !shot.ai.property_number;
      $('candList').innerHTML = `<div class="cand-empty">${onlyBrand ? `只讀到廠牌「${esc(shot.ai.brand)}」，清冊裡沒有這個廠牌的電腦。<br>` : ''}試試改拍<b>財產標籤</b>或<b>機身銘牌（型號貼紙）</b>，或用下方搜尋手動找。</div>`;
      return;
    }
    if (groups.length && isMonitorShot(shot.ai) && top.score < 100) {
      $('shotStatus').innerHTML = state.bulkStatus || '📺 這是螢幕，跟主機算同一個財產';
      $('candList').innerHTML = '<div class="cand-empty">螢幕不用一台一台挑，請用上面的按鈕。</div>';
      return;
    }
    const topConflict = top.score >= 100 && top.conflicts && top.conflicts.length;
    $('shotStatus').innerHTML = state.bulkStatus ? state.bulkStatus : topConflict
      ? '<span class="err">⚠️ 編號對到了，但其他資料跟清冊不一樣，請核對標籤後再按加入</span>'
      : top.score >= 100 && isBundle(top.rec) && !listPNSet().has(top.rec.property_number)
      ? '🎯 找到了！這個編號是「主機含螢幕」一起登記的，請按這次報廢的是<b>主機</b>還是<b>螢幕</b>'
      : top.score >= 100
      ? '🎯 找到了！財產編號完全相符'
      : groups.length
      ? '🧮 這是整批採購的同款電腦，挑一台加入就好（下方也列出個別的財產）'
      : `🔍 找到 ${cands.length} 筆可能的財產，最接近的在最上面`;
    const show = state.showAll ? cands : cands.slice(0, SHOW_FIRST);
    $('candList').innerHTML = show.map((c) => candHTML(c, inList)).join('')
      + (cands.length > show.length ? `<button type="button" class="btn btn-ghost btn-block" data-more="1">顯示其他 ${cands.length - show.length} 筆</button>` : '');
  }

  function rerenderCandidates() {
    if (state.shot?.ai && invOk && state.official) { state.lastCandidates = findCandidates(state.shot.ai); renderShotCandidates(); }
    renderSearch();
  }

  function candHTML(c, inList) {
    const r = c.rec;
    const already = inList.has(r.property_number);
    const lvl = c.score >= 90 ? 'high' : c.score >= 60 ? 'mid' : 'low';
    const scoreTxt = c.score === '' || c.score == null ? '' : `<div class="cand-score ${lvl}">${c.score}<small>%</small></div>`;
    const age = r.acquired_year ? ROC_NOW - r.acquired_year : null;
    const ageCls = age >= 8 ? 'old' : age >= 5 ? 'mid' : '';
    const listItem = already ? listItemByPN(r.property_number) : null;
    return `<div class="cand ${already ? 'in-list' : ''}">
      ${scoreTxt}
      <div class="cand-body">
        <div class="cand-pn">${esc(r.property_number)} ${already ? '<span class="tag-in">已在清單</span>' : (r.status === SCRAP_STATUS ? '<span class="tag-in other">其他批次已列待報廢</span>' : '')}</div>
        <div class="cand-model">${esc(r.model || r.item_name)}</div>
        ${r.specification && r.specification !== r.model ? `<div class="cand-spec">${esc(r.specification)}</div>` : ''}
        <div class="cand-meta">
          <span>📍 ${esc(r._loc || '-')}</span>
          ${r.acquired_year ? `<span class="age ${ageCls}">📅 民國 ${r.acquired_year} 年（${age} 年）</span>` : ''}
          ${r.unit_price ? `<span>💰 ${money(r.unit_price)}</span>` : ''}
        </div>
        ${c.reasons && c.reasons.length ? `<div class="cand-reasons">${c.reasons.map((x) => `<span>✓ ${esc(x)}</span>`).join('')}</div>` : ''}
        ${c.conflicts && c.conflicts.length ? `<div class="cand-warn">⚠️ 編號相符，但這幾項跟照片讀到的不一樣：${c.conflicts.map((x) => esc(x)).join('、')}。<br>可能是 AI 把編號看錯了，請對照標籤上的編號再決定，所以沒有自動加入。</div>` : ''}
      </div>
      <div class="cand-act">
        ${isBundle(r) ? objectButtonsHTML(r, `data-add="${esc(r.id)}" data-method="${esc(c.method)}" data-score="${esc(c.score)}"`) : already
          ? `<button type="button" class="btn btn-ghost" data-add="${esc(r.id)}" data-method="${esc(c.method)}" data-score="${esc(c.score)}">補記部件</button>
             <small class="cand-parts">${esc(listItem?.parts || '')}</small>`
          : `<button type="button" class="btn btn-primary" data-add="${esc(r.id)}" data-method="${esc(c.method)}" data-score="${esc(c.score)}">＋ 加入報廢清單</button>`}
      </div>
    </div>`;
  }

  // ================= 手動搜尋 =================
  function renderSearch() {
    const q = $('manualSearch').value.trim().toUpperCase();
    if (q.length < 2) { $('searchList').innerHTML = ''; return; }
    const words = q.split(/\s+/).filter(Boolean);
    const hits = state.inventory.filter((r) => words.every((w) => r._search.includes(w) || norm(r._search).includes(norm(w))))
      .sort((a, b) => String(a.property_number).localeCompare(String(b.property_number)))
      .slice(0, 30);
    const inList = listPNSet();
    $('searchList').innerHTML = hits.length
      ? `<div class="search-count">找到 ${hits.length}${hits.length === 30 ? '+' : ''} 筆</div>`
        + hits.map((rec) => candHTML({ rec, score: '', method: state.shot ? '手動搜尋（有拍照）' : '手動搜尋', reasons: [] }, inList)).join('')
      : '<div class="cand-empty">沒有符合的財產</div>';
  }

  // 清單上修改「報廢物件」（例如標籤其實貼在螢幕上）
  async function updateParts(id, parts, sel) {
    const it = state.items.find((i) => i.id === id);
    if (!it || !parts) return;
    if (sel) sel.disabled = true;
    try {
      await gas('update', { id, parts });
      it.parts = parts;
      toast(`${it.propertyNumber} 報廢物件改成「${parts.replace('、', '＋')}」`);
    } catch (e) {
      toast('修改失敗：' + e.message);
    }
    renderList(); rerenderCandidates();
    syncInventoryStatus();
  }

  // ================= 列印與匯出 =================
  function rocToday() {
    const d = new Date();
    return `中華民國 ${d.getFullYear() - 1911} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  }

  function sortedForPrint() {
    return allItems().sort((a, b) => String(a.propertyNumber).localeCompare(String(b.propertyNumber)));
  }

  // 列印附錄：同地點、同型號但這次沒點到的財產（供核對用，不是報廢項目）
  function missingAppendix(items) {
    const groups = progressGroups(items).filter((g) => g.missing.length);
    if (!groups.length) return '<div class="pa-appendix"><h2>附錄：未點到名單</h2><p>同地點、同型號的設備已全部點到。</p></div>';
    return `<div class="pa-appendix"><h2>附錄：同地點同型號尚未點到的財產（供核對，非報廢項目）</h2>
      <table><thead><tr><th>存放地點</th><th>型號</th><th>點到／清冊台數</th><th>尚未點到的財產編號</th></tr></thead>
      <tbody>${groups.map((g) => `<tr><td>${esc(g.loc)}</td><td>${esc(g.model)}</td><td class="num">${g.done}／${g.recs.length}</td>
        <td>${g.missing.map((r) => esc(r.property_number)).join('、')}</td></tr>`).join('')}</tbody></table></div>`;
  }

  function printList() {
    const items = sortedForPrint();
    if (!items.length) { toast('清單是空的，先加入要報廢的設備'); return; }
    const nPend = items.filter((i) => i.pending).length;
    if (nPend && !confirm(`還有 ${nPend} 筆存在手機、尚未送到試算表。
要先一起印出來嗎？（建議連上網路補送完再印）`)) return;
    const total = items.reduce((s, i) => s + (Number(i.price) || 0), 0);
    $('printArea').innerHTML = `
      <h1>桃園市龍潭區石門國民小學　電腦設備報廢清冊</h1>
      <div class="pa-meta"><span>報廢批次：${esc(currentBatch())}</span><span>填表日期：${rocToday()}</span></div>
      <table>
        <thead><tr><th>序</th><th>財產編號</th><th>財產名稱</th><th>廠牌型號／規格</th><th>取得日期</th><th>已使用</th><th>原始單價</th><th>存放地點</th><th>保管人</th><th>報廢物件</th><th>備註</th></tr></thead>
        <tbody>${items.map((i, n) => `<tr>
          <td>${n + 1}</td><td class="pn">${esc(i.propertyNumber)}</td><td>${esc(i.itemName)}</td>
          <td>${esc(i.model)}${i.spec && i.spec !== i.model ? `<div class="spec">${esc(i.spec)}</div>` : ''}</td>
          <td>${esc(i.acquiredDate)}</td><td>${i.age ? esc(i.age) + ' 年' : ''}</td><td class="num">${esc(money(i.price))}</td>
          <td>${esc(i.location)}</td><td>${esc(i.keeper)}</td><td>${esc(objectText(i))}</td>
          <td>${esc([/推定|手動/.test(i.method) ? i.method : '', i.note].filter(Boolean).join('；'))}</td></tr>`).join('')}
        </tbody>
        <tfoot><tr><td colspan="6">合計 ${items.length} 筆</td><td class="num">${money(total)}</td><td colspan="4"></td></tr></tfoot>
      </table>
      <div class="pa-sign"><div>填表人（資訊組）</div><div>單位主管</div><div>總務主任</div><div>校長</div></div>
      ${$('printMissing').checked ? missingAppendix(items) : ''}`;
    window.print();
  }

  function loadXLSX() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      s.onload = () => resolve(window.XLSX);
      s.onerror = () => reject(new Error('Excel 元件載入失敗'));
      document.head.appendChild(s);
    });
  }

  async function exportExcel() {
    const items = sortedForPrint();
    if (!items.length) { toast('清單是空的'); return; }
    try {
      const XLSX = await loadXLSX();
      const rows = items.map((i, n) => ({
        '序': n + 1, '財產編號': i.propertyNumber, '財產名稱': i.itemName, '廠牌': i.brand, '型號': i.model,
        '規格（含螢幕）': i.spec, '取得日期': i.acquiredDate, '已使用(年)': i.age, '原始單價': Number(i.price) || i.price,
        '存放地點': i.location, '保管人': i.keeper, '保管單位': i.unit, '報廢物件': objectText(i), '比對方式': i.method,
        '登錄者': i.by, '加入時間': i.addedAt, '備註': i.note,
      }));
      const ws = XLSX.utils.json_to_sheet(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '報廢清冊');
      const d = new Date();
      XLSX.writeFile(wb, `電腦報廢清冊_${currentBatch() || '未命名'}_${d.getFullYear() - 1911}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.xlsx`);
    } catch (e) { toast(e.message); }
  }

  // ================= 狀態列 =================
  let invOk = false, gasState = 'loading', gasMsg = '';
  function setStatus(kind, msg) {
    if (kind === 'inv') invOk = true;
    if (kind === 'ok') { gasState = 'ok'; gasMsg = ''; }
    if (kind === 'gasError') { gasState = 'error'; gasMsg = msg; }
    const inv = invOk ? `✅ 財產清冊 ${state.inventory.length} 筆已載入` : '⏳ 財產清冊載入中…';
    const g = gasState === 'ok' ? '✅ 報廢試算表已連線'
      : gasState === 'error' ? `⚠️ ${esc(gasMsg)} <button type="button" class="link-btn" id="btnRetryGas">重試</button>`
      : '⏳ 連線報廢試算表…';
    $('setupStatus').innerHTML = `<span>${inv}</span><span class="${gasState === 'error' ? 'err' : ''}">${g}</span>`;
    const rb = $('btnRetryGas');
    if (rb) rb.onclick = loadList;
  }

  // ================= 初始化 =================
  async function loadInventory() {
    try {
      const rows = await SMES_DB.listInventory(3000);
      rows.forEach(prepareRecord);
      state.inventory = rows;
      state.byId = new Map(rows.map((r) => [String(r.id), r]));
      const counts = {};
      rows.forEach((r) => { if (r._loc) counts[r._loc] = (counts[r._loc] || 0) + 1; });
      const saved = localStorage.getItem(LS_LOC) || '';
      $('locationSelect').innerHTML = '<option value="">不限地點</option>' + Object.entries(counts)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hant'))
        .map(([l, n]) => `<option value="${esc(l)}" ${l === saved ? 'selected' : ''}>${esc(l)}（${n} 台）</option>`).join('');
      setStatus('inv');
      return true;
    } catch (e) {
      $('setupStatus').innerHTML = `<span class="err">⚠️ 財產清冊載入失敗：${esc(e.message)}</span>`;
      if (/401|JWT|expired/i.test(e.message)) SMES_AUTH.handleSessionExpired('登入已過期');
      return false;
    }
  }

  // 學校財產資料裡有、系統清冊沒有的電腦（例：MD710 的 000713、000720）
  const OFFICIAL_URL = 'data/official-computers.json?v=7.8.2';
  async function loadOfficial() {
    if (state.official) return true;
    try {
      const res = await fetch(OFFICIAL_URL);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const d = await res.json();
      state.official = new Map((d.items || []).map((x) => [x.pn, x]));
      return true;
    } catch (e) {
      console.warn('[scrap] 學校財產資料載入失敗', e);
      state.official = new Map();   // 載不到不擋比對，只是少了清冊外的查詢
      return false;
    }
  }

  // 清冊載入失敗會自動再試（最多 3 次）；拍照比對前一定先等它
  let invPromise = null;
  function ensureInventory() {
    if (invOk && state.official) return Promise.resolve(true);
    if (!invPromise) {
      invPromise = (async () => {
        const offP = loadOfficial();
        for (let n = 0; n < 3 && !invOk; n++) {
          if (n) await new Promise((r) => setTimeout(r, 2000 * n));
          await loadInventory();
        }
        await offP;
        return invOk;
      })().finally(() => { invPromise = null; });
    }
    return invPromise;
  }

  async function clearRecent() {
    if (!confirm(`清除這支手機裡最近拍的 ${(state.recent || []).length} 張照片？\n（已加入報廢清單的照片在試算表裡還有，不受影響）`)) return;
    try { await sTx('readwrite', (s) => s.clear()); } catch (e) { toast('清除失敗：' + e.message); return; }
    [...shotUrls.keys()].forEach(forgetShotUrl);
    state.recent = [];
    renderRecent();
    toast('已清除手機裡的照片');
  }

  function bind() {
    $('partSeg').addEventListener('click', (e) => {
      const b = e.target.closest('.part-btn');
      if (!b) return;
      state.part = b.dataset.part;
      document.querySelectorAll('.part-btn').forEach((x) => x.classList.toggle('active', x === b));
    });
    ['shotCamera', 'shotLibrary'].forEach((id) => $(id).addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      handleFile(f);
    }));
    $('btnLive').addEventListener('click', () => SMES_CAMERA.open(handleFile));
    // 手機往下整理清單時，右下角一直有「📷 拍照」，不用滑回最上面
    const fab = $('fabCam');
    if (fab && 'IntersectionObserver' in window) {
      new IntersectionObserver((ents) => { fab.hidden = ents[0].isIntersecting; }, { threshold: 0 }).observe($('captureCard'));
      fab.addEventListener('click', () => $('shotCamera').click());
    }
    $('btnCloseShot').addEventListener('click', () => { state.shot = null; $('resultCard').style.display = 'none'; renderSearch(); renderRecent(); });

    let saveTimer;
    $('batchInput').addEventListener('change', () => {
      localStorage.setItem(LS_BATCH, currentBatch());
      clearTimeout(saveTimer);
      saveTimer = setTimeout(loadList, 100);
    });
    $('locationSelect').addEventListener('change', () => {
      localStorage.setItem(LS_LOC, $('locationSelect').value);
      if (state.shot?.ai) { state.lastCandidates = findCandidates(state.shot.ai); renderShotCandidates(); }
    });
    let searchTimer;
    $('manualSearch').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderSearch, 180); });

    document.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-parts]');
      if (sel && sel.value) updateParts(sel.dataset.parts, sel.value, sel);
    });
    document.addEventListener('click', (e) => {
      const add = e.target.closest('[data-add]');
      if (add) {
        const rec = state.byId.get(add.dataset.add);
        if (rec) addToList(rec, add.dataset.method, add.dataset.score === '' ? '' : Number(add.dataset.score), add, { part: add.dataset.part || '' });
        return;
      }
      const next = e.target.closest('[data-next]');
      if (next) {
        const rec = state.byId.get(next.dataset.next);
        const g = (state.lastGroups || []).find((x) => x.key === next.dataset.gkey);
        state.bulkStatus = '';
        if (rec) addToList(rec, g ? batchMethod(g) : '同批推定', '', next);
        return;
      }
      const attach = e.target.closest('[data-attach]');
      if (attach) {
        const it = listItemByPN(attach.dataset.attach);
        if (it) {
          const rec = { id: 'list:' + it.propertyNumber, property_number: it.propertyNumber, item_name: it.itemName || '', brand: it.brand || '',
            model: it.model || '', specification: it.spec || '', raw_data: {}, _loc: it.location || '' };
          addToList(rec, '同批推定（螢幕補記到已加入的主機）', '', attach, { part: '螢幕' });
        }
        return;
      }
      const tagAdd = e.target.closest('[data-tagadd]');
      if (tagAdd) {
        const tag = state.lastTag;
        if (tag && state.tagRec) addToList(state.tagRec, tagMethod(tag), tag.kind === 'official' ? 100 : '', tagAdd, { note: tagNote(tag), part: tagAdd.dataset.part || '' });
        return;
      }
      const multi = e.target.closest('[data-multi]');
      if (multi) { addManyFromGroup(multi.dataset.multi); return; }
      if (e.target.closest('[data-more]')) { state.showAll = true; renderShotCandidates(); return; }
      if (e.target.closest('[data-retry]')) { if (state.shot?.file) { showShot(state.shot); recognizeShot(state.shot); } return; }
      const saved = e.target.closest('[data-shot]');
      if (saved) { openSavedShot(Number(saved.dataset.shot)); return; }
      if (e.target.closest('[data-shot-clear]')) { clearRecent(); return; }
      const lf = e.target.closest('[data-lf]');
      if (lf) { state.listFilter = lf.dataset.lf; renderList(); return; }
      if (e.target.closest('[data-shot-todo]')) { state.recentTodo = !state.recentTodo; renderRecent(); return; }
      const del = e.target.closest('[data-del]');
      if (del) { removeItem(del.dataset.del); return; }
    });
    ['btnSheet', 'footerSheetLink'].forEach((id) => $(id).addEventListener('click', (e) => {
      if (!state.sheetUrl) { e.preventDefault(); toast('報廢試算表尚未連線'); }
    }));
    $('btnPrint').addEventListener('click', printList);
    $('btnExport').addEventListener('click', exportExcel);
    $('btnRefresh').addEventListener('click', () => { loadList(); toast('已重新整理'); });

    // 自動加入開關（預設開啟，記在這支手機）
    $('autoAddToggle').checked = localStorage.getItem(LS_AUTO) !== '0';
    $('autoAddToggle').addEventListener('change', (e) => {
      localStorage.setItem(LS_AUTO, e.target.checked ? '1' : '0');
      toast(e.target.checked ? '已開啟：編號 100% 相符就自動加入' : '已關閉自動加入，每台都要自己按「加入」');
    });

    // 掃條碼
    $('btnQR').addEventListener('click', openQR);
    $('btnQrClose').addEventListener('click', closeQR);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('qrModal').hidden) closeQR(); });

    // 網路恢復就補送；另外每 20 秒檢查一次
    window.addEventListener('online', () => { toast('📶 網路恢復，開始補送…'); flushQueue(); });
    window.addEventListener('offline', () => toast('📵 網路中斷了，加入的項目會先存在手機'));
    setInterval(() => { if (state.pending.length) flushQueue(); }, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && state.pending.length) flushQueue(); });
  }

  function init() {
    $('batchInput').value = localStorage.getItem(LS_BATCH) || `${SCHOOL_YEAR}學年度 電腦設備報廢`;
    bind();
    setStatus();
    ensureInventory().then(() => { renderSearch(); renderList(); syncInventoryStatus(); });
    reloadPending().then(() => { renderList(); loadList(); });
    loadRecent();
  }

  // 給測試用（不影響正式功能）
  window.SMES_SCRAP = { photoMatches, isBundle, monitorOnly, objectText, partFor, labelSerial, tagStatus, ensureInventory, batchGroups, pnConflicts, syncInventoryStatus, revertInventoryStatus, removeItem, progressGroups, scoreRecord, findCandidates, modelTokens, pnMatch, prepareRecord, state, flushQueue, onQrDecoded, allItems, loadRecent, openSavedShot, pruneShots };
  init();
})();
