import { hmacHex } from '../crypto.js';
import { requestJson } from '../http-client.js';
import { num, windowsDescending, matchEpisodes, toSymbol, toCoinSymbol, parseStreamCursor, encodeStreamCursor, splitPair, quoteFee, SPOT_QUOTES, marketCache, cacheGet, cachePut } from './common.js';

const candleCache = marketCache('binance:candles');
const fillCache = marketCache('binance:fills');

/**
 * Binance USDT-M 合约只读接入。
 *
 * /fapi/v1/userTrades 返回逐笔成交；本地用 FIFO 还原成 round trip。
 * 该接口单次最多返回 1000 笔，且 startTime/endTime 跨度不能超过 7 天，
 * 因此按 7 天窗口往回翻。
 */

const BASE = process.env.BINANCE_FAPI_BASE || 'https://fapi.binance.com';
const BASE_DAPI = process.env.BINANCE_DAPI_BASE || 'https://dapi.binance.com';
const BASE_SAPI = process.env.BINANCE_SAPI_BASE || 'https://api.binance.com';
const WINDOW_MS = 7 * 86400_000;
// 现货 myTrades 的 startTime/endTime 跨度不能超过 24 小时，留 1 小时余量
const SPOT_WINDOW_MS = 23 * 3600_000;
// 深回溯用 fromId 升序翻页，每页 1000 笔
const SPOT_PAGE = 1000;
const SPOT_MAX_PAGES = 50;

// 本机时钟与币安服务器的偏差（ms）。币安要求 timestamp 不超过服务器时间 1 秒，
// 本机走快就会报 -1021；用公共接口 /fapi/v1/time 对齐，偏差每 30 分钟刷新一次。
let timeOffsetMs = null;
let timeSyncedAt = 0;

async function syncTimeOffset() {
  const t0 = Date.now();
  const res = await requestJson(`${BASE}/fapi/v1/time`, { method: 'GET', timeout: 10_000, retries: 1 });
  const rtt = Date.now() - t0;
  const server = Number(res.json?.serverTime);
  if (!Number.isFinite(server)) throw new Error('Binance 服务器时间返回异常');
  // 四舍五入：时间戳必须是整数毫秒，小数会导致币安报 -1102 malformed
  timeOffsetMs = Math.round(server - (t0 + rtt / 2));
  timeSyncedAt = Date.now();
  console.error(`[binance] 时钟偏差 ${timeOffsetMs >= 0 ? '+' : ''}${timeOffsetMs}ms，已对齐`);
  return timeOffsetMs;
}

async function call(path, creds, opts = {}) {
  return signedCall('GET', path, creds, opts);
}

async function callPost(path, creds, opts = {}) {
  return signedCall('POST', path, creds, opts);
}

async function signedCall(method, path, creds, opts = {}) {
  if (timeOffsetMs === null || Date.now() - timeSyncedAt > 30 * 60_000) {
    try { await syncTimeOffset(); } catch { timeOffsetMs = timeOffsetMs ?? 0; timeSyncedAt = Date.now(); }
  }
  const baseUrl = opts.baseUrl || BASE;
  const attempt = async () => {
    // 路径里可能已带查询串：统一拼成 path?原有参数&签名参数
    const [plainPath, existingQuery] = path.split('?');
    const query = `${existingQuery ? `${existingQuery}&` : ''}recvWindow=5000&timestamp=${Math.round(Date.now() + timeOffsetMs)}`;
    const url = `${baseUrl}${plainPath}?${query}&signature=${hmacHex(creds.apiSecret, query)}`;
    const res = await requestJson(url, {
      method,
      timeout: opts.timeout,
      retries: opts.retries,
      headers: { 'X-MBX-APIKEY': creds.apiKey },
    });
    const data = res.json;
    if (!data) throw new Error(`Binance 返回无法解析（HTTP ${res.status}）`);
    if (data.code && data.code < 0) {
      const err = new Error(`Binance ${data.code}: ${data.msg || ''}`);
      err.code = data.code;
      throw err;
    }
    return data;
  };
  try {
    return await attempt();
  } catch (err) {
    // 时钟偏差导致的 -1021：重新对齐后重试一次
    if (String(err.code) === '-1021') {
      await syncTimeOffset();
      return await attempt();
    }
    // 币安 WAF 对部分数据中心出口 IP 拦截交易历史类接口，返回 HTML 404 错误页
    if (String(err.message).includes('<!DOCTYPE')) {
      throw new Error('Binance 边缘节点拦截了该请求（当前网络出口 IP 被其风控拦截，数据中心 IP 常见）：请更换代理节点后重试，或改用未被拦截的网络出口');
    }
    throw err;
  }
}

function toFill(row) {
  const fee = ['USDT', 'BUSD', 'USDC', 'FDUSD'].includes(String(row.commissionAsset || '').toUpperCase())
    ? -Math.abs(num(row.commission))
    : 0;
  return {
    id: row.id,
    symbol: toSymbol(row.symbol),
    side: String(row.side).toUpperCase() === 'BUY' ? 'buy' : 'sell',
    price: num(row.price),
    qty: num(row.qty),
    // maker=true → 挂单（限价），false → 吃单（市价）
    orderType: row.maker === true || String(row.maker) === 'true' ? 'limit' : 'market',
    fee,
    time: Number(row.time || 0),
  };
}

