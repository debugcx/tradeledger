import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const NOW = Date.now();
const DAY = 86400_000;

// 模拟线上事故：不带 symbol 的 userTrades 恰好返回 1000 笔 USDM（BTC 552 + SOL 448），
// 同一时间窗内其实还有 ETHUSDC 448 笔被整块挤掉；另混入币本位成交（统一账户）。
const COUNTS = { BTCUSDT: 552, SOLUSDC: 448, ETHUSDC: 448, BTCUSDT_250926: 3 };
const ID_BASE = { BTCUSDT: 1_000_000, SOLUSDC: 2_000_000, ETHUSDC: 3_000_000, BTCUSDT_250926: 4_000_000 };

function rowsFor(symbol) {
  const n = COUNTS[symbol] || 0;
  return Array.from({ length: n }, (_, i) => ({
    id: ID_BASE[symbol] + i,
    symbol,
    side: i % 2 === 0 ? 'BUY' : 'SELL',
    price: '100',
    qty: '1',
    quoteQty: '100',
    commission: '0.01',
    commissionAsset: 'USDT',
    maker: i % 3 === 0,
    time: NOW - 6 * 3600_000 + i * 1000,
  }));
}

let mode = 'truncated'; // truncated：不带 symbol 返回 1000 笔；small：只返回 2 笔
let dapiMode = 'off';   // on：mock 币本位接口；off：404（模拟未开通币本位）
let seen = [];

