/**
 * tw-stock-mcp — 台股即時行情遠端 MCP server（Cloudflare Workers）
 *
 * 資料來源：
 *   - 富果 Fugle MarketData API v1.0（盤中即時行情，需金鑰，有次數限制）
 *   - 臺灣證券交易所 OpenAPI（盤後資料：本益比、融資融券、當沖標的、注意／處置股；免金鑰，不吃富果額度）
 *   - 籌碼面（chips.js）：證交所 T86／櫃買中心三大法人、集保股權分散（免費官方資料，不吃富果額度）
 * 傳輸方式：MCP Streamable HTTP（無狀態，每個 POST 直接回 JSON）
 *
 * 需要的 Secrets（在 Cloudflare 後台設定，不要寫進程式碼）：
 *   FUGLE_API_KEY  富果行情 API 金鑰
 *   MCP_TOKEN      自訂的隨機字串；連接器網址為 https://<worker>/mcp/<MCP_TOKEN>
 */

const FUGLE_BASE = "https://api.fugle.tw/marketdata/v1.0/stock";
const TWSE_BASE = "https://openapi.twse.com.tw/v1";
const TWSE_CACHE_SECONDS = 600; // 證交所資料一天更新一次，快取 10 分鐘足夠
import { scanSwing } from "./scan.js";
import { validateEventsMessage, formatEventsMessage } from "./events.js";
import { validateSwingList, swingStatus } from "./swing.js";
import { WatchMonitor, validateWatchlist, kvGet, kvPut, formatWatchlistAnnouncement, runMonitorTick, watchStatus, armMonitor, setMonitorDeps, sendTelegram, taipeiParts, telegramChatIds } from "./monitor.js";
import { validatePicksMessage, formatPicksMessage } from "./picks.js";
import { getInstitutionalTrades, getInstitutionalRanking, getMajorHolders } from "./chips.js";
import { getFuturesInstitutional, captureFutures } from "./futures.js";

export { WatchMonitor };
setMonitorDeps({ getQuotes, getDailyHistory, getMinuteHistory });

const SERVER_INFO = { name: "tw-stock-mcp", version: "0.12.0" };
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INDEX_SYMBOLS = {
  IX0001: "加權指數（上市）",
  IX0043: "櫃買指數（上櫃）",
};

