import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.DB_FILE = ':memory:';

const dbmod = await import('../src/db.js');
dbmod.setDb(dbmod.openDb(':memory:'));

const store = await import('../src/store.js');
const account = store.createAccount({ exchange: 'manual', name: 'OKX 测试' });

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  // type：1=部分平仓 2=全部平仓 3=强平；老数据可能没有 type
  const rows = [
    {
      instId: 'BTC-USDT-SWAP', posId: 'p1', type: '2', posSide: 'long',
      openTime: '1000', closeTime: '2000', uTime: '2000',
      openAvgPx: '100', closeAvgPx: '110', openMaxPos: '1', realizedPnl: '10',
      fee: '-0.1', fundingFee: '0',
    },
    {
      instId: 'QQQ-USDT-SWAP', posId: 'p2', type: '1', posSide: 'long',
      openTime: '2000', closeTime: '3000', uTime: '3000',
      openAvgPx: '100', closeAvgPx: '110', openMaxPos: '1.2', closeTotalPos: '0.6',
      realizedPnl: '6', fee: '-0.1', fundingFee: '0',
    },
    {
      instId: 'ETH-USDT-SWAP', posId: 'p3', type: '3', posSide: 'long',
      openTime: '3000', closeTime: '4000', uTime: '4000',
      openAvgPx: '100', closeAvgPx: '90', openMaxPos: '2', realizedPnl: '-20',
      fee: '-0.1', fundingFee: '0',
    },
    {
      instId: 'SOL-USDT-SWAP', posId: 'p4', posSide: 'long',
      openTime: '4000', closeTime: '5000', uTime: '5000',
      openAvgPx: '100', closeAvgPx: '105', openMaxPos: '1', realizedPnl: '5',
      fee: '-0.1', fundingFee: '0',
    },
  ];
  res.end(JSON.stringify({ code: '0', data: rows }));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.OKX_API_BASE = `http://127.0.0.1:${server.address().port}`;

const { okx, toTrade } = await import('../src/exchanges/okx.js?okx-partial-test');

test('OKX：部分平仓行（type=1）不生成回合', () => {
  assert.equal(toTrade({ instId: 'QQQ-USDT-SWAP', type: '1', posId: 'x', openTime: '1', closeTime: '2', openAvgPx: '1', closeAvgPx: '2' }), null);
  // 全部平仓 / 强平 / 老（无 type）照常生成
  assert.ok(toTrade({ instId: 'A-USDT-SWAP', type: '2', posId: 'x', openTime: '1', closeTime: '2', openAvgPx: '1', closeAvgPx: '2', realizedPnl: '1' }));
  assert.ok(toTrade({ instId: 'A-USDT-SWAP', type: '3', posId: 'x', openTime: '1', closeTime: '2', openAvgPx: '1', closeAvgPx: '2', realizedPnl: '1' }));
  assert.ok(toTrade({ instId: 'A-USDT-SWAP', posId: 'x', openTime: '1', closeTime: '2', openAvgPx: '1', closeAvgPx: '2', realizedPnl: '1' }));
});

test('OKX 同步：返回部分平仓行的身份，等全部平仓后再入库', async () => {
  const result = await okx.fetchTrades({
    creds: { apiKey: 'k', apiSecret: 's', passphrase: 'p' },
    fromMs: 0, toMs: 6000, cursor: null, limit: 100,
  });
  // type=1 被跳过；type=2/3 与无 type 的老行照常入库
  assert.equal(result.trades.length, 3);
  assert.deepEqual(result.partialExternalIds, ['okx:p2:2000']);
  assert.ok(result.trades.every((t) => !t.external_id.startsWith('okx:p2:')));
});

test('store：删除早产行，带复盘/标签的先归档进交易对档案', async () => {
  store.importTrades([{
    external_id: 'okx:p2:2000', symbol: 'QQQ/USDT', side: 'long', order_type: 'other',
    size: 0.6, notional: 60, entry_price: 100, exit_price: 110,
    open_time: '2026-11-25T13:22:35.094Z', close_time: '2026-11-27T13:08:26.241Z',
    pnl: 6, fee: -0.1, funding: 0, source: 'api', market: 'futures',
    note: '部分平仓时写的复盘',
  }], account.id, { upsert: true });
  store.importTrades([{
    external_id: 'okx:plain:1', symbol: 'AAA/USDT', side: 'long', order_type: 'other',
    size: 1, notional: 10, entry_price: 10, exit_price: 11,
    open_time: '2026-11-25T00:00:00.000Z', close_time: '2026-11-25T01:00:00.000Z',
    pnl: 1, fee: 0, funding: 0, source: 'api', market: 'futures',
  }], account.id, { upsert: true });

  const qqq = store.listTrades({}).find((t) => t.external_id === 'okx:p2:2000');
  assert.ok(qqq, 'QQQ 早产行应已入库');
  store.setTradeTags(qqq.id, ['突破']);
  const plain = store.listTrades({}).find((t) => t.external_id === 'okx:plain:1');
  assert.ok(plain, 'AAA 行应已入库');

  const removed = store.deleteTradesByExternalIds(account.id, ['okx:p2:2000', 'okx:plain:1', 'okx:not-exist:1']);
  assert.equal(removed, 2);
  assert.equal(store.getTrade(qqq.id), null);
  assert.equal(store.getTrade(plain.id), null);

  // 有复盘/标签的行被归档进交易对档案，没有的行不留档案
  const archive = store.getNoteByCategory('symbol', 'QQQ/USDT');
  assert.ok(archive, '应创建 QQQ 交易对档案');
  assert.match(archive.content, /迁移的部分平仓复盘/);
  assert.match(archive.content, /部分平仓时写的复盘/);
  assert.match(archive.content, /突破/);
  assert.equal(store.getNoteByCategory('symbol', 'AAA/USDT'), null);
});

test.after(() => {
  server.close();
  dbmod.closeDb();
});
