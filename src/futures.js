/**
 * 期貨籌碼：三大法人「區分各期貨契約－依日期」未平倉口數（臺灣期貨交易所 OpenAPI，免費、不吃富果額度）
 *
 * - 來源：https://openapi.taifex.com.tw/v1/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate
 *   只提供「最新一個交易日」，沒有日期參數。
 * - 所以伺服器每天自行保存快照（Durable Object KV，key fut:history），之後才算得出日增減、連續天數與近 N 日序列。
 *   盤後 Cron（台北 15:40、18:40）與每次工具呼叫都會嘗試存一份，同一天重複存會覆蓋。
 * - 期交所抓取失敗時回傳最後一份快照並標示 stale，不直接報錯。
 */

const UA = "Mozilla/5.0 (compatible; tw-stock-mcp; +https://github.com/jojo10098/tw-stock-mcp)";
export const TAIFEX_FUT_URL =
  "https://openapi.taifex.com.tw/v1/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate";

const STORE_KEY = "fut:history";
const STORE_VERSION = 1;
const KEEP_DAYS = 60;
const MAX_DAYS = 20;

// 契約代號 → 期交所可能使用的名稱（ContractCode 欄位實際是「商品名稱」，代號與中文都接受）
export const CONTRACTS = {
  TX: { name: "臺股期貨", aliases: ["TX", "TXF", "臺股期貨", "台股期貨"] },
  MTX: { name: "小型臺指期貨", aliases: ["MTX", "MXF", "小型臺指期貨", "小型台指期貨", "小型臺指", "小型台指"] },
  TMF: { name: "微型臺指期貨", aliases: ["TMF", "微型臺指期貨", "微型台指期貨", "微型臺指", "微型台指"] },
};
const DEFAULT_CONTRACTS = ["TX", "MTX"];

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function n(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (s === "" || s === "-" || s === "--") return null;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
}

const norm = (s) => String(s ?? "").replace(/\s/g, "").replace(/台/g, "臺").toUpperCase();