// ---------------------------------------------------------------------------
// 工具定義
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "get_quotes",
    description:
      "查詢台股個股或指數的即時報價（上市上櫃都支援），一次最多 10 檔。回傳開盤價、最新成交價、最高、最低、昨收、漲跌、漲跌幅、開盤跳空幅度（openGapPercent）、均價、累計成交張數（tradeVolume，單位：張）、成交金額（元）、最佳五檔、漲跌停價、距漲停／跌停 %、是否觸及漲跌停；個股另附當天的可否現沖（canDayTrade）、只能先買後賣（canBuyFirstDayTradeOnly）、平盤下可否融券、注意股（isAttention）、處置股（isDisposition）、撮合循環秒數（matchingIntervalSeconds，非 0 代表分盤撮合）。時段：盤中為即時資料；開盤前（09:00 前）或休市日查詢會回傳最近一個交易日的收盤資料，請以每檔的 isToday／date 判斷，不要把它當成今天的價格。指數代號：IX0001 加權指數、IX0043 櫃買指數（指數沒有漲跌停）。額度：每檔 1 次，個股當天第一次查詢多 1 次（漲跌停等資料快取一整天）。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 10,
          description: "股票代號陣列，例如 [\"2330\", \"2344\", \"IX0001\"]",
        },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_intraday_candles",
    description:
      "查詢單一個股或指數今日盤中的分時 K 線（上市上櫃都支援），用來判斷開盤後的走勢、量能是否放大、是否站上或跌破某價位。個股 volume 單位為「張」；指數改回傳 tradeValue（成交金額，元）。時段：開盤前或休市日會回傳最近一個交易日的分 K，請看 isToday 判斷。額度 1 次。",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "股票代號，例如 \"2330\"" },
        timeframe: {
          type: "string",
          enum: ["1", "5", "10", "15", "30", "60"],
          description: "K 線週期（分鐘），預設 5",
        },
      },
      required: ["symbol"],
    },
  },
  {
    name: "get_market_overview",
    description:
      "一次查詢大盤背景：加權指數（IX0001）與櫃買指數（IX0043）的即時點數、漲跌、漲跌幅、成交金額與資料時間。開盤前查詢回傳的是最近一個交易日收盤（看 isToday）。額度 2 次。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_daily_history",
    description:
      "查詢個股或指數最近 N 個交易日的日 K（上市上櫃都支援，最多約一年 260 日；回測可用 format：csv 取得精簡資料），新到舊排序（candles[0] 為最近一個交易日）。每天回傳開高低收、成交張數（volume，單位：張，已由股換算）、漲跌幅（changePercent），以及已算好的振幅（amplitudePercent ＝（最高 − 最低）÷ 前一日收盤），不需要自行換算。可用來計算均線、近 N 日均量、前高前低。時段：盤後約 16:30 才會更新當天資料，盤中查詢通常只到前一個交易日（看 includesToday）。額度 1 次（歷史行情另計，每分鐘 60 次）。",
    inputSchema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "股票代號，例如 \"2330\"" },
        days: {
          type: "integer",
          minimum: 1,
          maximum: 260,
          description: "要幾個交易日，預設 10，最多 260（約一年）",
        },
        format: {
          type: "string",
          enum: ["json", "csv"],
          description: "json（預設）；csv＝精簡文字（date,open,high,low,close,volume，舊到新），適合抓長期資料做回測",
        },
      },
      required: ["symbol"],
    },
  },
  {
    name: "scan_swing",
    description:
      "【波段掃描・伺服器端計算，省 token】一次掃描最多 25 檔（Cloudflare 子請求上限；股票池 50 檔請分兩批）：伺服器自己抓每檔 75 日 K，算好波段策略 v1 的指標後只回傳結果，不需要再用 get_daily_history 逐檔抓 csv。回傳 market（加權指數 IX0001 收盤、20／60 日線、filterOk 大盤濾網是否成立、與 20 日線及 60 日線的差距 %）、setups（符合拉回形態的標的，依 20 日均成交金額排序：trigger 觸發價＝最高＋1 檔、stop＝max（近 5 日最低 − 1 檔，觸發價 − 3×ATR14）、R、stopPct、qty 建議股數（總部位 × riskPct% ÷ R，且不超過 maxPosPct%）、amount、gapLimit 跳空不追價、valid 與 rejectedBy 不成立原因）、rows（每檔一行 csv：見 columns，含 o/h/l/c/v、ma10/ma20/ma60、ma60Up、atr14、turnover20e8 近 20 日均成交金額億元、low5、high75/low75、trend、liquid、pullShape）。v 單位張。includeIndex=false 可省略指數（第二批不用再算）。額度：每檔 1 次歷史行情。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "array", items: { type: "string" }, maxItems: 25, description: "股票代號陣列，最多 25 檔" },
        includeIndex: { type: "boolean", description: "是否一併計算加權指數大盤濾網，預設 true" },
        totalCapital: { type: "number", description: "股票總部位（元），用來算建議股數，預設 250000" },
        riskPct: { type: "number", description: "每筆風險佔總部位 %，預設 1" },
        maxPosPct: { type: "number", description: "單檔市值上限佔總部位 %，預設 20" },
        holdings: { type: "array", items: { type: "string" }, description: "持股代號，會在 setups 標示 holding（持股不新開倉）" },
      },
      required: ["symbols"],
    },
  },
  {
    name: "announce_market_events",
    description:
      "【重大事件推播】把今天或本週的重大事件（國際峰會與元首會談、央行會議、美國重要經濟數據、關稅與晶片出口管制、兩岸與地緣政治、重要財報與法說）推播到 Telegram。預設送全部收件者（可能包含公開頻道），所以不要放部位、股數、成本或金額（伺服器會擋）；privateOnly=true 只送個人私訊。每筆 event：title（必填）、date（YYYY-MM-DD，不是今天才需要）、when（台北時間，例「下午」「21:30」）、impact（high／medium／low）、topics（議題）、detail（用「；」分隔多件事，會自動拆行）、watch（可能影響的族群或要留意的地方，不預測結果）、source。頂層 headline 一句總結、note 補充。沒有事件就不要呼叫。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "台北日期 YYYY-MM-DD" },
        headline: { type: "string", description: "一句總結，例「今天下午川習普會，留意台海與關稅議題」" },
        events: {
          type: "array",
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              date: { type: "string" },
              when: { type: "string" },
              impact: { type: "string", enum: ["high", "medium", "low"] },
              topics: { type: "array", items: { type: "string" } },
              detail: { type: "string" },
              watch: { type: "string" },
              source: { type: "string" },
            },
            required: ["title"],
          },
        },
        note: { type: "string" },
        privateOnly: { type: "boolean", description: "只送個人私訊，預設 false（送全部收件者）" },
      },
      required: ["date", "events"],
    },
  },
  {
    name: "get_valuation",
    description:
      "【證交所 OpenAPI，僅上市股票，不吃富果額度】查詢個股最新的本益比、殖利率（%）、股價淨值比，資料為證交所最近一個交易日盤後公布（回傳 date）。虧損或無盈餘時本益比為 null。上櫃股票會回傳查無資料。一次最多 30 檔。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 30,
          description: "股票代號陣列，例如 [\"2330\", \"2317\"]",
        },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_margin_trading",
    description:
      "【證交所 OpenAPI，僅上市股票，不吃富果額度】查詢個股最近一個交易日的融資融券（單位：張）：融資買賣、餘額與增減、融資使用率、融券買賣、餘額與增減、券資比、資券互抵。用來判斷散戶槓桿與軋空潛力。只有個股資料，沒有全市場彙總。上櫃股票或非信用交易標的會回傳查無資料。一次最多 30 檔。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 30,
          description: "股票代號陣列，例如 [\"2330\", \"2344\"]",
        },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_daytrade_status",
    description:
      "【證交所 OpenAPI，僅上市股票，不吃富果額度】當沖前檢查（依證交所最新公布、通常為前一交易日盤後的名單）：個股是否為可當沖標的（canDayTrade）、是否暫停「先賣後買」（sellFirstSuspended）、是否被列為注意股（isAttention）、是否在處置期間（isDisposed，含處置原因、期間與措施，例如人工撮合、預收款券），並彙整成 warnings。上櫃股票不在證交所名單中，請改看 get_quotes 回傳的 canDayTrade／isAttention／isDisposition。一次最多 30 檔。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 30,
          description: "股票代號陣列，例如 [\"2330\", \"2344\"]",
        },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_alert_lists",
    description:
      "【證交所 OpenAPI，僅上市股票，不吃富果額度】列出證交所最新公布的全部注意股（含原因）與處置股（含處置期間與措施），用來避開被處置的標的或找出異常熱門股。不含上櫃股票。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_institutional_trades",
    description:
      "【籌碼・免費官方資料，上市上櫃皆可，不吃富果額度】查詢個股最近 N 個交易日的三大法人買賣超（單位：張）：每日外資（外資及陸資，不含外資自營商）、投信、自營商（自行＋避險）、三大法人合計，以及外資與投信的連續買賣超天數（foreignStreak／trustStreak：+N＝連 N 日買超、-N＝連 N 日賣超）與區間累計。資料為盤後公布（約 15:00–16:30），開盤前查詢最新一筆即前一交易日。一次最多 30 檔；days 1–8，預設 5。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 30, description: "股票代號陣列，例如 [\"2330\", \"8046\"]" },
        days: { type: "integer", minimum: 1, maximum: 8, description: "要幾個交易日，預設 5" },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_institutional_ranking",
    description:
      "【籌碼・免費官方資料，上市上櫃合併，不吃富果額度】最近一個已公布交易日的三大法人買賣超排行（單位：張）：外資買超／賣超、投信買超／賣超、三大法人合計買超／賣超，各取前 N 名。預設只含一般個股（排除 ETF、權證），includeEtf=true 可納入 ETF。用來寫晨報資金流向的「法人買賣超前五」與找法人大額進出的候選股。",
    inputSchema: {
      type: "object",
      properties: {
        top: { type: "integer", minimum: 1, maximum: 30, description: "每個排行取幾名，預設 10" },
        includeEtf: { type: "boolean", description: "是否納入 ETF，預設 false" },
      },
    },
  },
  {
    name: "get_major_holders",
    description:
      "【籌碼・集保股權分散，上市上櫃興櫃皆可，不吃富果額度】查詢個股最新一週的大戶持股：千張大戶（1,000 張以上）持股 % 與人數、400 張以上持股 % 與人數、50 張以下散戶持股 %、總股東人數，以及與上一週相比的變化（weekOverWeek，單位為百分點）與近幾週序列（history，新到舊）。大戶比例上升且股東人數減少＝籌碼集中。資料每週更新一次（通常為週五資料、週六前後公布），伺服器每週自行保存快照，所以週增減要從第二週起才有。一次最多 30 檔；weeks 1–12，預設 4。",
    inputSchema: {
      type: "object",
      properties: {
        symbols: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 30, description: "股票代號陣列，例如 [\"2330\", \"2344\"]" },
        weeks: { type: "integer", minimum: 1, maximum: 12, description: "history 要幾週，預設 4" },
      },
      required: ["symbols"],
    },
  },
  {
    name: "get_futures_institutional",
    description:
      "【期貨籌碼・期交所 OpenAPI，免費、不吃富果額度】三大法人台指期未平倉口數：每個契約（預設 TX 大台、MTX 小台，可加 TMF 微台）外資、投信、自營商的多方／空方／多空淨額口數（負數＝淨空單）與較前一日增減（netChange），三大法人合計淨額；foreignTx 另給外資大台淨額、日增減、連續增減天數（streak：+N＝連 N 日淨額增加／空單回補，-N＝連 N 日減少／空單加碼）、是否為伺服器紀錄中的最大淨空單；history 為近 N 日序列（新到舊）。資料為盤後約 15:00 後公布，開盤前查詢即前一交易日（看 dataDate）。期交所只提供最新一天，伺服器每天自行保存快照，所以日增減從第二個交易日起才有；期交所抓取失敗時回傳最後一份快照並標示 stale。days 1–20，預設 5。",
    inputSchema: {
      type: "object",
      properties: {
        contracts: {
          type: "array",
          items: { type: "string", enum: ["TX", "MTX", "TMF"] },
          description: "要查的契約，預設 [\"TX\", \"MTX\"]（TX 臺股期貨、MTX 小型臺指、TMF 微型臺指）",
        },
        days: { type: "integer", minimum: 1, maximum: 20, description: "history 要幾個交易日，預設 5" },
      },
    },
  },
  {
    name: "set_daytrade_watchlist",
    description:
      "【盤中監控】寫入今天的當沖監控清單（覆蓋前一份）。寫入後，伺服器會在台北時間 09:01–13:25 每數秒（依檔數自動調整，3 檔約 6 秒）查一次即時報價，條件成立時用 Telegram 通知使用者；每個條件只通知一次。最多 5 檔。每檔包含：symbol、name、prevClose（前一日收盤）、invalidBelow（失效價：現價跌到此價以下就通知失效並停止監控該檔）、entries（進場條件陣列）。每個 entry：id、label（給人看的一句話，例如「開平突破 1,270」）、when（適用開盤情境：high=跳空 +1% 以上／flat=±1% 以內／low=跳空 -1% 以下／any）、priceAbove（觸發價：現價 ≥ 此價才算成立）、holdMinutes（需連續成立幾分鐘，預設 1，建議 2–3 以減少假突破）、minVolumeRatio（選填：今日累計成交量 ÷ 近 5 日「同一時刻」的平均累計量（依實際分時量能分布，已反映開盤爆量），需 ≥ 此倍數；建議 1.3）、abandonBelow（選填：該劇本的放棄價，例如開高走低跌破某價就放棄）。另可設 noNewEntryAfter（HH:MM，預設 12:30，之後不再發進場通知）。開盤後若個股變成處置、分盤撮合或不可當沖，會自動通知失效。可附上選股條件 criteria、每檔入選理由 reason、條件檢核 checks、tier（次級觀察），會一起推播。保護條件：marketGuard（大盤／台積電跌逾 X% 暫停全部進場，預設啟用 1.5%）與每檔 peers（同業平均跌逾 X% 暫停該檔），由伺服器即時判斷並推播暫停／恢復；已進場部位不受影響、照常追蹤停損。寫入成功後會立即把今日清單推播到 Telegram（同一天重寫會標示「更新」；items 為空時推播「今日無標的」）；不想推播可設 announce=false。【空方（先賣後買）】該檔設 side:\"short\"，失效價改用 invalidAbove（漲到此價以上就失效），entry 改用 priceBelow（現價 ≤ 此價才成立）與 abandonAbove（漲破就放棄），不要傳 priceAbove／abandonBelow／invalidBelow；進場後追蹤停損 +1%、第一目標 -0.6% 與保本，逼近漲停（距漲停 ≤ 2%）會提醒立刻回補；marketGuard.risePercent（預設 1.5）＝大盤／台積電漲逾 X% 暫停做空進場；空方的 peers／peerDropPercent 代表同業平均「漲」逾 X% 暫停放空。證交所公布暫停先賣後買的上市股會被拒絕寫入；盤中變成只能先買後賣也會自動失效。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "台北日期 YYYY-MM-DD，必須是要監控的那一天" },
        noNewEntryAfter: { type: "string", description: "HH:MM，預設 12:30" },
        announce: { type: "boolean", description: "寫入後是否推播今日清單到 Telegram，預設 true" },
        criteria: { type: "array", maxItems: 10, items: { type: "string" }, description: "今天實際採用的選股條件（一條一句，含門檻數字），例如「前一日收盤 ≤ 250 元」「成交金額前 50 名」「近 5 日平均振幅 ≥ 3%」。會列在推播最上方" },
        noPickReason: { type: "string", description: "items 為空時：哪一項條件沒過、為何今天沒有標的" },
        marketGuard: {
          type: "object",
          description: "大盤保護（預設啟用：加權指數 IX0001 或台積電 2330 任一跌幅 ≥ 1.5% 就暫停所有新的進場通知，回升 0.5 個百分點後恢復）。把劇本中「大盤／台積電跌逾 X% 就不做」寫在這裡",
          properties: {
            enabled: { type: "boolean" },
            symbols: { type: "array", maxItems: 3, items: { type: "string" }, description: "預設 [\"IX0001\",\"2330\"]；櫃買指數為 IX0043" },
            dropPercent: { type: "number", description: "跌幅門檻（%），0.3–5，預設 1.5（暫停做多進場）" },
            risePercent: { type: "number", description: "漲幅門檻（%），0.3–5，預設 1.5（暫停做空進場）" },
          },
        },
        items: {
          type: "array",
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              symbol: { type: "string" },
              name: { type: "string" },
              side: { type: "string", enum: ["long", "short"], description: "long＝做多（預設）；short＝做空當沖（先賣後買）" },
              prevClose: { type: "number" },
              invalidBelow: { type: "number", description: "多方失效價：跌到此價以下就失效" },
              invalidAbove: { type: "number", description: "空方失效價：漲到此價以上就失效（side:\"short\" 才用）" },
              note: { type: "string", description: "無法自動判斷的文字條件，一句話" },
              reason: { type: "string", description: "入選理由：具體催化事件＋資料時間，一到兩句" },
              checks: { type: "array", maxItems: 8, items: { type: "string" }, description: "逐項條件檢核，每項含實際數值與 ✅／⚠️，例如「收盤 41.3 ✅」「成交金額第 18 名 ✅」「5 日均振幅 3.4% ✅」「當沖比 56% ⚠️ 超標」「注意股 ⚠️」" },
              tier: { type: "string", enum: ["main", "secondary"], description: "secondary＝有條件超標而降級的次級觀察" },
              peers: { type: "array", maxItems: 3, items: { type: "string" }, description: "同業代號（最多 3 檔），例如欣興填 [\"8046\",\"3189\"]。同業平均跌幅 ≥ peerDropPercent 時暫停這檔的進場通知。把劇本中「同業翻黑就刪除」寫在這裡" },
              peerDropPercent: { type: "number", description: "同業平均跌幅門檻（%），0.3–8，預設 2；空方為同業平均漲幅門檻" },
              entries: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    when: { type: "string", enum: ["high", "flat", "low", "any"] },
                    priceAbove: { type: "number", description: "多方觸發價：現價 ≥ 此價" },
                    priceBelow: { type: "number", description: "空方觸發價：現價 ≤ 此價（side:\"short\" 才用）" },
                    holdMinutes: { type: "integer", minimum: 1, maximum: 30 },
                    minVolumeRatio: { type: "number" },
                    abandonBelow: { type: "number", description: "多方放棄價：跌破就放棄這個劇本" },
                    abandonAbove: { type: "number", description: "空方放棄價：漲破就放棄這個劇本" },
                  },
                  required: ["when"],
                },
              },
            },
            required: ["symbol", "entries"],
          },
        },
      },
      required: ["date", "items"],
    },
  },
  {
    name: "get_daytrade_watchlist",
    description:
      "【盤中監控】查看目前的當沖監控清單與今日狀態：每個條件是監控中、已觸發（時間與價格）或已放棄，哪些標的已失效，以及已送出的通知紀錄與 Telegram 是否設定完成。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_swing_alerts",
    description:
      "【波段盤中通知】寫入今天的波段價位通知清單（覆蓋前一份，最多 12 檔、每檔 4 個 alert）。伺服器在台北 09:01–13:25 約每 60 秒查一次報價，價位成立（可設連續成立分鐘數 holdMinutes，預設 2；可設量比 minVolumeRatio＝今日累計量 ÷ 近 5 日同時刻平均累計量）就用 Telegram 通知，每個 alert 每天只通知一次。每檔：symbol、name、role（holding＝自己的持股，通知只送個人私訊、不送頻道；candidate＝候選股）、alerts。每個 alert：id、kind（entry 進場／stop 停損／target 目標／info 提醒）、label、priceAbove（現價 ≥ 此價）或 priceBelow（現價 ≤ 此價）擇一、holdMinutes、minVolumeRatio、action（一句建議動作）。不追蹤當沖的 1% 停損與平倉；波段停損以收盤為準，盤中只是提醒。開盤前寫入會預約 09:01 開始檢查。寫入後預設推播一則清單摘要（只送私訊）；announce=false 可關閉。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "台北日期 YYYY-MM-DD" },
        announce: { type: "boolean", description: "寫入後是否推播清單摘要到私訊，預設 true" },
        items: {
          type: "array",
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              symbol: { type: "string" },
              name: { type: "string" },
              role: { type: "string", enum: ["holding", "candidate"] },
              note: { type: "string" },
              alerts: {
                type: "array",
                minItems: 1,
                maxItems: 4,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    kind: { type: "string", enum: ["entry", "stop", "target", "info"] },
                    label: { type: "string" },
                    priceAbove: { type: "number" },
                    priceBelow: { type: "number" },
                    holdMinutes: { type: "integer", minimum: 1, maximum: 30 },
                    minVolumeRatio: { type: "number" },
                    action: { type: "string" },
                  },
                },
              },
            },
            required: ["symbol", "alerts"],
          },
        },
      },
      required: ["date", "items"],
    },
  },
  {
    name: "get_swing_alerts",
    description: "【波段盤中通知】查看今天的波段通知清單、各 alert 是否已通知（時間與價格）與通知紀錄。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "announce_weekly_picks",
    description:
      "【週選股推播】把週選股的內容推播到 Telegram（與當沖清單同樣的收件者，可能包含公開頻道，所以不要放部位金額、股數、成本等個人資訊）。kind 四選一：new_picks＝星期一新推薦（picks：代號、名稱、tier、thesisType、基準價、進場區間、停損、目標、horizon、settleBy、看多理由、風險、看錯條件）；daily_alerts＝每日檢查有觸發時（alerts：type 為 entry／stop／target／invalidated／nearStop，附前一日收盤與一句說明；停損或目標提前結算時附 settlement）；daily_status＝每個交易日的進度，不論有無觸發（items：代號、名稱、lastPrice、changePct、pctFromRef、entryFilled、toStopPct 距停損 %、toTargetPct 距目標 %、foreignStreak／trustStreak 連續買賣超天數、thesisStatus、settleBy、note）；weekly_review＝星期五進度與結算（items：進行中的 thesisStatus、距結算幾週，已結算的 verdict、照計畫報酬；record：累計戰績；strategyNote：策略維持／更新／待確認提案）。伺服器會檢查停損低於進場區間、目標高於進場區間。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["new_picks", "daily_alerts", "daily_status", "weekly_review"] },
        date: { type: "string", description: "台北日期 YYYY-MM-DD" },
        week: { type: "string", description: "例如 2026-W46" },
        strategyVersion: { type: "integer", description: "本週適用的策略版本號" },
        note: { type: "string", description: "一句補充，例如「市場濾網成立，本週只選一檔中大型」" },
        picks: {
          type: "array",
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              code: { type: "string" },
              name: { type: "string" },
              tier: { type: "string", enum: ["mid-large", "small-mid"] },
              thesisType: { type: "string" },
              refPrice: { type: "number" },
              entryLow: { type: "number" },
              entryHigh: { type: "number" },
              stop: { type: "number" },
              target: { type: "number" },
              horizon: { type: "string" },
              settleBy: { type: "string", description: "YYYY-MM-DD" },
              thesis: { type: "array", maxItems: 5, items: { type: "string" } },
              risks: { type: "array", maxItems: 3, items: { type: "string" } },
              invalidatedIf: { type: "string" },
            },
            required: ["code", "refPrice", "entryLow", "entryHigh", "stop", "target"],
          },
        },
        alerts: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              code: { type: "string" },
              name: { type: "string" },
              type: { type: "string", enum: ["entry", "stop", "target", "invalidated", "nearStop"] },
              close: { type: "number", description: "前一交易日收盤" },
              note: { type: "string" },
              settlement: {
                type: "object",
                properties: {
                  verdict: { type: "string", enum: ["成立", "部分成立", "失敗", "未進場"] },
                  planPnlPct: { type: "number" },
                },
              },
            },
            required: ["code", "type"],
          },
        },
        items: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              code: { type: "string" },
              name: { type: "string" },
              status: { type: "string", enum: ["open", "settled"] },
              lastPrice: { type: "number" },
              pctFromRef: { type: "number" },
              thesisStatus: { type: "string", enum: ["成立中", "動搖", "被推翻"] },
              weeksLeft: { type: "integer" },
              verdict: { type: "string", enum: ["成立", "部分成立", "失敗", "未進場"] },
              planPnlPct: { type: "number" },
              early: { type: "boolean" },
              note: { type: "string" },
              changePct: { type: "number", description: "daily_status：前一交易日漲跌 %" },
              entryFilled: { type: "boolean", description: "daily_status：是否已進場" },
              toStopPct: { type: "number", description: "daily_status：停損相對收盤 %（負數）" },
              toTargetPct: { type: "number", description: "daily_status：目標相對收盤 %" },
              foreignStreak: { type: "integer", description: "daily_status：外資連續買賣超天數（+買／-賣）" },
              trustStreak: { type: "integer", description: "daily_status：投信連續買賣超天數（+買／-賣）" },
              settleBy: { type: "string", description: "daily_status：結算日 YYYY-MM-DD" },
            },
            required: ["code"],
          },
        },
        record: {
          type: "object",
          properties: {
            success: { type: "integer" },
            partial: { type: "integer" },
            fail: { type: "integer" },
            noEntry: { type: "integer" },
            avgPnlPct: { type: "number" },
            enteredCount: { type: "integer" },
          },
        },
        strategyNote: { type: "string" },
      },
      required: ["kind", "date"],
    },
  },
];