// 统一账户下 /fapi/v1/userTrades 不带 symbol 会混入的币本位成交（必须被剔除）
const PERP_ROW = {
  symbol: 'BTCUSD_PERP',
  id: 9_000_001,
  side: 'BUY',
  price: '76555',
  qty: '1',
  quoteQty: '0',
  commission: '0.00000026',
  commissionAsset: 'BTC',
  maker: true,
  time: NOW - 5 * 3600_000,
};
// 币本位交割合约（BTCUSD_250626）也不能被当成 U 本位
const COINM_DELIVERY_ROW = {
  symbol: 'BTCUSD_250626',
  id: 9_000_002,
  side: 'SELL',
  price: '76000',
  qty: '1',
  quoteQty: '0',
  commission: '0.00000026',
  commissionAsset: 'BTC',
  maker: false,
  time: NOW - 4 * 3600_000,
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  const q = Object.fromEntries(url.searchParams);
  seen.push({ path: url.pathname, ...q });
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/fapi/v1/time') return res.end(JSON.stringify({ serverTime: Date.now() }));
  if (url.pathname === '/fapi/v1/income') {
    return res.end(JSON.stringify([
      { symbol: 'BTCUSDT', incomeType: q.incomeType, income: '-0.1', time: NOW - 1000, tranId: 1 },
      { symbol: 'ETHUSDC', incomeType: q.incomeType, income: '-0.1', time: NOW - 2000, tranId: 2 },
      { symbol: 'SOLUSDC', incomeType: q.incomeType, income: '-0.1', time: NOW - 3000, tranId: 3 },
      // U 本位季度交割合约：符号带下划线+6位日期，也必须能被发现
      { symbol: 'BTCUSDT_250926', incomeType: q.incomeType, income: '-0.1', time: NOW - 3500, tranId: 5 },
      // 统一账户的币本位收益也会出现在 fapi 账单里，不能当作 USDM 标的去拉
      { symbol: 'BTCUSD_PERP', incomeType: q.incomeType, income: '-0.0001', time: NOW - 4000, tranId: 4 },
    ]));
  }
  if (url.pathname === '/fapi/v1/userTrades') {
    if (q.symbol) return res.end(JSON.stringify(rowsFor(q.symbol)));
    if (mode === 'truncated') {
      return res.end(JSON.stringify([...rowsFor('BTCUSDT'), ...rowsFor('SOLUSDC'), PERP_ROW, COINM_DELIVERY_ROW]));
    }
    return res.end(JSON.stringify([...rowsFor('BTCUSDT').slice(0, 2), PERP_ROW, COINM_DELIVERY_ROW]));
  }
  if (dapiMode === 'on') {
    if (url.pathname === '/dapi/v1/exchangeInfo') {
      return res.end(JSON.stringify({ symbols: [{ symbol: 'BTCUSD_PERP', contractSize: '100' }] }));
    }
    if (url.pathname === '/dapi/v1/income') {
      return res.end(JSON.stringify([
        { symbol: 'BTCUSD_PERP', incomeType: q.incomeType, income: '-0.001', time: NOW - 1000, tranId: 11 },
      ]));
    }
    if (url.pathname === '/dapi/v1/userTrades') {
      const rows = Array.from({ length: 200 }, (_, i) => ({
        id: 500_000 + i,
        symbol: 'BTCUSD_PERP',
        side: i % 2 === 0 ? 'BUY' : 'SELL',
        price: '50000',
        qty: '1',
        commission: '0.001',
        commissionAsset: 'BTC',
        time: NOW - 6 * 3600_000 + i * 1000,
      }));
      return res.end(JSON.stringify(rows));
    }
  }
  res.statusCode = 404;
  res.end('{}');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
process.env.BINANCE_FAPI_BASE = base;
process.env.BINANCE_DAPI_BASE = base;
process.env.BINANCE_SAPI_BASE = base;

const { binance } = await import('../src/exchanges/binance.js?binance-usdm-symbols-test');

const creds = { apiKey: 'k', apiSecret: 's' };
const range = () => ({ fromMs: NOW - 2 * DAY, toMs: NOW });

test('U 本位：不带 symbol 恰好 1000 笔时，改为逐标的拉取，ETHUSDC 不再丢失', async () => {
  mode = 'truncated';
  dapiMode = 'off';
  seen = [];
  const r = await binance.fetchTrades({ creds, ...range(), cursor: null, limit: 5000 });
  const count = (sym) => r.fills.filter((f) => f.symbol === sym).length;
  // 552 永续；3 笔交割归一化为独立符号 BTCUSDT/250926
  assert.equal(count('BTC/USDT'), 552);
  assert.equal(count('BTCUSDT/250926'), 3);
  assert.equal(count('SOL/USDC'), 448);
  // 回归点：整块标的曾被 1000 笔上限挤掉
  assert.equal(count('ETH/USDC'), 448);
  // 先发现标的（income）再逐标的拉成交；交割合约也要能发现
  assert.ok(seen.some((s) => s.path === '/fapi/v1/income' && s.incomeType === 'COMMISSION'));
  assert.ok(seen.some((s) => s.path === '/fapi/v1/userTrades' && s.symbol === 'ETHUSDC'));
  assert.ok(seen.some((s) => s.path === '/fapi/v1/userTrades' && s.symbol === 'BTCUSDT_250926'));
  // 统一账户混入的币本位成交（永续 + 交割）不能被当成 U 本位落库
  assert.ok(!r.fills.some((f) => f.symbol.includes('PERP')), '不应出现 BTCUSD/PERP 幽灵成交');
  assert.ok(!r.fills.some((f) => f.symbol === 'BTC/USD'), '币本位交割不应混入 U 本位通道');
  assert.ok(!seen.some((s) => s.path === '/fapi/v1/userTrades' && s.symbol === 'BTCUSD_PERP'));
});

test('U 本位：未拿满 1000 笔时保持单次查询，不额外消耗 income', async () => {
  mode = 'small';
  dapiMode = 'off';
  seen = [];
  const r = await binance.fetchTrades({ creds, ...range(), cursor: null, limit: 5000 });
  assert.equal(r.fills.length, 2);
  assert.ok(!r.fills.some((f) => f.symbol.includes('PERP')));
  assert.ok(!seen.some((s) => s.path === '/fapi/v1/income'));
  assert.ok(!seen.some((s) => s.path === '/fapi/v1/userTrades' && s.symbol));
});

test('U 本位：超出批次上限时保留最新成交，游标之前的更老成交留待下一批', async () => {
  mode = 'truncated';
  dapiMode = 'off';
  seen = [];
  const r = await binance.fetchTrades({ creds, ...range(), cursor: null, limit: 300 });
  assert.equal(r.fills.length, 300);
  assert.ok(r.nextCursor, '被截断时必须给出续拉游标');
  const cursorMs = Number(String(r.nextCursor).split('|').pop());
  assert.ok(Number.isFinite(cursorMs) && cursorMs > 0);
  for (const f of r.fills) assert.ok(f.time > cursorMs, `成交 ${f.time} 应晚于游标 ${cursorMs}`);
  // 保留的是最新 300 笔：最早保留项应晚于整体最早成交
  const allOldest = Math.min(...['BTCUSDT', 'SOLUSDC', 'ETHUSDC'].map((s) => rowsFor(s)[0].time));
  assert.ok(cursorMs >= allOldest, `游标应指向被截掉的旧成交区段，实际 ${cursorMs} < ${allOldest}`);
});

test('币本位：超 cap 保留最新成交，游标之前的更老成交留待下一批', async () => {
  mode = 'small';
  dapiMode = 'on';
  seen = [];
  try {
    const r = await binance.fetchTrades({ creds, ...range(), cursor: null, limit: 150 });
    // usdm 2 笔 + coinm 截断到 148 笔（200 笔只留最新 148）
    const coinm = r.fills.filter((f) => f.symbol === 'BTC/USD');
    assert.equal(coinm.length, 148);
    assert.ok(r.nextCursor, '被截断时必须给出续拉游标');
    assert.ok(String(r.nextCursor).startsWith('1|'), '游标应指向币本位通道');
    const cursorMs = Number(String(r.nextCursor).split('|').pop());
    assert.ok(Number.isFinite(cursorMs) && cursorMs > 0);
    for (const f of coinm) assert.ok(f.time > cursorMs, `成交 ${f.time} 应晚于游标 ${cursorMs}`);
    // 保留的是最新 48 笔：最早保留项应晚于整体最早成交
    const oldest = NOW - 6 * 3600_000;
    assert.ok(cursorMs >= oldest, `游标应指向被截掉的旧成交区段，实际 ${cursorMs} < ${oldest}`);
    // 币本位口径：qty 保留「张」，面值交给配对器
    assert.ok(coinm.every((f) => Math.abs(f.qty - 1) < 1e-9 && f.contractValue === 100));
  } finally {
    dapiMode = 'off';
  }
});

test.after(() => new Promise((r) => server.close(r)));
