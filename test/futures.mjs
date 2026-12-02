// 期貨籌碼（get_futures_institutional）離線測試：假資料模擬期交所 OpenAPI
import { getFuturesInstitutional, captureFutures, parseTaifexFutures, normDate, changeStreak } from "../src/futures.js";

let failed = 0;
const check = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failed++; };
const throws = async (fn) => { try { await fn(); return false; } catch { return true; } };

// 12/1 期交所網頁實際數字（外資大台多 8,143／空 118,727／淨 -110,584）
function row(date, contract, item, L, S) {
  const f = (x) => x.toLocaleString("en-US");
  return {
    Date: date, ContractCode: contract, Item: item,
    "TradingVolume(Long)": "1", "TradingValue(Long)(Thousands)": "1",
    "TradingVolume(Short)": "1", "TradingValue(Short)(Thousands)": "1",
    "TradingVolume(Net)": "0", "TradingValue(Net)(Thousands)": "0",
    "OpenInterest(Long)": f(L), "ContractValueofOpenInterest(Long)(Thousands)": "1",
    "OpenInterest(Short)": f(S), "ContractValueofOpenInterest(Short)(Thousands)": "1",
    "OpenInterest(Net)": f(L - S), "ContractValueofOpenInterest(Net)(Thousands)": "1",
  };
}
const day1 = [
  row("20261201", "臺股期貨", "自營商", 2393, 6282),
  row("20261201", "臺股期貨", "投信", 109296, 2985),
  row("20261201", "臺股期貨", "外資及陸資", 8143, 118727),
  row("20261201", "小型臺指期貨", "自營商", 2720, 4191),
  row("20261201", "小型臺指期貨", "投信", 96, 121),
  row("20261201", "小型臺指期貨", "外資及陸資", 8240, 2089),
  row("20261201", "電子期貨", "外資及陸資", 100, 200),
];
// 第二天：用代號、民國日期、自營商拆成自行／避險，外資再加空 2,180 口
const day2 = [
  row("115/12/02", "TX", "自營商(自行買賣)", 1000, 3000),
  row("115/12/02", "TX", "自營商(避險)", 1393, 3282),
  row("115/12/02", "TX", "投信", 109296, 2985),
  row("115/12/02", "TX", "外資", 8143, 120907),
  row("115/12/02", "MTX", "外資", 8000, 2000),
];

let mode = "day1";
globalThis.fetch = async (url) => {
  if (!String(url).startsWith("https://openapi.taifex.com.tw/")) throw new Error("unexpected " + url);
  if (mode === "down") return new Response("<html>blocked</html>", { status: 403 });
  if (mode === "html") return new Response("<html>維護中</html>");
  return new Response("﻿" + JSON.stringify(mode === "day1" ? day1 : day2));
};

const mem = new Map();
const store = { get: async (k) => structuredClone(mem.get(k) ?? null), put: async (k, v) => void mem.set(k, structuredClone(v)) };

check("日期：西元", normDate("20261201") === "2026-12-01");
check("日期：民國", normDate("115/12/02") === "2026-12-02");
check("連續天數", changeStreak([-110000, -108000, -107000, -109000]) === -2 && changeStreak([5, 3]) === 1 && changeStreak([5]) === 0);
check("找不到大台外資 → 錯誤", await throws(() => parseTaifexFutures([row("20261201", "電子期貨", "外資", 1, 2)])));

// 第一天：沒有前值
let r = await getFuturesInstitutional({}, {}, store);
const tx = r.contracts.find((c) => c.contract === "TX");
check("資料日期", r.dataDate === "2026-12-01" && r.previousDate === null);
check("外資大台多空淨", tx.foreign.long === 8143 && tx.foreign.short === 118727 && tx.foreign.net === -110584);
check("投信、自營", tx.trust.net === 106311 && tx.dealer.net === -3889);
check("三大法人合計", tx.totalNet === -110584 + 106311 - 3889);
check("第一天沒有日增減", tx.foreign.netChange === null && r.foreignTx.netChange === null && r.note);
check("預設只回 TX、MTX", r.contracts.map((c) => c.contract).join() === "TX,MTX");
check("小台外資", r.contracts[1].foreign.net === 6151);
check("已存快照", mem.get("fut:history")?.days?.["2026-12-01"]?.TX?.foreign?.[2] === -110584);

// 第二天：Cron 先存，再查
mode = "day2";
const cap = await captureFutures(store);
check("Cron 存快照", cap.date === "2026-12-02" && cap.saved === true);
r = await getFuturesInstitutional({}, { days: 5 }, store);
const tx2 = r.contracts.find((c) => c.contract === "TX");
check("日增減", r.previousDate === "2026-12-01" && tx2.foreign.net === -112764 && tx2.foreign.netChange === -2180);
check("自營商細項加總", tx2.dealer.long === 2393 && tx2.dealer.short === 6282 && tx2.dealer.net === -3889);
check("外資連續加碼空單", r.foreignTx.streak === -1 && r.foreignTx.isMaxShortInStored === true);
check("history 新到舊", r.history.length === 2 && r.history[0].date === "2026-12-02" && r.history[1].txForeignNet === -110584);
check("有前值時沒有 note", r.note === undefined && !r.stale);

// 期交所掛掉：回最後一份快照
mode = "down";
r = await getFuturesInstitutional({}, {}, store);
check("失敗時回快照並標示 stale", r.stale === true && r.dataDate === "2026-12-02" && /HTTP 403/.test(r.fetchError));
mode = "html";
r = await getFuturesInstitutional({}, { contracts: ["TX"] }, store);
check("回傳非 JSON 也走快照", r.stale === true && r.contracts.length === 1);
check("沒有快照又抓不到 → 錯誤", await throws(() => getFuturesInstitutional({}, {}, null)));
check("不支援的契約 → 錯誤", await throws(() => getFuturesInstitutional({}, { contracts: ["XYZ"] }, store)));

console.log(failed ? `\n${failed} 項失敗` : "\n全部通過");
process.exit(failed ? 1 : 0);