// 需要富果金鑰的工具
const FUGLE_TOOLS = new Set(["get_quotes", "get_intraday_candles", "get_market_overview", "get_daily_history", "scan_swing"]);

// ---------------------------------------------------------------------------
// 富果 API
// ---------------------------------------------------------------------------

class FugleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function fugle(env, path, params) {
  const url = new URL(FUGLE_BASE + path);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, { headers: { "X-API-KEY": env.FUGLE_API_KEY } });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    if (res.status === 401 || res.status === 403) msg = "富果 API 金鑰無效或無權限：" + msg;
    if (res.status === 429) msg = "超過富果 API 呼叫次數限制，請稍後再試：" + msg;
    throw new FugleError(res.status, msg);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new FugleError(502, "富果回傳的不是 JSON：" + text.slice(0, 200));
  }
}

// 富果時間戳為 epoch 微秒；轉成台北時間字串
function toTaipeiTime(micros) {
  if (!micros) return null;
  const ms = Math.floor(Number(micros) / 1000);
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().replace("T", " ").slice(0, 19) + " (UTC+8)";
}

function pct(a, b) {
  if (a == null || b == null || b === 0) return null;
  return Math.round(((a - b) / b) * 10000) / 100;
}

function normalizeSymbol(s) {
  return String(s).trim().toUpperCase().replace(/\.(TW|TWO)$/, "");
}