/** 币本位合约面值（USD/张）：/dapi/v1/exchangeInfo 的 contractSize。 */
let coinmContracts = null;
async function loadCoinmContracts() {
  if (coinmContracts) return coinmContracts;
  const res = await requestJson(`${BASE_DAPI}/dapi/v1/exchangeInfo`, { method: 'GET', timeout: 15_000, retries: 1 });
  const map = new Map();
  for (const c of res.json?.symbols || []) {
    if (!c?.symbol) continue;
    map.set(String(c.symbol), num(c.contractSize) || 100);
  }
  coinmContracts = map;
  return map;
}

function coinmToFill(row, contractSize) {
  const price = num(row.price);
  return {
    // 与 U 本位成交的 id 可能重号，加 dapi 前缀并带合约名保证唯一
    id: `dapi:${row.symbol}:${row.id}`,
    symbol: toCoinSymbol(row.symbol),
    side: String(row.side || '').toUpperCase() === 'BUY' ? 'buy' : 'sell',
    price,
    // 反向合约保留「张」为数量单位，面值交给配对器换算盈亏与展示口径
    qty: Math.abs(num(row.qty)),
    contractValue: contractSize || 100,
    orderType: 'other',
    // 币本位手续费以结算币计价，按成交价折算成 USD；负数 = 支出
    fee: price > 0 ? -Math.abs(num(row.commission)) * price : 0,
    time: Number(row.time || 0),
  };
}

/**
 * 某时间窗内有成交的 USDM 合约名。
 *
 * /fapi/v1/userTrades 不带 symbol 时只返回至多 1000 笔、且会被活跃标的挤占
 * （实测 ETHUSDC 整个消失），所以必须先发现标的再逐个拉。
 * 用 income 的 COMMISSION / REALIZED_PNL 反推：每笔成交都会产生手续费。
 * income 单次同样限 1000 条，命中上限时把窗口对半切开递归。
 */
async function usdmSymbolsInWindow(creds, from, to) {
  const symbols = new Set();
  for (const incomeType of ['COMMISSION', 'REALIZED_PNL']) {
    const q = new URLSearchParams({
      incomeType,
      startTime: String(from),
      endTime: String(to),
      limit: '1000',
    });
    const rows = await call(`/fapi/v1/income?${q}`, creds);
    if (!Array.isArray(rows) || !rows.length) continue;
    if (rows.length >= 1000 && to - from > 60_000) {
      // 命中上限：窗口对半切开递归，避免漏掉标的
      const mid = Math.floor((from + to) / 2);
      const [a, b] = await Promise.all([
        usdmSymbolsInWindow(creds, from, mid),
        usdmSymbolsInWindow(creds, mid + 1, to),
      ]);
      for (const s of a) symbols.add(s);
      for (const s of b) symbols.add(s);
      return [...symbols];
    }
    for (const row of rows) if (row.symbol && isUsdmSymbol(row.symbol)) symbols.add(String(row.symbol));
  }
  return [...symbols];
}

/** 单标的成交；同一标的单窗超过 1000 笔时对半切窗递归，保证不丢成交。 */
async function usdmSymbolTrades(creds, symbol, from, to, depth = 0) {
  const q = new URLSearchParams({
    symbol,
    startTime: String(from),
    endTime: String(to),
    limit: '1000',
  });
  const rows = await call(`/fapi/v1/userTrades?${q}`, creds);
  if (!Array.isArray(rows) || !rows.length) return [];
  if (rows.length >= 1000 && to - from > 60_000 && depth < 6) {
    const mid = Math.floor((from + to) / 2);
    const [a, b] = await Promise.all([
      usdmSymbolTrades(creds, symbol, from, mid, depth + 1),
      usdmSymbolTrades(creds, symbol, mid + 1, to, depth + 1),
    ]);
    return a.concat(b);
  }
  return rows.filter((r) => isUsdmSymbol(r?.symbol));
}

/**
 * 单个 7 天窗口的 U 本位成交。
 *
 * 不带 symbol 的 /fapi/v1/userTrades 单次至多 1000 笔，且是「按标的切片」返回：
 * 活跃标的会把其他标的整块挤掉（实测 ETHUSDC 448 笔完全消失）。所以只在
 * 恰好拿满 1000 笔时才走「发现标的 → 逐标的拉」的补救路径；没拿满说明完整，
 * 不必多花 income 请求（该接口权重 30）。
 */
async function usdmWindowTrades(creds, from, to) {
  const q = new URLSearchParams({
    startTime: String(from),
    endTime: String(to),
    limit: '1000',
  });
  const rows = await call(`/fapi/v1/userTrades?${q}`, creds);
  const raw = Array.isArray(rows) ? rows : [];
  // 统一账户下该接口会混入币本位成交（BTCUSD_PERP），只保留 USDM 行
  const list = raw.filter((r) => isUsdmSymbol(r?.symbol));
  if (raw.length < 1000) return list;
  const symbols = await usdmSymbolsInWindow(creds, from, to).catch(() => []);
  // 标的发现失败时退回截断结果：能拿到多少算多少，别把整个窗口丢掉
  if (!symbols.length) return list;
  const all = [];
  for (const symbol of symbols) {
    const perSymbol = await usdmSymbolTrades(creds, symbol, from, to);
    for (const row of perSymbol || []) all.push(row);
  }
  return all.length ? all : list;
}