/** 20261201、2026/12/01、2026-12-01、115/12/01（民國） → 2026-12-01 */
export function normDate(s) {
  const t = String(s ?? "").trim();
  let m = t.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{2,4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
  if (m) {
    const y = m[1].length === 4 ? Number(m[1]) : Number(m[1]) + 1911;
    return `${y}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  return null;
}

function contractOf(name) {
  const x = norm(name);
  for (const [code, c] of Object.entries(CONTRACTS)) {
    if (c.aliases.some((a) => norm(a) === x)) return code;
  }
  return null;
}

/** 身份別 → foreign｜trust｜dealer｜dealerSub（自營商自行／避險的細項）｜null */
function roleOf(item) {
  const x = norm(item);
  if (x.includes("外資")) return x.includes("自營") ? null : "foreign";
  if (x.includes("投信")) return "trust";
  if (x.includes("自營")) return /自行|避險/.test(x) ? "dealerSub" : "dealer";
  return null;
}

/** 依欄位名稱取值（容忍大小寫、空白與括號差異） */
function pick(row, ...names) {
  const keys = Object.keys(row);
  for (const want of names) {
    const w = want.replace(/[\s()（）]/g, "").toLowerCase();
    const k = keys.find((k) => k.replace(/[\s()（）]/g, "").toLowerCase() === w);
    if (k !== undefined) return row[k];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * OpenAPI JSON 陣列 → { date, contracts: { TX: { foreign:[多,空,淨], trust:[...], dealer:[...] }, ... } }
 * 只取「未平倉」口數；淨額欄位缺漏時以 多−空 計算。
 */
export function parseTaifexFutures(rows) {
  if (!Array.isArray(rows)) throw new Error("期交所回傳格式不是陣列");
  const contracts = {};
  const subs = {}; // 只有自營商細項（自行＋避險）時才加總
  let date = null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const code = contractOf(pick(row, "ContractCode", "商品名稱"));
    const role = roleOf(pick(row, "Item", "身份別"));
    if (!code || !role) continue;
    const d = normDate(pick(row, "Date", "日期"));
    if (d && (!date || d > date)) date = d;
    const L = n(pick(row, "OpenInterest(Long)", "多方未平倉口數"));
    const S = n(pick(row, "OpenInterest(Short)", "空方未平倉口數"));
    let N = n(pick(row, "OpenInterest(Net)", "多空未平倉口數淨額"));
    if (N == null && L != null && S != null) N = L - S;
    const v = [L, S, N];
    if (role === "dealerSub") {
      const s = (subs[code] ??= [0, 0, 0]);
      v.forEach((x, i) => (s[i] += x ?? 0));
      continue;
    }
    (contracts[code] ??= {})[role] = v;
  }
  for (const [code, s] of Object.entries(subs)) {
    const c = (contracts[code] ??= {});
    if (!c.dealer) c.dealer = s;
  }
  if (!Object.keys(contracts).length || !contracts.TX?.foreign) {
    throw new Error("期交所資料中找不到臺股期貨外資未平倉（欄位或商品名稱可能改變）");
  }
  return { date, contracts };
}

async function fetchTaifex() {
  const res = await fetch(TAIFEX_FUT_URL, {
    headers: { "user-agent": UA, accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`期交所 OpenAPI HTTP ${res.status}：${text.slice(0, 120).replace(/\s+/g, " ")}`);
  let j;
  try {
    j = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error("期交所 OpenAPI 回傳的不是 JSON（可能被擋或維護中）：" + text.slice(0, 80).replace(/\s+/g, " "));
  }
  const snap = parseTaifexFutures(j);
  if (!snap.date) throw new Error("期交所資料沒有日期");
  return snap;
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

async function loadHistory(store) {
  if (!store) return {};
  try {
    const h = await store.get(STORE_KEY);
    return h && h.v === STORE_VERSION && h.days ? h.days : {};
  } catch {
    return {};
  }
}

async function saveSnapshot(store, days, snap) {
  if (!store) return false;
  const merged = { ...days, [snap.date]: snap.contracts };
  const keep = Object.keys(merged).sort().reverse().slice(0, KEEP_DAYS);
  const out = {};
  for (const d of keep) out[d] = merged[d];
  await store.put(STORE_KEY, { v: STORE_VERSION, days: out, savedAt: Date.now() });
  return true;
}

/** Cron 用：抓最新一天並存快照 */
export async function captureFutures(store) {
  const snap = await fetchTaifex();
  const days = await loadHistory(store);
  const changed = JSON.stringify(days[snap.date]) !== JSON.stringify(snap.contracts);
  if (changed) await saveSnapshot(store, days, snap);
  return { date: snap.date, saved: changed, stored: Object.keys(days).length + (days[snap.date] ? 0 : 1) };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const side = (v) => (v ? { long: v[0], short: v[1], net: v[2] } : null);
const net = (c, role) => c?.[role]?.[2] ?? null;
const totalNet = (c) => {
  const xs = ["foreign", "trust", "dealer"].map((r) => net(c, r));
  return xs.every((x) => x == null) ? null : xs.reduce((a, b) => a + (b ?? 0), 0);
};
const diff = (a, b) => (a == null || b == null ? null : a - b);

/** 序列（新到舊）的連續變化天數：+N＝淨額連 N 日增加（空單減少或多單增加），-N＝連 N 日減少 */
export function changeStreak(values) {
  let s = 0;
  for (let i = 0; i + 1 < values.length; i++) {
    const d = diff(values[i], values[i + 1]);
    if (d == null || d === 0) break;
    if (s === 0) s = d > 0 ? 1 : -1;
    else if ((d > 0) === s > 0) s += s > 0 ? 1 : -1;
    else break;
  }
  return s;
}

export async function getFuturesInstitutional(env, args, store = null) {
  const want = Array.isArray(args?.contracts) && args.contracts.length
    ? [...new Set(args.contracts.map((c) => String(c).trim().toUpperCase()))]
    : DEFAULT_CONTRACTS;
  const bad = want.filter((c) => !CONTRACTS[c]);
  if (bad.length) throw new Error(`不支援的契約：${bad.join("、")}（可用 TX 大台、MTX 小台、TMF 微台）`);
  const days = Math.min(Math.max(parseInt(args?.days ?? 5, 10) || 5, 1), MAX_DAYS);

  let history = await loadHistory(store);
  let fetchError = null;
  try {
    const snap = await fetchTaifex();
    if (JSON.stringify(history[snap.date]) !== JSON.stringify(snap.contracts)) {
      try {
        await saveSnapshot(store, history, snap);
      } catch (e) {
        console.log(JSON.stringify({ futSaveError: e.message }));
      }
    }
    history = { ...history, [snap.date]: snap.contracts };
  } catch (e) {
    fetchError = e.message;
  }

  const dates = Object.keys(history).sort().reverse();
  if (!dates.length) {
    throw new Error("期貨籌碼查無資料：" + (fetchError ?? "伺服器尚無快照"));
  }
  const [latest, prev] = dates;
  const cur = history[latest];
  const before = prev ? history[prev] : null;

  const contracts = want
    .filter((code) => cur[code])
    .map((code) => {
      const c = cur[code];
      const p = before?.[code];
      const row = (role) => {
        const s = side(c[role]);
        return s ? { ...s, netChange: diff(net(c, role), net(p, role)) } : null;
      };
      return {
        contract: code,
        name: CONTRACTS[code].name,
        foreign: row("foreign"),
        trust: row("trust"),
        dealer: row("dealer"),
        totalNet: totalNet(c),
        totalNetChange: diff(totalNet(c), totalNet(p)),
      };
    });

  const txForeign = dates.map((d) => net(history[d].TX, "foreign"));
  const stored = txForeign.filter((x) => x != null);
  const txNow = txForeign[0];

  return {
    source: "臺灣期貨交易所 OpenAPI：三大法人－區分各期貨契約－依日期（未平倉餘額，盤後約 15:00 後公布）",
    unit: "口",
    dataDate: latest,
    previousDate: prev ?? null,
    ...(fetchError ? { stale: true, fetchError: `期交所抓取失敗，以下為伺服器最後一份快照：${fetchError}` } : {}),
    definitions: {
      net: "多空淨額＝多方未平倉 − 空方未平倉；負數為淨空單",
      netChange: "較前一份快照（previousDate）的淨額增減；正數＝偏多方向（淨空單減少或淨多單增加）",
      foreignTxStreak: "+N＝外資大台淨額連 N 日增加（空單回補）；-N＝連 N 日減少（空單加碼）",
    },
    contracts,
    foreignTx: txNow == null ? null : {
      net: txNow,
      netChange: diff(txNow, txForeign[1]),
      streak: changeStreak(txForeign),
      storedDays: stored.length,
      maxShortInStored: stored.length ? Math.min(...stored) : null,
      isMaxShortInStored: stored.length > 1 && txNow === Math.min(...stored),
    },
    history: dates.slice(0, days).map((d) => {
      const h = history[d];
      return {
        date: d,
        txForeignNet: net(h.TX, "foreign"),
        txTrustNet: net(h.TX, "trust"),
        txDealerNet: net(h.TX, "dealer"),
        txTotalNet: totalNet(h.TX),
        mtxForeignNet: net(h.MTX, "foreign"),
      };
    }),
    ...(prev ? {} : { note: "伺服器從今天開始保存每日快照（期交所 OpenAPI 只提供最新一天），日增減與連續天數要等下一個交易日資料進來才有。" }),
    caution: "外資台指期空單常含現貨避險與期現套利；投信淨多單多與 ETF 部位有關。不宜單獨當作多空訊號，請搭配外資現貨買賣超判讀。",
  };
}