// 今天的台北日期 "YYYY-MM-DD"
function taipeiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// 富果 Ticker（漲跌停價、可否當沖、注意／處置）：當天不會變，快取一整天
// ---------------------------------------------------------------------------

const tickerMemo = new Map(); // "日期:代號" → ticker
const TICKER_CACHE_HOST = "https://tw-stock-mcp.internal/ticker/";

async function getTicker(env, symbol) {
  const today = taipeiToday();
  const memoKey = `${today}:${symbol}`;
  if (tickerMemo.has(memoKey)) return tickerMemo.get(memoKey);

  // Cloudflare 邊緣快取（跨請求、跨 isolate）；本機測試時沒有 caches 就略過
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${TICKER_CACHE_HOST}${today}/${encodeURIComponent(symbol)}`);
  if (cache) {
    // Durable Object（盤中秒級監控）內可能不支援 Cache API；失敗就略過快取，只用記憶體快取
    const hit = await cache.match(cacheKey).catch(() => null);
    if (hit) {
      const t = await hit.json();
      tickerMemo.set(memoKey, t);
      return t;
    }
  }

  const t = await fugle(env, `/intraday/ticker/${encodeURIComponent(symbol)}`);
  // 只有拿到「今天」的 ticker 才長時間快取；開盤前可能還是前一天的資料，只快取 5 分鐘
  const isToday = t?.date === today;
  if (isToday) {
    if (tickerMemo.size > 2000) tickerMemo.clear();
    tickerMemo.set(memoKey, t);
  }
  if (cache) {
    const ttl = isToday ? 12 * 3600 : 300;
    await cache.put(cacheKey, new Response(JSON.stringify(t), {
      headers: { "content-type": "application/json", "cache-control": `max-age=${ttl}` },
    })).catch(() => null);
  }
  return t;
}

function summarizeTicker(t) {
  if (!t) return {};
  return {
    referencePrice: t.referencePrice ?? null,
    limitUpPrice: t.limitUpPrice ?? null,
    limitDownPrice: t.limitDownPrice ?? null,
    canDayTrade: t.canDayTrade ?? null, // 可買賣現沖
    canBuyFirstDayTradeOnly: t.canDayTrade == null ? null : !t.canDayTrade && t.canBuyDayTrade === true, // 只能先買後賣
    canBelowFlatShortSell: t.canBelowFlatMarginShortSell ?? null, // 平盤下得融券賣出
    isAttention: t.isAttention ?? null,
    isDisposition: t.isDisposition ?? null,
    matchingIntervalSeconds: t.matchingInterval ?? null, // 處置股常見：非 0 代表分盤撮合
    securityStatus: t.securityStatus ?? null,
  };
}

function summarizeQuote(q, t) {
  const prev = q.previousClose ?? q.referencePrice ?? null;
  const total = q.total || {};
  const last = q.lastPrice ?? q.closePrice ?? null;
  const tk = summarizeTicker(t);
  const limitUp = tk.limitUpPrice ?? null;
  const limitDown = tk.limitDownPrice ?? null;
  return {
    symbol: q.symbol,
    name: q.name ?? INDEX_SYMBOLS[q.symbol] ?? null,
    date: q.date,
    lastPrice: last,
    openPrice: q.openPrice ?? null,
    highPrice: q.highPrice ?? null,
    lowPrice: q.lowPrice ?? null,
    previousClose: prev,
    change: q.change ?? null,
    changePercent: q.changePercent ?? null,
    openGapPercent: pct(q.openPrice, prev),
    avgPrice: q.avgPrice ?? null,
    tradeVolume: total.tradeVolume ?? null, // 股票為「張」
    tradeValue: total.tradeValue ?? null,
    limitUpPrice: limitUp,
    limitDownPrice: limitDown,
    toLimitUpPercent: limitUp != null && last ? pct(limitUp, last) : null, // 距漲停還有幾 %
    toLimitDownPercent: limitDown != null && last ? pct(limitDown, last) : null, // 距跌停（負值）
    isLimitUp: Boolean(q.isLimitUpPrice || q.isLimitUpBid),
    isLimitDown: Boolean(q.isLimitDownPrice || q.isLimitDownAsk),
    ...(t
      ? {
          canDayTrade: tk.canDayTrade,
          canBuyFirstDayTradeOnly: tk.canBuyFirstDayTradeOnly,
          canBelowFlatShortSell: tk.canBelowFlatShortSell,
          isAttention: tk.isAttention,
          isDisposition: tk.isDisposition,
          matchingIntervalSeconds: tk.matchingIntervalSeconds,
          securityStatus: tk.securityStatus,
        }
      : {}),
    isTrial: Boolean(q.isTrial),
    isClose: Boolean(q.isClose),
    lastUpdated: toTaipeiTime(q.lastUpdated),
    bids: q.bids ?? undefined, // 最佳五檔買
    asks: q.asks ?? undefined, // 最佳五檔賣
  };
}

// ---------------------------------------------------------------------------
// 工具實作
// ---------------------------------------------------------------------------

async function getQuotes(env, args) {
  const symbols = Array.isArray(args?.symbols) ? args.symbols : [];
  if (symbols.length === 0) throw new Error("symbols 不可為空");
  if (symbols.length > 10) throw new Error("一次最多 10 檔");
  const results = await Promise.all(
    symbols.map(async (raw) => {
      const symbol = normalizeSymbol(raw);
      const isIndex = /^IX\d+$/.test(symbol);
      try {
        // 指數沒有漲跌停，不查 ticker；ticker 失敗不影響報價
        const [q, t] = await Promise.all([
          fugle(env, `/intraday/quote/${encodeURIComponent(symbol)}`),
          isIndex ? null : getTicker(env, symbol).catch((e) => ({ __error: e.message })),
        ]);
        const tickerError = t?.__error;
        const out = summarizeQuote(q, tickerError ? null : t);
        if (tickerError) out.tickerError = "漲跌停價暫時取不到：" + tickerError;
        return out;
      } catch (e) {
        return { symbol, error: e.message };
      }
    })
  );
  const today = taipeiToday();
  for (const q of results) {
    if (!q.error) q.isToday = q.date === today;
  }
  const stale = results.some((q) => !q.error && q.date && q.date !== today);
  return {
    source: "富果 Fugle MarketData API",
    unit: "tradeVolume 為成交張數；tradeValue 為成交金額（元）",
    ...(stale ? { note: `部分報價的 date 不是今天（${today}）：今天可能尚未開盤或休市，這些是最近一個交易日的收盤資料` } : {}),
    quotes: results,
  };
}

async function getIntradayCandles(env, args) {
  const symbol = normalizeSymbol(args?.symbol ?? "");
  if (!symbol) throw new Error("symbol 不可為空");
  const timeframe = args?.timeframe ?? "5";
  const r = await fugle(env, `/intraday/candles/${encodeURIComponent(symbol)}`, { timeframe });
  const isIndex = /^IX\d+$/.test(symbol);
  // 富果分 K：個股 volume 為「張」；指數的 volume 欄位其實是成交金額（元）
  const candles = (r.data || []).map((c) => ({
    time: c.date,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    ...(isIndex ? { tradeValue: c.volume ?? null } : { volume: c.volume ?? null }),
    average: c.average,
  }));
  const today = taipeiToday();
  return {
    source: "富果 Fugle MarketData API",
    symbol: r.symbol ?? symbol,
    date: r.date,
    isToday: r.date === today,
    timeframe: `${timeframe} 分`,
    unit: isIndex ? "tradeValue 為成交金額（元）" : "volume 為成交張數",
    count: candles.length,
    candles,
    ...(r.date && r.date !== today ? { note: `這是 ${r.date} 的資料，不是今天（${today}）；今天可能尚未開盤或休市` } : {}),
  };
}

async function getMarketOverview(env) {
  return getQuotes(env, { symbols: Object.keys(INDEX_SYMBOLS) });
}

/**
 * 監控用：取最近約 10 個日曆日的 1 分 K（不含今天），用來建立分時量能曲線。
 * 富果分 K 的 volume 上市櫃為「張」；date 為 ISO 時間（+08:00）。不是 MCP 工具。
 */
async function getMinuteHistory(env, { symbol, today }) {
  const sym = normalizeSymbol(symbol ?? "");
  if (!sym) throw new Error("symbol 不可為空");
  const end = new Date(`${today}T00:00:00+08:00`);
  const fmt = (d) => new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const r = await fugle(env, `/historical/candles/${encodeURIComponent(sym)}`, {
    from: fmt(new Date(end.getTime() - 10 * 86400 * 1000)),
    to: fmt(new Date(end.getTime() - 86400 * 1000)),
    timeframe: "1",
    fields: "volume",
  });
  return { candles: r.data || [] };
}

async function getDailyHistory(env, args) {
  const symbol = normalizeSymbol(args?.symbol ?? "");
  if (!symbol) throw new Error("symbol 不可為空");
  const days = Math.min(Math.max(parseInt(args?.days ?? 10, 10) || 10, 1), 260);
  // 多抓一些日曆日，涵蓋假日；富果歷史 K 線單次查詢區間最多一年，超過就分段查再合併
  const to = new Date(Date.now() + 8 * 3600 * 1000);
  const spanDays = Math.ceil(days * 1.55) + 20;
  const fmt = (d) => d.toISOString().slice(0, 10);
  const CHUNK = 360;
  const data = [];
  let resSymbol = null;
  for (let end = to, left = spanDays; left > 0; left -= CHUNK) {
    const len = Math.min(CHUNK, left);
    const start = new Date(end.getTime() - len * 86400 * 1000);
    const part = await fugle(env, `/historical/candles/${encodeURIComponent(symbol)}`, {
      from: fmt(start),
      to: fmt(end),
      timeframe: "D",
    });
    resSymbol ??= part.symbol;
    data.push(...(part.data || []));
    end = new Date(start.getTime() - 86400 * 1000);
  }
  const uniq = [...new Map(data.map((c) => [c.date, c])).values()];
  const r = { symbol: resSymbol, data: uniq };
  // 新到舊；多保留一天，用來算最舊那天的振幅（需要前一日收盤）
  const sorted = (r.data || []).slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const rows = sorted.slice(0, days).map((c, i) => {
    const prevClose = sorted[i + 1]?.close ?? null;
    return {
      date: c.date,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      // 富果日 K 的 volume 是「股」，統一換算成「張」（1 張 = 1,000 股）
      volume: c.volume == null ? null : Math.round(c.volume / 1000),
      changePercent: pct(c.close, prevClose),
      // 台股慣例：振幅 =（最高 − 最低）÷ 前一日收盤
      amplitudePercent:
        prevClose && c.high != null && c.low != null ? Math.round(((c.high - c.low) / prevClose) * 10000) / 100 : null,
    };
  });
  const today = taipeiToday();
  if (args?.format === "csv") {
    const lines = rows
      .slice()
      .reverse()
      .map((c) => [c.date, c.open, c.high, c.low, c.close, c.volume].join(","));
    return {
      source: "富果 Fugle MarketData API",
      symbol: r.symbol ?? symbol,
      unit: "volume 為成交張數（已由股換算）",
      order: "舊到新",
      latestDate: rows[0]?.date ?? null,
      includesToday: rows[0]?.date === today,
      days: rows.length,
      csv: "date,open,high,low,close,volume\n" + lines.join("\n"),
    };
  }
  return {
    source: "富果 Fugle MarketData API",
    symbol: r.symbol ?? symbol,
    unit: "volume 為成交張數（已由股換算）",
    order: "新到舊（candles[0] 為最近一個交易日）",
    latestDate: rows[0]?.date ?? null,
    includesToday: rows[0]?.date === today,
    days: rows.length,
    candles: rows,
  };
}

// ---------------------------------------------------------------------------
// 證交所 OpenAPI（盤後資料，免金鑰）
// ---------------------------------------------------------------------------

const twseMemo = new Map(); // 同一個 isolate 內的記憶體快取：path → { at, data }

async function twse(path) {
  const hit = twseMemo.get(path);
  if (hit && Date.now() - hit.at < TWSE_CACHE_SECONDS * 1000) return hit.data;
  let res;
  try {
    res = await fetch(TWSE_BASE + path, {
      headers: { accept: "application/json", "user-agent": "tw-stock-mcp/" + SERVER_INFO.version },
      // 讓 Cloudflare 邊緣快取證交所回應，降低對證交所的請求
      cf: { cacheTtl: TWSE_CACHE_SECONDS, cacheEverything: true },
    });
  } catch (e) {
    throw new Error(`連不到證交所 OpenAPI（${path}）：${e.message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`證交所 OpenAPI 回應 ${res.status}（${path}）：${text.slice(0, 200)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`證交所回傳的不是 JSON（${path}），可能暫時維護中：${text.slice(0, 120)}`);
  }
  if (!Array.isArray(data)) throw new Error(`證交所回傳格式不符（${path}）`);
  twseMemo.set(path, { at: Date.now(), data });
  return data;
}

// 民國日期 "1151019" 或 "115/10/19" → "2026-10-19"
function rocToIso(s) {
  if (!s) return null;
  const m = String(s).trim().match(/^(\d{2,3})\/?(\d{2})\/?(\d{2})$/);
  if (!m) return String(s);
  return `${Number(m[1]) + 1911}-${m[2]}-${m[3]}`;
}

// "1,234" / "" / "-" → 數字或 null
function num(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (s === "" || s === "-" || s === "--") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function symbolList(args, max = 30) {
  const symbols = Array.isArray(args?.symbols) ? args.symbols.map(normalizeSymbol).filter(Boolean) : [];
  if (symbols.length === 0) throw new Error("symbols 不可為空");
  if (symbols.length > max) throw new Error(`一次最多 ${max} 檔`);
  return [...new Set(symbols)];
}

function indexBy(rows, key) {
  const map = new Map();
  for (const r of rows) {
    const k = String(r?.[key] ?? "").trim();
    if (k) map.set(k, r);
  }
  return map;
}

const NOT_LISTED = "查無資料：可能不是上市股票（上櫃股票目前不支援），或證交所今天尚未公布";
const TWSE_SOURCE = "臺灣證券交易所 OpenAPI（盤後資料）";

async function getValuation(env, args) {
  const symbols = symbolList(args);
  const map = indexBy(await twse("/exchangeReport/BWIBBU_ALL"), "Code");
  return {
    source: TWSE_SOURCE,
    results: symbols.map((symbol) => {
      const r = map.get(symbol);
      if (!r) return { symbol, error: NOT_LISTED };
      return {
        symbol,
        name: r.Name,
        date: rocToIso(r.Date),
        peRatio: num(r.PEratio), // 虧損或無盈餘時為 null
        dividendYieldPercent: num(r.DividendYield),
        pbRatio: num(r.PBratio),
      };
    }),
  };
}

async function getMarginTrading(env, args) {
  const symbols = symbolList(args);
  const map = indexBy(await twse("/exchangeReport/MI_MARGN"), "股票代號");
  return {
    source: TWSE_SOURCE,
    unit: "張",
    results: symbols.map((symbol) => {
      const r = map.get(symbol);
      if (!r) return { symbol, error: NOT_LISTED + "；或該股不是信用交易標的" };
      const marginPrev = num(r["融資前日餘額"]);
      const marginNow = num(r["融資今日餘額"]);
      const shortPrev = num(r["融券前日餘額"]);
      const shortNow = num(r["融券今日餘額"]);
      const marginLimit = num(r["融資限額"]);
      return {
        symbol,
        name: r["股票名稱"],
        margin: {
          buy: num(r["融資買進"]),
          sell: num(r["融資賣出"]),
          cashRedemption: num(r["融資現金償還"]),
          previousBalance: marginPrev,
          balance: marginNow,
          change: marginNow != null && marginPrev != null ? marginNow - marginPrev : null,
          limit: marginLimit,
          utilizationPercent: marginNow != null && marginLimit ? Math.round((marginNow / marginLimit) * 10000) / 100 : null, // 融資使用率
        },
        short: {
          buy: num(r["融券買進"]),
          sell: num(r["融券賣出"]),
          stockRedemption: num(r["融券現券償還"]),
          previousBalance: shortPrev,
          balance: shortNow,
          change: shortNow != null && shortPrev != null ? shortNow - shortPrev : null,
          limit: num(r["融券限額"]),
        },
        shortToMarginRatioPercent:
          shortNow != null && marginNow ? Math.round((shortNow / marginNow) * 10000) / 100 : null, // 券資比
        offset: num(r["資券互抵"]), // 資券互抵（當沖）
        note: String(r["註記"] ?? "").trim() || null,
      };
    }),
  };
}

function cleanNotice(r) {
  return {
    symbol: String(r.Code).trim(),
    name: r.Name,
    date: rocToIso(r.Date),
    timesAnnounced: num(r.NumberOfAnnouncement),
    reason: String(r.TradingInfoForAttention ?? "").trim() || null,
    closingPrice: num(r.ClosingPrice),
    peRatio: num(r.PE),
  };
}

function cleanPunish(r) {
  return {
    symbol: String(r.Code).trim(),
    name: r.Name,
    announcedDate: rocToIso(r.Date),
    timesAnnounced: num(r.NumberOfAnnouncement),
    reason: String(r.ReasonsOfDisposition ?? "").trim() || null,
    period: String(r.DispositionPeriod ?? "").trim() || null,
    measures: String(r.DispositionMeasures ?? "").trim() || null,
    detail: String(r.Detail ?? "").trim() || null,
  };
}

// 去掉證交所用來表示「今天沒有資料」的空白列（Code 為空）
function validRows(rows) {
  return rows.filter((r) => String(r?.Code ?? "").trim() !== "");
}

async function loadAlerts() {
  const [notice, punish] = await Promise.all([
    twse("/announcement/notice"),
    twse("/announcement/punish"),
  ]);
  return { notice: validRows(notice).map(cleanNotice), punish: validRows(punish).map(cleanPunish) };
}

async function getDaytradeStatus(env, args) {
  const symbols = symbolList(args);
  const [daytradeRows, alerts] = await Promise.all([twse("/exchangeReport/TWTB4U"), loadAlerts()]);
  const daytrade = indexBy(daytradeRows, "Code");
  const listDate = rocToIso(daytradeRows[0]?.Date);
  return {
    source: TWSE_SOURCE,
    daytradeListDate: listDate,
    results: symbols.map((symbol) => {
      const d = daytrade.get(symbol);
      const notice = alerts.notice.filter((n) => n.symbol === symbol);
      const punish = alerts.punish.filter((p) => p.symbol === symbol);
      const suspension = String(d?.Suspension ?? "").trim();
      const warnings = [];
      if (!d) warnings.push("不在證交所可當沖名單（上櫃股票不在此名單，請另外確認）");
      if (suspension) warnings.push(`暫停先賣後買當沖：${suspension}`);
      if (punish.length) warnings.push("處置中：撮合方式與下單條件受限，當沖需特別小心");
      if (notice.length) warnings.push("被列為注意股");
      return {
        symbol,
        name: d?.Name ?? punish[0]?.name ?? notice[0]?.name ?? null,
        canDayTrade: Boolean(d),
        sellFirstSuspended: suspension ? suspension : false,
        isAttention: notice.length > 0,
        attention: notice,
        isDisposed: punish.length > 0,
        disposition: punish,
        warnings,
      };
    }),
  };
}

async function getAlertLists() {
  const alerts = await loadAlerts();
  return {
    source: TWSE_SOURCE,
    attentionCount: alerts.notice.length,
    attention: alerts.notice,
    dispositionCount: alerts.punish.length,
    disposition: alerts.punish,
  };
}

async function setDaytradeWatchlist(env, args) {
  if (!env.MONITOR) throw new Error("伺服器尚未設定 MONITOR（Durable Object）綁定");
  const wl = validateWatchlist(args);
  const today = taipeiParts().date;
  if (wl.date < today) throw new Error(`date ${wl.date} 已經過去（今天是 ${today}）`);
  // 空方：證交所公布暫停先賣後買的上市股不能做空當沖，直接拒絕（上櫃股不在名單，改由盤中報價判斷）
  const shortSyms = wl.items.filter((it) => it.side === "short").map((it) => it.symbol);
  let sellFirstNote;
  if (shortSyms.length) {
    try {
      const st = await getDaytradeStatus(env, { symbols: shortSyms });
      const bad = st.results.filter((r) => r.canDayTrade && r.sellFirstSuspended);
      if (bad.length) {
        throw Object.assign(new Error(`暫停先賣後買，不能放在空方清單：${bad.map((r) => `${r.symbol} ${r.name ?? ""}`.trim()).join("、")}。請移除後重寫。`), { reject: true });
      }
    } catch (e) {
      if (e.reject) throw e;
      sellFirstNote = `無法向證交所確認暫停先賣後買名單（${e.message}），已照常寫入；盤中若變成只能先買後賣會自動失效。`;
    }
  }
  const prev = await kvGet(env, "watchlist");
  await kvPut(env, "watchlist", wl);
  await kvPut(env, `state:${wl.date}`, null);
  await armMonitor(env).catch(() => null); // 盤中改清單時立即接手秒級檢查

  // 寫入後把今日清單推播到 Telegram（私訊／頻道）；同一天再次寫入會標示「更新」
  let announced = null;
  if (args?.announce !== false) {
    const isUpdate = prev?.date === wl.date;
    announced = await sendTelegram(env, formatWatchlistAnnouncement(wl, { isUpdate }));
  }
  return {
    ok: true,
    announced: announced == null ? "未推播（announce=false）" : announced.ok ? `已推播到 ${announced.sentTo} 個收件者` : `推播失敗：${announced.reason}`,
    date: wl.date,
    items: wl.items.map((it) => it.side === "short"
      ? `🔻 ${it.symbol} ${it.name}（空方）：${it.entries.length} 個條件，漲破 ${it.invalidAbove ?? "未設"} 失效`
      : `${it.symbol} ${it.name}：${it.entries.length} 個條件，失效價 ${it.invalidBelow ?? "未設"}`),
    noNewEntryAfter: wl.noNewEntryAfter,
    telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
    sellFirstCheck: sellFirstNote,
    note: "監控時段為台北 09:01–13:25，每數秒檢查一次；進場通知後會追蹤停損（多方 -1%／空方 +1%）、第一目標（多方 +0.6%／空方 -0.6%）與保本；13:15 會對未出場的標的發平倉提醒。",
  };
}

async function setSwingAlerts(env, args) {
  if (!env.MONITOR) throw new Error("伺服器尚未設定 MONITOR（Durable Object）綁定");
  const list = validateSwingList(args);
  const today = taipeiParts().date;
  if (list.date < today) throw new Error(`date ${list.date} 已經過去（今天是 ${today}）`);
  await kvPut(env, "swing", list);
  await kvPut(env, `swingstate:${list.date}`, null);
  const armed = await armMonitor(env).catch((e) => ({ armed: false, reason: e.message }));
  let announced = null;
  if (args?.announce !== false && list.items.length) {
    const lines = [`📋 今日波段價位通知（${list.date}）`];
    for (const it of list.items) {
      lines.push(`${it.role === "holding" ? "持股" : "候選"}｜${it.symbol} ${it.name}`);
      for (const a of it.alerts) lines.push(`  · ${a.label}${a.minVolumeRatio ? `（量比 ≥ ${a.minVolumeRatio}）` : ""}`);
    }
    lines.push("09:01–13:25 約每分鐘檢查；價位到了才通知，每個條件每天一次。");
    announced = await sendTelegram(env, lines.join("\n"), { privateOnly: true });
  }
  return {
    ok: true,
    date: list.date,
    items: list.items.map((it) => `${it.symbol} ${it.name}（${it.role === "holding" ? "持股" : "候選"}）：${it.alerts.map((a) => a.label).join("、")}`),
    armed,
    announced: announced == null ? "未推播" : announced.ok ? `已推播到 ${announced.sentTo} 個私訊` : `推播失敗：${announced.reason}`,
    note: "盤中約每 60 秒檢查；波段停損以收盤為準，盤中通知只是提醒。持股通知只送個人私訊。",
  };
}

async function getSwingAlerts(env) {
  if (!env.MONITOR) throw new Error("伺服器尚未設定 MONITOR（Durable Object）綁定");
  const list = await kvGet(env, "swing");
  const state = list ? await kvGet(env, `swingstate:${list.date}`) : null;
  return swingStatus(list, state);
}

async function announceWeeklyPicks(env, args) {
  const msg = validatePicksMessage(args);
  const text = formatPicksMessage(msg);
  const r = await sendTelegram(env, text);
  return {
    ok: r.ok,
    kind: msg.kind,
    announced: r.ok ? `已推播到 ${r.sentTo} 個收件者` : `推播失敗：${r.reason}`,
    preview: text,
  };
}

async function announceMarketEvents(env, args) {
  const msg = validateEventsMessage(args);
  const text = formatEventsMessage(msg);
  const r = await sendTelegram(env, text, { privateOnly: msg.privateOnly });
  return {
    ok: r.ok,
    announced: r.ok ? `已推播到 ${r.sentTo} 個收件者${msg.privateOnly ? "（只送私訊）" : ""}` : `推播失敗：${r.reason}`,
    preview: text,
  };
}

async function getDaytradeWatchlist(env) {
  if (!env.MONITOR) throw new Error("伺服器尚未設定 MONITOR（Durable Object）綁定");
  return watchStatus(env);
}

const HANDLERS = {
  get_quotes: getQuotes,
  get_intraday_candles: getIntradayCandles,
  get_market_overview: getMarketOverview,
  get_daily_history: getDailyHistory,
  scan_swing: (env, args) => scanSwing(args, (symbol, days) => getDailyHistory(env, { symbol, days })),
  get_valuation: getValuation,
  get_margin_trading: getMarginTrading,
  get_daytrade_status: getDaytradeStatus,
  get_alert_lists: getAlertLists,
  set_daytrade_watchlist: setDaytradeWatchlist,
  get_daytrade_watchlist: getDaytradeWatchlist,
  set_swing_alerts: setSwingAlerts,
  get_swing_alerts: getSwingAlerts,
  announce_weekly_picks: announceWeeklyPicks,
  announce_market_events: announceMarketEvents,
  get_institutional_trades: (env, args) => getInstitutionalTrades(env, args, chipStore(env)),
  get_institutional_ranking: (env, args) => getInstitutionalRanking(env, args, chipStore(env)),
  get_major_holders: (env, args) => getMajorHolders(env, args, chipStore(env)),
  get_futures_institutional: (env, args) => getFuturesInstitutional(env, args, chipStore(env)),
};

// 集保週快照、三大法人日資料存在 Durable Object（與盤中監控共用）；沒有綁定時每次向來源抓
function chipStore(env) {
  return env.MONITOR ? { get: (k) => kvGet(env, k), put: (k, v) => kvPut(env, k, v) } : null;
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function handleRpc(env, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "Invalid Request");
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const { id, method, params } = msg;

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "台股行情。富果 API（上市上櫃皆可，每分鐘 60 次額度）：查價、漲跌停與可否現沖用 get_quotes；大盤背景用 get_market_overview；開盤後走勢與量能用 get_intraday_candles；近 N 日量價、振幅、均線用 get_daily_history；波段策略的大盤濾網、股票池指標與拉回設定用 scan_swing（伺服器端計算，一次 25 檔，比逐檔抓 csv 省很多 token）。證交所 OpenAPI（前一交易日盤後資料，僅上市股票，不吃富果額度）：當沖前先用 get_daytrade_status 確認可否當沖、是否注意／處置；個股融資融券用 get_margin_trading；估值用 get_valuation；全部注意／處置股用 get_alert_lists。籌碼面（免費官方資料，上市上櫃皆可）：個股三大法人買賣超與連買天數用 get_institutional_trades；全市場法人買賣超排行用 get_institutional_ranking；千張大戶持股與週增減用 get_major_holders；三大法人台指期未平倉多空口數（外資淨空單）用 get_futures_institutional（期交所，盤後公布）。注意時段：開盤前或休市日，盤中工具回傳的是最近一個交易日資料，請看 isToday／date。盤中監控：set_daytrade_watchlist 寫入當日當沖條件後，伺服器每數秒自動檢查並以 Telegram 通知（含進場後的停損、第一目標與保本通知）；get_daytrade_watchlist 查看狀態；做空當沖在該檔設 side:\"short\" 並用 priceBelow／invalidAbove。波段盤中通知：set_swing_alerts 寫入持股停損／目標與候選股進場價位（約每 60 秒檢查，價位到了才用 Telegram 通知，持股只送私訊），get_swing_alerts 查看狀態。週選股推播：announce_weekly_picks（新推薦、每日檢查觸發、每日進度、週五週報）。重大事件推播：announce_market_events（峰會、央行、關稅與晶片管制、兩岸與地緣政治等，送 Telegram）。所有工具的個股成交量單位一律為「張」，成交金額為「元」；所有時間為台北時間。",
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      const handler = HANDLERS[name];
      if (!handler) return rpcError(id, -32602, `Unknown tool: ${name}`);
      if (FUGLE_TOOLS.has(name) && !env.FUGLE_API_KEY) {
        return rpcResult(id, {
          content: [{ type: "text", text: "伺服器尚未設定 FUGLE_API_KEY（請在 Cloudflare 後台新增 Secret）。" }],
          isError: true,
        });
      }
      try {
        const data = await handler(env, params?.arguments ?? {});
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
      } catch (e) {
        return rpcResult(id, { content: [{ type: "text", text: `查詢失敗：${e.message}` }], isError: true });
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized 等，不需回應
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// 以固定時間比較字串，避免 timing attack
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

// 必須與 wrangler.toml 的 crons 完全一致
const FUTURES_CRON = "40 7,10 * * 1-5";

export default {
  // Cron 每分鐘一次：只當看門狗，確保 Durable Object 的秒級 alarm 在盤中持續運作；
  // 實際檢查由 WatchMonitor.alarm() 每 N 秒執行（N 依檔數自動調整，見 checkIntervalSeconds）
  async scheduled(event, env, ctx) {
    // 盤後（台北 15:40、18:40）保存期交所三大法人期貨未平倉快照
    if (event.cron === FUTURES_CRON) {
      ctx.waitUntil(
        captureFutures(chipStore(env))
          .then((r) => console.log(JSON.stringify({ futuresCapture: r })))
          .catch((e) => console.log(JSON.stringify({ futuresCaptureError: e.message })))
      );
      return;
    }
    ctx.waitUntil(
      armMonitor(env)
        .then((r) => console.log(JSON.stringify({ monitorArm: r })))
        .catch((e) => console.log(JSON.stringify({ monitorArmError: e.message })))
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    // 記錄每個請求（不含 token），可在 Cloudflare 後台 Logs 查看
    const safePath = url.pathname.replace(/^\/(mcp|selftest|notify-test|announce-test|watch)\/[^/]+/, "/$1/***");
    console.log(JSON.stringify({ method: request.method, path: safePath, ua: request.headers.get("user-agent") }));

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, server: SERVER_INFO });
    }

    // 診斷：只回報設定是否存在，不洩漏內容
    if (url.pathname === "/status") {
      return json({
        server: SERVER_INFO,
        fugleKeySet: Boolean(env.FUGLE_API_KEY),
        mcpTokenSet: Boolean(env.MCP_TOKEN),
        mcpTokenLongEnough: Boolean(env.MCP_TOKEN && env.MCP_TOKEN.length >= 16),
        telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        telegramRecipients: telegramChatIds(env).length,
        monitorBound: Boolean(env.MONITOR),
      });
    }

    // 診斷：帶正確 token 才會實際呼叫富果一次
    // 通知測試：帶正確 token 才會送一則 Telegram 測試訊息
    const nt = url.pathname.match(/^\/notify-test\/([^/]+)\/?$/);
    if (nt) {
      if (!env.MCP_TOKEN || !safeEqual(decodeURIComponent(nt[1]), env.MCP_TOKEN)) {
        return json({ ok: false, reason: "token 不符或 MCP_TOKEN 未設定" });
      }
      const r = await sendTelegram(env, `✅ tw-stock-mcp 通知測試成功（${taipeiParts().hhmm} 台北時間）\n之後當沖監控條件成立時，會在這裡通知你。`);
      return json(r);
    }

    // 推播預覽：/announce-test/<token>?wl=<base64url(JSON)>
    // 只格式化並推播一份清單（標示「測試」），不寫入監控、不影響當日清單；不帶 wl 時重發目前儲存的清單
    const at = url.pathname.match(/^\/announce-test\/([^/]+)\/?$/);
    if (at) {
      if (!env.MCP_TOKEN || !safeEqual(decodeURIComponent(at[1]), env.MCP_TOKEN)) {
        return json({ ok: false, reason: "token 不符或 MCP_TOKEN 未設定" });
      }
      try {
        let wl;
        const raw = url.searchParams.get("wl");
        if (raw) {
          const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
          const bytes = Uint8Array.from(atob(b64 + "===".slice((b64.length + 3) % 4)), (c) => c.charCodeAt(0));
          wl = validateWatchlist(JSON.parse(new TextDecoder().decode(bytes)));
        } else {
          wl = env.MONITOR ? await kvGet(env, "watchlist") : null;
          if (!wl) return json({ ok: false, reason: "目前沒有儲存的清單，請帶 wl 參數" });
        }
        const r = await sendTelegram(env, formatWatchlistAnnouncement(wl, { test: true }));
        return json({ ...r, date: wl.date, items: wl.items.map((i) => i.symbol) });
      } catch (e) {
        return json({ ok: false, reason: `清單格式錯誤：${e.message}` });
      }
    }

    // 監控狀態：帶正確 token 才回傳
    const wt = url.pathname.match(/^\/watch\/([^/]+)\/?$/);
    if (wt) {
      if (!env.MCP_TOKEN || !safeEqual(decodeURIComponent(wt[1]), env.MCP_TOKEN)) {
        return json({ ok: false, reason: "token 不符或 MCP_TOKEN 未設定" });
      }
      if (!env.MONITOR) return json({ ok: false, reason: "MONITOR 未綁定" });
      return json(await watchStatus(env));
    }

    const st = url.pathname.match(/^\/selftest\/([^/]+)\/?$/);
    if (st) {
      if (!env.MCP_TOKEN || !safeEqual(decodeURIComponent(st[1]), env.MCP_TOKEN)) {
        return json({ ok: false, reason: "token 不符或 MCP_TOKEN 未設定" });
      }
      const out = { ok: true };
      try {
        const r = await getQuotes(env, { symbols: ["2330"] });
        const sample = r.quotes[0];
        if (sample.error) throw Object.assign(new Error(sample.error), { status: "error" });
        out.fugle = { ok: true, tickerOk: sample.limitUpPrice != null, sample };
      } catch (e) {
        out.ok = false;
        out.fugle = { ok: false, status: e.status ?? "error", message: e.message };
      }
      try {
        const v = await getValuation(env, { symbols: ["2330"] });
        out.twse = { ok: true, sample: v.results[0] };
      } catch (e) {
        out.ok = false;
        out.twse = { ok: false, message: e.message };
      }
      if (url.searchParams.get("chips") === "1") {
        for (const [k, fn] of [
          ["institutional", () => getInstitutionalTrades(env, { symbols: ["2330", "8046"], days: 2 })],
          ["majorHolders", () => getMajorHolders(env, { symbols: ["2330"], weeks: 2 }, chipStore(env))],
          ["futures", () => getFuturesInstitutional(env, { days: 2 }, chipStore(env))],
        ]) {
          try {
            const r = await fn();
            out[k] = { ok: true, sample: r.results ?? r.contracts, dataDates: r.dataDates ?? r.latestDate ?? r.dataDate, sourceErrors: r.sourceErrors ?? r.fetchError };
          } catch (e) {
            out.ok = false;
            out[k] = { ok: false, message: e.message };
          }
        }
      }
      return json(out);
    }

    // OAuth 探測一律回 404，代表這個伺服器不需要登入
    if (url.pathname.startsWith("/.well-known/")) {
      return json({ error: "Not found" }, 404);
    }

    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (!m) {
      if (request.method === "POST") {
        return json(rpcError(null, -32001, "網址錯誤：連接器網址必須是 /mcp/<MCP_TOKEN>"), 404);
      }
      return json({ error: "Not found" }, 404);
    }
    if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 16) {
      return json({ error: "Server misconfigured: MCP_TOKEN 未設定或太短（至少 16 字元）" }, 500);
    }
    if (!safeEqual(decodeURIComponent(m[1]), env.MCP_TOKEN)) {
      return json({ error: "Not found" }, 404);
    }

    if (request.method === "GET") {
      // 無狀態伺服器，不提供 SSE 串流
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST, DELETE" } });
    }
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    }

    let body;
    try {
      body = await request.json();
      const methods = (Array.isArray(body) ? body : [body]).map((b) => b?.method);
      console.log(JSON.stringify({ rpc: methods, protocol: body?.params?.protocolVersion }));
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }

    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((msg) => handleRpc(env, msg)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await handleRpc(env, body);
    return out ? json(out) : new Response(null, { status: 202 });
  },
};