/**
 * 判断是否为 U 本位（fapi）合约名。
 *
 * - USDM 永续：纯大写字母数字（BTCUSDT/ETHUSDC/1000SHIBUSDT）；
 * - USDM 季度交割：`BTCUSDT_250926`（下划线 + 6 位日期）；
 * - 币本位：`<币对>_<合约>`，且币对以 USD 结尾（BTCUSD_PERP / BTCUSD_250626）。
 *
 * 统一账户下 /fapi/v1/userTrades 不带 symbol 会把币本位成交一起返回，必须剔除，
 * 否则会被当成 U 本位成交（数量单位是张而不是币、手续费口径也不同）。
 * 注意不能简单按「带下划线」排除：那会误杀 U 本位交割合约。
 */
function isUsdmSymbol(raw) {
  const s = String(raw || '').toUpperCase();
  if (!/^[A-Z0-9]+(_\d{6})?$/.test(s)) return false;
  const base = s.replace(/_\d{6}$/, '');
  return /(USDT|USDC|BUSD|FDUSD)$/.test(base);
}

/** U 本位批量：按 7 天窗口往回翻，命中 1000 笔上限的窗口改为逐标的拉取。 */
async function usdmTradesBatch({ creds, fromMs, toMs, cap, maxWindows }) {
  const windows = windowsDescending(fromMs, toMs, WINDOW_MS);
  const rawFills = [];
  let nextCursor = null;
  let used = 0;
  for (const w of windows) {
    if (used >= maxWindows) { nextCursor = String(w.to); break; }
    used++;
    const rows = await usdmWindowTrades(creds, w.from, w.to);
    for (const row of rows) rawFills.push(row);
    if (rawFills.length >= cap) break;
  }
  // 超出批次上限时保留「最新」的 cap 笔，游标指向保留部分最早一笔之前：
  // 被截掉的更老成交下一批会重新拉到，不会像 slice(0, cap) 那样凭空丢成交
  rawFills.sort((a, b) => Number(b.time || 0) - Number(a.time || 0));
  const kept = rawFills.slice(0, cap);
  if (rawFills.length > cap) {
    nextCursor = String(Math.min(...kept.map((r) => Number(r.time || 0))) - 1);
  }
  return { fills: kept.map(toFill), nextCursor, windowsUsed: used };
}

/**
 * 币本位批量：/dapi/v1/userTrades 必须指定 symbol，先用同窗口的 COMMISSION
 * 账单找出有成交的合约，再逐个合约拉成交；返回的成交统一折算成 USD 口径。
 * 超 cap 时保留最新成交、游标指向保留部分最早一笔之前（与 U 本位同语义），
 * 被截掉的更老成交下一批会重新拉到。
 */
async function coinmTradesBatch({ creds, fromMs, toMs, cap, maxWindows }) {
  if (cap <= 0) return { fills: [], nextCursor: null, windowsUsed: 0 };
  const windows = windowsDescending(fromMs, toMs, WINDOW_MS);
  const rawRows = [];
  let nextCursor = null;
  let used = 0;
  const contracts = await loadCoinmContracts().catch(() => new Map());
  for (const w of windows) {
    if (used >= maxWindows) { nextCursor = String(w.to); break; }
    used++;
    const q = new URLSearchParams({
      incomeType: 'COMMISSION',
      startTime: String(w.from),
      endTime: String(w.to),
      limit: '1000',
    });
    const income = await call(`/dapi/v1/income?${q}`, creds, { baseUrl: BASE_DAPI });
    // 只留币本位合约名（带下划线且币对以 USD 结尾）；纯字母数字是 U 本位（统一账户可能混入）
    const symbols = [...new Set((Array.isArray(income) ? income : [])
      .map((r) => r.symbol)
      .filter((s) => s && !isUsdmSymbol(s)))];
    for (const symbol of symbols) {
      const q2 = new URLSearchParams({
        symbol,
        startTime: String(w.from),
        endTime: String(w.to),
        limit: '1000',
      });
      const rows = await call(`/dapi/v1/userTrades?${q2}`, creds, { baseUrl: BASE_DAPI });
      for (const row of rows || []) rawRows.push(row);
    }
    if (rawRows.length >= cap) break;
  }
  rawRows.sort((a, b) => Number(b.time || 0) - Number(a.time || 0));
  const kept = rawRows.slice(0, cap).map((row) => coinmToFill(row, contracts.get(row.symbol) || 100));
  if (rawRows.length > cap) {
    nextCursor = String(Math.min(...kept.map((f) => f.time)) - 1);
  }
  return { fills: kept, nextCursor, windowsUsed: used };
}

/** 币本位标记价（把以币计价的资金费折算成 USD），30 分钟内复用。 */
const coinmPriceCache = new Map();
async function coinmMarkPrice(symbol) {
  const hit = coinmPriceCache.get(symbol);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.price;
  let price = 0;
  try {
    const res = await requestJson(`${BASE_DAPI}/dapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`);
    price = num(res.json?.markPrice);
  } catch { /* 拿不到价格就记 0，避免把资金费算错成美元 */ }
  coinmPriceCache.set(symbol, { price, at: Date.now() });
  return price;
}

export const binance = {
  id: 'binance',
  name: 'Binance',
  // 合约成交接口只保留约 6 个月；现货可用 fromId 翻到最早
  maxLookbackDays: 365,
  returnsFills: true,
  // 成交接口没有仓位历史：按「净持仓 0 → 0」聚成一个回合。
  // 来回做T时 FIFO 会把同一个仓位拆成几百条，仓位数量也会被反复加仓累加放大。
  episodeMatching: true,
  maxSpotLookbackDays: 3650,
  fields: [
    { key: 'api_key', label: 'API Key' },
    { key: 'api_secret', label: 'Secret Key' },
  ],
  tips: [
    'Binance → API 管理 → 创建 API',
    '权限只勾「允许读取」',
    '建议绑定服务器出口 IP；本地可先不限制',
  ],

  async verify(creds) {
    const data = await call('/fapi/v2/account', creds, { timeout: 12000, retries: 0 });
    return { detail: data?.totalWalletBalance || 'OK' };
  },

  async fetchTrades({ creds, fromMs, toMs, cursor, limit, windowBudget }) {
    const cap = Math.max(100, Number(limit) || 1000);
    const maxWindows = Math.max(1, Number(windowBudget) || 8);
    const state = parseStreamCursor(cursor);
    const fills = [];
    const streamErrors = [];
    let nextCursor = null;
    let used = 0;

    // 通道 0 = U 本位（fapi），通道 1 = 币本位（dapi）。单个通道失败（API Key
    // 未开通币本位权限等）只记录告警，不影响另一条通道的同步。
    for (let si = state.index; si < 2; si++) {
      const inner = si === state.index ? state.inner : null;
      const endBound = inner ? Math.min(toMs, Number(inner)) : toMs;
      let batch;
      try {
        batch = si === 0
          ? await usdmTradesBatch({ creds, fromMs, toMs: endBound, cap: cap - fills.length, maxWindows: maxWindows - used })
          : await coinmTradesBatch({ creds, fromMs, toMs: endBound, cap: cap - fills.length, maxWindows: maxWindows - used });
      } catch (err) {
        streamErrors.push(`${si === 0 ? 'U 本位' : '币本位'}：${err?.message || err}`);
        continue;
      }
      used += batch.windowsUsed;
      fills.push(...batch.fills);
      if (batch.nextCursor) { nextCursor = encodeStreamCursor(si, batch.nextCursor); break; }
      if (fills.length >= cap) {
        const oldest = Math.min(...fills.map((f) => f.time));
        nextCursor = encodeStreamCursor(si, String(oldest - 1));
        break;
      }
    }

    const trades = matchEpisodes(fills.slice(0, cap), 'binance');
    return { trades, fills: fills.slice(0, cap), nextCursor, streamErrors };
  },

  async fetchFunding({ creds, fromMs, toMs, limit }) {    const cap = Math.max(100, Number(limit) || 2000);
    const events = [];
    for (const w of windowsDescending(fromMs, toMs, WINDOW_MS)) {
      const q = new URLSearchParams({
        incomeType: 'FUNDING_FEE',
        startTime: String(w.from),
        endTime: String(w.to),
        limit: '1000',
      });
      const rows = await call(`/fapi/v1/income?${q}`, creds);
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (row.incomeType !== 'FUNDING_FEE') continue;
        events.push({
          external_id: `binance:fund:${row.tranId || `${row.symbol}:${row.time}`}`,
          symbol: toSymbol(row.symbol),
          time: new Date(Number(row.time)).toISOString(),
          amount: num(row.income),
        });
      }
      if (events.length >= cap) break;
    }

    // 币本位资金费：金额以结算币计价，按标记价折算成 USD；接口无权限时跳过。
    try {
      for (const w of windowsDescending(fromMs, toMs, WINDOW_MS)) {
        if (events.length >= cap) break;
        const q = new URLSearchParams({
          incomeType: 'FUNDING_FEE',
          startTime: String(w.from),
          endTime: String(w.to),
          limit: '1000',
        });
        const rows = await call(`/dapi/v1/income?${q}`, creds, { baseUrl: BASE_DAPI });
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (row.incomeType !== 'FUNDING_FEE' || !row.symbol) continue;
          const price = await coinmMarkPrice(row.symbol);
          events.push({
            external_id: `binance:coinfund:${row.tranId || `${row.symbol}:${row.time}`}`,
            symbol: toCoinSymbol(row.symbol),
            time: new Date(Number(row.time)).toISOString(),
            amount: num(row.income) * price,
          });
        }
      }
    } catch { /* 未开通币本位权限时不影响 U 本位资金费 */ }
    return { events: events.slice(0, cap), nextCursor: null };
  },

  async fetchTransfers({ creds, fromMs, toMs, limit }) {
    const cap = Math.max(100, Number(limit) || 2000);
    const out = [];
    // Binance 的充提接口对时间跨度有限制，按 90 天窗口拉，最多回看 20 个窗口
    const windows = windowsDescending(fromMs, toMs, 90 * 86400_000).slice(0, 20);

    const pull = async (path, kind) => {
      for (const w of windows) {
        for (let offset = 0; offset < 500 && out.length < cap; offset += 100) {
          const q = new URLSearchParams({
            startTime: String(w.from), endTime: String(w.to), limit: '100', offset: String(offset),
          });
          const rows = await call(`${path}?${q}`, creds, { baseUrl: BASE_SAPI });
          if (!Array.isArray(rows) || !rows.length) break;
          for (const row of rows) {
            const time = Number(row.completeTime || row.insertTime || row.applyTime || 0);
            if (!time) continue;
            const id = row.id || `${row.txId}:${time}`;
            out.push({
              external_id: `binance:${kind}:${id}`,
              type: kind === 'dep' ? 'deposit' : 'withdraw',
              asset: row.coin || '',
              amount: Math.abs(num(row.amount)),
              fee: Math.abs(num(row.transactionFee)),
              tx_time: new Date(time).toISOString(),
              tx_id: row.txId || '',
              chain: row.network || '',
              counterparty: row.address || '',
              note: row.status !== undefined ? `status=${row.status}` : '',
            });
          }
          if (rows.length < 100) break;
        }
        if (out.length >= cap) break;
      }
    };

    await pull('/sapi/v1/capital/deposit/hisrec', 'dep');
    await pull('/sapi/v1/capital/withdraw/history', 'wd');
    return { transfers: out.slice(0, cap), nextCursor: null };
  },

  async fetchSpotTrades({ creds, fromMs, toMs, limit, symbols }) {
    const cap = Math.max(100, Number(limit) || 2000);
    const fills = [];
    const errors = [];
    const seen = new Set();
    let pairs = (symbols || []).map((s) => String(s).replace(/[\/_-]/g, '').toUpperCase()).filter(Boolean);

    // 没有显式配置时，从当前现货余额推导常见 USDT/USDC 交易对
    if (!pairs.length) {
      try {
        const account = await call('/api/v3/account', creds, { baseUrl: BASE_SAPI });
        for (const b of account.balances || []) {
          const total = num(b.free) + num(b.locked);
          if (total <= 0 || SPOT_QUOTES.has(b.asset)) continue;
          pairs.push(`${b.asset}USDT`, `${b.asset}USDC`);
        }
      } catch { /* 拿不到余额就不猜交易对 */ }
    }

    const pushRows = (rows, pair) => {
      for (const row of rows || []) {
        const time = Number(row.time || 0);
        if (time < fromMs || time > toMs) continue;
        const key = `${pair}:${row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const symbol = toSymbol(row.symbol);
        const { base, quote } = splitPair(symbol);
        const price = num(row.price);
        const fee = quoteFee(row.commission, row.commissionAsset, base, quote, price);
        fills.push({
          id: row.id,
          symbol,
          // 现货 myTrades 没有 side 字段，用 isBuyer 判断买卖方向
          side: row.isBuyer === true || String(row.isBuyer) === 'true' ? 'buy' : 'sell',
          price,
          qty: num(row.qty),
          fee: -fee,
          time,
          orderType: row.isMaker === true || String(row.isMaker) === 'true' ? 'limit' : 'market',
        });
        if (fills.length >= cap) break;
      }
    };

    for (const pair of [...new Set(pairs)]) {
      if (fills.length >= cap) break;
      try {
        if (toMs - fromMs <= SPOT_WINDOW_MS) {
          // 单窗口足够（增量同步走这里）
          const q = new URLSearchParams({
            symbol: pair,
            startTime: String(Math.max(0, fromMs)),
            endTime: String(toMs),
            limit: '1000',
          });
          pushRows(await call(`/api/v3/myTrades?${q}`, creds, { baseUrl: BASE_SAPI }), pair);
        } else if (fromMs >= Date.now() - 3 * 86400_000) {
          // 最近几天：按 23 小时切片
          for (let end = toMs; end > fromMs && fills.length < cap; end -= SPOT_WINDOW_MS) {
            const start = Math.max(fromMs, end - SPOT_WINDOW_MS);
            const q = new URLSearchParams({
              symbol: pair,
              startTime: String(start),
              endTime: String(end),
              limit: '1000',
            });
            pushRows(await call(`/api/v3/myTrades?${q}`, creds, { baseUrl: BASE_SAPI }), pair);
          }
        } else {
          // 深回溯：fromId=0 升序翻页，不受 24 小时窗口限制
          let fromId = 0;
          for (let page = 0; page < SPOT_MAX_PAGES && fills.length < cap; page++) {
            const q = new URLSearchParams({
              symbol: pair,
              fromId: String(fromId),
              limit: String(SPOT_PAGE),
            });
            const rows = await call(`/api/v3/myTrades?${q}`, creds, { baseUrl: BASE_SAPI });
            if (!Array.isArray(rows) || !rows.length) break;
            pushRows(rows, pair);
            if (rows.length < SPOT_PAGE) break;
            const lastId = Number(rows[rows.length - 1].id || 0);
            if (!lastId || lastId <= fromId) break;
            fromId = lastId;
            if (Number(rows[rows.length - 1].time) > toMs) break;
          }
        }
      } catch (err) {
        errors.push(`${pair}: ${err?.message || err}`);
      }
    }
    if (!fills.length && errors.length) throw new Error(errors[0]);
    return { fills: fills.slice(0, cap), nextCursor: null, errors };
  },

  /**
   * 资产总览：合约钱包 / 现货 / 资金账户 / Simple Earn（活期+定期）/ 质押。
   * 币安 Launchpool、Megadrop 没有持仓查询接口，走手动台账。
   */
  async fetchAssetPositions(creds) {
    const positions = [];
    const buckets = [];
    const errors = [];
    const mark = (bucket) => { if (!buckets.includes(bucket)) buckets.push(bucket); };
    const rowsOf = (data) => Array.isArray(data)
      ? data
      : (Array.isArray(data?.rows) ? data.rows : (Array.isArray(data?.positionList) ? data.positionList : []));
    const push = (bucket, asset, amount, source, sourceRef, extra = {}) => {
      if (!asset || !Number.isFinite(amount) || amount === 0) return;
      positions.push({ bucket, asset, amount, source, source_ref: sourceRef, ...extra });
    };

    try {
      const account = await call('/fapi/v2/account', creds);
      mark('futures');
      for (const a of account.assets || []) {
        push('futures', a.asset, num(a.walletBalance), 'binance:/fapi/v2/account', '合约钱包');
      }
    } catch (err) {
      errors.push(`合约钱包：${err?.message || err}`);
    }

    try {
      const account = await call('/dapi/v1/account', creds, { baseUrl: BASE_DAPI });
      mark('futures');
      for (const a of account.assets || []) {
        push('futures', a.asset, num(a.walletBalance), 'binance:/dapi/v1/account', '币本位合约钱包');
      }
    } catch (err) {
      errors.push(`币本位合约钱包：${err?.message || err}`);
    }

    try {
      const account = await call('/api/v3/account', creds, { baseUrl: BASE_SAPI });
      mark('spot');
      for (const b of account.balances || []) {
        push('spot', b.asset, num(b.free) + num(b.locked), 'binance:/api/v3/account', '现货账户');
      }
    } catch (err) {
      errors.push(`现货账户：${err?.message || err}`);
    }

    try {
      const rows = await callPost('/sapi/v1/asset/get-funding-asset', creds, { baseUrl: BASE_SAPI });
      mark('funding');
      for (const a of Array.isArray(rows) ? rows : []) {
        push(
          'funding', a.asset,
          num(a.free) + num(a.locked) + num(a.freeze) + num(a.withdrawing),
          'binance:/sapi/v1/asset/get-funding-asset', '资金账户',
        );
      }
    } catch (err) {
      errors.push(`资金账户：${err?.message || err}`);
    }

    try {
      const data = await call('/sapi/v1/simple-earn/flexible/position?current=1&size=100', creds, { baseUrl: BASE_SAPI });
      mark('earn_flexible');
      for (const r of rowsOf(data)) {
        const amount = r.totalAmount !== undefined
          ? num(r.totalAmount)
          : num(r.flexibleAmount) + num(r.lockedAmount);
        push('earn_flexible', r.asset, amount, 'binance:/sapi/v1/simple-earn/flexible/position', 'Simple Earn 活期', { product: 'Simple Earn 活期' });
      }
    } catch (err) {
      errors.push(`Simple Earn 活期：${err?.message || err}`);
    }

    try {
      const data = await call('/sapi/v1/simple-earn/locked/position?current=1&size=100', creds, { baseUrl: BASE_SAPI });
      mark('earn_locked');
      for (const r of rowsOf(data)) {
        push('earn_locked', r.asset, num(r.amount ?? r.totalAmount), 'binance:/sapi/v1/simple-earn/locked/position', 'Simple Earn 定期', { product: r.projectName || 'Simple Earn 定期' });
      }
    } catch (err) {
      errors.push(`Simple Earn 定期：${err?.message || err}`);
    }

    try {
      // 旧 /sapi/v1/staking/position 现在仅接受 product=STAKING：
      // ON_CHAIN_DEFI / DEFI_STAKING 已迁走，作为枚举值会被当作“参数缺失”报 -1102。
      const data = await call('/sapi/v1/staking/position?product=STAKING&current=1&size=100', creds, { baseUrl: BASE_SAPI });
      mark('staking');
      for (const r of rowsOf(data)) {
        push('staking', r.asset, num(r.amount ?? r.totalAmount), 'binance:/sapi/v1/staking/position', '链上质押', { product: r.productName || 'Staking' });
      }
    } catch (err) {
      errors.push(`链上质押：${err?.message || err}`);
    }

    try {
      // 链上质押（锁仓）已迁移到 On-chain Yields 接口族；账户无持仓时返回空数组。
      // 响应字段名按官方文档可能有 amount/positionAmt 两种形态，防御性读取。
      const data = await call('/sapi/v1/onchain-yields/locked/position?current=1&size=100', creds, { baseUrl: BASE_SAPI });
      mark('staking');
      for (const r of rowsOf(data)) {
        push('staking', r.asset ?? r.productAsset, num(r.amount ?? r.positionAmt ?? r.totalAmount ?? r.locked), 'binance:/sapi/v1/onchain-yields/locked/position', '链上质押', { product: r.productName || (r.productId ? `onchain #${r.productId}` : 'On-chain Yields') });
      }
    } catch (err) {
      errors.push(`链上质押（On-chain Yields）：${err?.message || err}`);
    }

    return { positions, buckets, errors };
  },

  async fetchSpotLive(creds) {
    const account = await call('/api/v3/account', creds, { baseUrl: BASE_SAPI });
    const balances = [];
    const holdings = [];
    for (const b of account.balances || []) {
      const total = num(b.free) + num(b.locked);
      if (total <= 0) continue;
      balances.push({ asset: b.asset, total, free: num(b.free) });
      if (SPOT_QUOTES.has(b.asset)) continue;
      let symbol = `${b.asset}/USDT`;
      let price = null;
      for (const quote of ['USDT', 'USDC']) {
        try {
          const res = await requestJson(`${BASE_SAPI}/api/v3/ticker/price?symbol=${encodeURIComponent(`${b.asset}${quote}`)}`);
          if (res.json?.price) {
            symbol = `${b.asset}/${quote}`;
            price = num(res.json.price);
            break;
          }
        } catch { /* 尝试下一个计价币 */ }
      }
      holdings.push({
        symbol,
        asset: b.asset,
        quote: splitPair(symbol).quote,
        quantity: total,
        price,
        value: price === null ? null : price * total,
      });
    }
    return { balances, holdings };
  },

  async fetchLive(creds) {
    const account = await call('/fapi/v2/account', creds);
    const balances = (account.assets || [])
      .filter((a) => Math.abs(num(a.walletBalance)) > 0)
      .map((a) => ({ asset: a.asset, total: num(a.walletBalance), free: num(a.availableBalance) }));

    const positions = [];
    const rates = new Map();
    // 统一账户（Portfolio Margin）的 /fapi/v2/account 持仓不再返回
    // markPrice / unRealizedProfit（实测全为 0），实时盈亏改从 positionRisk 取。
    let usdmPositions = null;
    try {
      const rows = await call('/fapi/v2/positionRisk', creds);
      if (Array.isArray(rows)) usdmPositions = rows;
    } catch { /* 接口不可用时回退到 account.positions */ }
    for (const p of usdmPositions || account.positions || []) {
      const amt = num(p.positionAmt);
      if (!amt) continue;
      let rate = null;
      let next = null;
      if (!rates.has(p.symbol)) {
        try {
          const res = await requestJson(`${BASE}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(p.symbol)}`);
          rates.set(p.symbol, res.json || null);
        } catch {
          rates.set(p.symbol, null);
        }
      }
      const info = rates.get(p.symbol);
      if (info) {
        rate = num(info.lastFundingRate);
        next = info.nextFundingTime ? new Date(Number(info.nextFundingTime)).toISOString() : null;
      }
      positions.push({
        symbol: toSymbol(p.symbol),
        side: amt > 0 ? 'long' : 'short',
        size: Math.abs(amt),
        entry_price: num(p.entryPrice),
        mark_price: num(p.markPrice),
        unrealized: num(p.unRealizedProfit),
        funding_rate: rate,
        next_funding_time: next,
      });
    }

    // 币本位持仓：positionAmt 是张数，按合约面值/标记价折算成币数量。
    try {
      // 与 U 本位同理：优先 positionRisk（才有 markPrice/unRealizedProfit）
      let coinmRows = null;
      try {
        const rows = await call('/dapi/v1/positionRisk', creds, { baseUrl: BASE_DAPI });
        if (Array.isArray(rows)) coinmRows = rows;
      } catch { /* 回退到 account */ }
      if (!coinmRows) {
        const coinm = await call('/dapi/v1/account', creds, { baseUrl: BASE_DAPI });
        coinmRows = coinm.positions || [];
      }
      const contracts = await loadCoinmContracts().catch(() => new Map());
      for (const p of coinmRows) {
        const amt = num(p.positionAmt);
        if (!amt) continue;
        const mark = num(p.markPrice);
        const size = mark > 0 ? Math.abs(amt) * (contracts.get(p.symbol) || 100) / mark : 0;
        positions.push({
          symbol: toCoinSymbol(p.symbol),
          side: amt > 0 ? 'long' : 'short',
          size,
          entry_price: num(p.entryPrice),
          mark_price: mark,
          unrealized: num(p.unRealizedProfit),
          funding_rate: null,
          next_funding_time: null,
        });
      }
    } catch { /* 未开通币本位权限时忽略 */ }
    return { balances, positions };
  },

  // 行情 K 线（公共接口）。行 = [开盘时间, 开, 高, 低, 收, ...]，升序。
  async fetchCandles({ symbol, market = 'futures', fromMs, toMs }) {
    // 币本位合约（BTC/USD）走 /dapi，合约名形如 BTCUSD_PERP
    const coinm = market !== 'spot' && /\/USD$/i.test(String(symbol || ''));
    const instId = coinm
      ? `${String(symbol || '').split('/')[0].toUpperCase()}USD_PERP`
      : String(symbol || '').replace('/', '').toUpperCase();
    if (!instId) return { bar: '1h', candles: [], truncated: false };
    const bars = [
      ['1m', 60_000], ['3m', 180_000], ['5m', 300_000], ['15m', 900_000], ['30m', 1_800_000],
      ['1h', 3_600_000], ['2h', 7_200_000], ['4h', 14_400_000], ['6h', 21_600_000],
      ['12h', 43_200_000], ['1d', 86_400_000],
    ];
    const dur = Math.max(0, Number(toMs) - Number(fromMs));
    let bar = '1d', barMs = 86_400_000;
    for (const [name, ms] of bars) {
      if (dur / ms <= 90) { bar = name; barMs = ms; break; }
    }
    const cacheKey = `bc|${instId}|${market}|${bar}|${Math.floor(fromMs / barMs)}|${Math.floor(toMs / barMs)}`;
    const hit = cacheGet(candleCache, cacheKey);
    if (hit) return hit;

    const base = market === 'spot' ? BASE_SAPI : coinm ? BASE_DAPI : BASE;
    const path = market === 'spot' ? '/api/v3/klines' : coinm ? '/dapi/v1/klines' : '/fapi/v1/klines';
    const q = new URLSearchParams({
      symbol: instId, interval: bar, limit: '1000',
      startTime: String(Math.max(0, Number(fromMs))), endTime: String(Number(toMs)),
    });
    const res = await requestJson(`${base}${path}?${q}`, { method: 'GET' });
    if (!Array.isArray(res.json)) throw new Error(`Binance K 线返回异常（HTTP ${res.status}）`);
    const out = res.json
      .map((r) => ({ t: Number(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]) }))
      .filter((k) => k.t >= Number(fromMs) && k.t <= Number(toMs))
      .sort((a, b) => a.t - b.t);
    const result = { bar, candles: out.slice(0, 300), truncated: out.length >= 300 };
    return cachePut(candleCache, cacheKey, result);
  },

  // 某个回合的逐笔成交（需签名）
  async fetchEpisodeFills({ creds, symbol, market = 'futures', fromMs, toMs, limit }) {
    const coinm = market !== 'spot' && /\/USD$/i.test(String(symbol || ''));
    const instId = coinm
      ? `${String(symbol || '').split('/')[0].toUpperCase()}USD_PERP`
      : String(symbol || '').replace('/', '').toUpperCase();
    if (!instId) return { fills: [] };
    const cap = Math.max(50, Number(limit) || 300);
    const cacheKey = `bf|${instId}|${market}|${fromMs}|${toMs}`;
    const hit = cacheGet(fillCache, cacheKey);
    if (hit) return hit;

    const out = [];
    if (coinm) {
      // 币本位：数量/手续费都在合约与币之间换算，统一成币本位 + USD
      const contracts = await loadCoinmContracts().catch(() => new Map());
      const q = new URLSearchParams({
        symbol: instId, limit: '1000',
        startTime: String(Math.max(0, Number(fromMs))), endTime: String(Number(toMs)),
      });
      const rows = await call(`/dapi/v1/userTrades?${q}`, creds, { baseUrl: BASE_DAPI });
      for (const r of rows || []) {
        const f = coinmToFill(r, contracts.get(instId) || 100);
        out.push({ t: f.time, side: f.side, price: f.price, qty: f.qty, contractValue: f.contractValue, fee: f.fee, feeCcy: '', billId: f.id, orderType: 'other' });
      }
    } else {
      const base = market === 'spot' ? BASE_SAPI : BASE;
      const path = market === 'spot' ? '/api/v3/myTrades' : '/fapi/v1/userTrades';
      for (let page = 0; page < 3 && out.length < cap; page++) {
        const q = new URLSearchParams({
          symbol: instId, limit: '1000',
          startTime: String(Math.max(0, Number(fromMs))), endTime: String(Number(toMs)),
          ...(page && out.length ? { fromId: String(out[out.length - 1].billId + 1) } : {}),
        });
        const rows = await call(`${path}?${q}`, creds, { baseUrl: base });
        if (!Array.isArray(rows) || !rows.length) break;
        for (const r of rows) {
          const quoteFeeCcy = ['USDT', 'BUSD', 'USDC', 'FDUSD'].includes(String(r.commissionAsset || '').toUpperCase());
          const maker = r.maker === true || r.isMaker === true;
          const taker = r.maker === false || r.isMaker === false;
          out.push({
            t: Number(r.time || 0),
            side: String(r.side).toUpperCase() === 'BUY' ? 'buy' : 'sell',
            price: num(r.price), qty: num(r.qty),
            fee: quoteFeeCcy ? -Math.abs(num(r.commission)) : 0,
            feeCcy: r.commissionAsset || '', billId: r.id,
            orderType: maker ? 'limit' : taker ? 'market' : null,
          });
        }
        if (rows.length < 1000) break;
      }
    }
    out.sort((a, b) => a.t - b.t);
    const result = { fills: out.slice(0, cap) };
    return cachePut(fillCache, cacheKey, result);
  },
};
