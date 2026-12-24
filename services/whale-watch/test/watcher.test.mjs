// node --test services/whale-watch/test
// Uses real mainnet blocks saved in test/fixtures (no network needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBlock } from '../lib/parse.mjs';
import { hashBase64Url } from '../lib/blake2b.mjs';
import { oauthHeader } from '../lib/x.mjs';
import * as F from '../lib/format.mjs';
import { Watcher, CONFIG } from '../watcher.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = (n) => JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', `${n}.json`), 'utf8'));

test('blake2b-256 matches the reference vectors', () => {
  assert.equal(hashBase64Url(''), 'DldRwCblQ7Loqy6wYJnaodHl30d3j3eH-qtFzfEv46g');
  assert.equal(hashBase64Url('abc'), 'vd2BPGNCOXIxce8_7phXm5SWTjuxyz5CcmLIwGjVIxk');
});

test('plain transfer: 999,745.69 KDA on chain 1 (Sep 27)', () => {
  const p = parseBlock(fixture('1-7266334'));
  const big = p.transfers.filter((t) => t.amount > 100000);
  assert.equal(big.length, 1);
  assert.equal(big[0].from, 'k:0d584a4cbbfd9a4878d816512894e65918e54fae13df39a6f520fc90caea2fb0');
  assert.equal(big[0].to.slice(0, 12), 'k:a143f45049');
  assert.equal(big[0].amount, 999745.69);
  assert.equal(big[0].dexTx, false);
});

test('cross-chain move is paired on the source chain with its real receiver', () => {
  const p = parseBlock(fixture('0-7250270'));
  const x = p.transfers.find((t) => t.amount > 1e6);
  assert.equal(x.toChain, 2);
  assert.equal(x.from, x.to); // a wallet moving its own KDA between chains
});

test('liquidity add and remove are DEX items, not wallet moves', () => {
  const add = parseBlock(fixture('2-7250297'));
  assert.equal(add.transfers.find((t) => t.amount > 500000).dexTx, true);
  const lp = add.dexTrades.find((d) => d.liquidity);
  assert.equal(lp.side, 'add');
  assert.equal(F.tokenSymbol(lp.other.token), 'kb-USDC');
  assert.ok(add.pools.has('-qXygkgY9Y_Ld50QdjBng12LIXRqki4EovuF_OJ6DmA'));
  const rem = parseBlock(fixture('2-7314870'));
  const r = rem.dexTrades.find((d) => d.liquidity);
  assert.equal(r.side, 'remove');
  assert.equal(F.tokenSymbol(r.other.token), 'BRO');
  assert.ok(Math.abs(r.kda - 501772.19) < 0.01);
});

test('gas payments are not counted as transfers', () => {
  const p = parseBlock(fixture('2-7266285'));
  assert.ok(p.transfers.every((t) => t.to !== p.miner || t.amount >= 1));
});

function tmpWatcher(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-'));
  const posts = [];
  const poster = { post: async (text, meta) => { posts.push({ text, meta }); return { ok: true, id: String(posts.length) }; } };
  const w = new Watcher({ ...CONFIG, dataDir: path.join(dir, 'd'), publicDir: path.join(dir, 'p'), labelsFile: path.join(dir, 'labels.json'), ...extra }, {
    poster, chainweb: {}, indexer: {}, now: () => Date.parse('2026-09-27T18:00:00Z'),
  });
  return { w, posts, dir };
}

test('watcher: posts the 999,746 move once, with the exchange label, under 280 characters', async () => {
  const { w, posts, dir } = tmpWatcher();
  fs.writeFileSync(path.join(dir, 'labels.json'), JSON.stringify({ accounts: { 'k:0d584a4cbbfd9a4878d816512894e65918e54fae13df39a6f520fc90caea2fb0': { name: 'Example Exchange', type: 'exchange', confidence: 'confirmed' } } }));
  w.loadLabels();
  w.state.price = 0.0108;
  w.processBlock(fixture('1-7266334'));
  w.processBlock(fixture('1-7266334')); // the same block twice must not duplicate
  assert.equal(w.feed.length, 1);
  await w.postFresh();
  assert.equal(posts.length, 1);
  const t = posts[0].text;
  assert.match(t, /999,746 \$KDA \(~\$10,797\) withdrawn from Example Exchange/);
  assert.match(t, /^🐋🐋 /m);
  assert.match(t, /\n🔸 To: unknown wallet k:a143…/);
  assert.match(t, /\nhttps:\/\/kadenascan\.com\/transactions\/[A-Za-z0-9_-]{43}$/); // alerts end with the KadenaScan tx link
  assert.equal((t.match(/https?:/g) || []).length, 1);
  assert.ok(F.weightedLength(t) <= 280);
  // exchange outflow counted
  const day = w.state.days['2026-09-27'];
  assert.ok(day.flowOut > 999000);
  await w.postFresh();
  assert.equal(posts.length, 1);
});

test('watcher: self cross-chain move and DEX liquidity are not posted as moves', async () => {
  const { w, posts } = tmpWatcher({ postMin: 1e12 });
  w.processBlock(fixture('0-7250270'));
  w.processBlock(fixture('2-7250297'));
  assert.equal(w.feed.filter((f) => f.type === 'move').length, 0);
  assert.equal(w.feed.filter((f) => f.type === 'liquidity').length, 1);
  await w.postFresh();
  assert.equal(posts.length, 0);
});

test('watcher: daily alert cap holds back extra alerts and counts them', async () => {
  const { w, posts } = tmpWatcher({ maxAlertsPerDay: 1 });
  w.processBlock(fixture('1-7266334'));
  w.processBlock(fixture('2-7266285'));
  await w.postFresh();
  assert.equal(posts.length, 1);
  assert.equal(w.day(w.now()).notPosted, 1);
});

test('watcher: old items are never posted (no posting history after downtime)', async () => {
  const { w, posts } = tmpWatcher();
  w.now = () => Date.parse('2026-10-20T08:00:00Z');
  w.processBlock(fixture('1-7266334'));
  await w.postFresh();
  assert.equal(posts.length, 0);
});

test('watcher: relay hop with the same amount is merged into the first alert', async () => {
  const { w, posts } = tmpWatcher();
  w.processBlock(fixture('1-7266334'));
  // synthesize the next hop: receiver passes the same amount on
  const first = w.feed[0];
  w.addItem({ type: 'move', id: 'hop2', time: first.time + 60000, chain: 1, toChain: 1, requestKey: 'abcdefghij', amount: first.amount, from: first.to, to: 'k:' + 'e'.repeat(64), relayOf: first.id });
  await w.postFresh();
  assert.equal(posts.length, 1);
});

test('formats: tiers, dormant line, DEX and platform posts stay short', () => {
  const labelOf = () => null;
  const ctx = { labelOf, price: 0.0107, thresholds: { big: 500000, huge: 1000000 } };
  const base = { chain: 1, toChain: 1, requestKey: 'vWiX6xDWQ7EMcM0YbgKRO1tBXEDRVnNneJkfUXkQ20g', from: 'k:' + 'a'.repeat(64), to: 'k:' + 'b'.repeat(64) };
  assert.match(F.movePost({ ...base, amount: 150000 }, ctx), /^🐋 150,000/);
  assert.match(F.movePost({ ...base, amount: 2500000 }, ctx), /^🚨🐋🐋🐋 2,500,000/);
  const dormant = F.movePost({ ...base, amount: 150000, dormantDays: 900 }, ctx);
  assert.match(dormant, /^⏰ Dormant wallet woke up: no transactions for over 2 years/);
  const woke = F.movePost({ ...base, amount: 199999.99, time: Date.parse('2026-10-23T01:08:20Z'), dormantDays: 366, lastActive: Date.parse('2025-10-22T09:00:00Z') }, ctx);
  assert.match(woke, /^⏰ Dormant wallet woke up: no transactions for over a year \(last active Oct 22, 2025\)\n🐋 200,000 \$KDA/);
  assert.ok(F.weightedLength(woke) <= 280, woke);
  const dex = F.dexPost({ chain: 2, requestKey: base.requestKey, kda: 180000, side: 'sell', other: { token: 'n_e595727b657fbbb3b8e362a05a7bb8d12865c1ff.kb-USDC', amount: 1925.4 }, trader: base.from, dex: 'Mercatus' }, ctx);
  assert.match(dex, /180,000 \$KDA \(~\$1,926\) sold on Mercatus for 1,925 kb-USDC\nAbout \$0\.011 per KDA, close to the market price/);
  const ps = F.platformPost({ kind: 'release', account: 'PS_C5_001', amount: 400000, chain: 5, requestKey: base.requestKey, remaining: 86944000 }, ctx);
  assert.match(ps, /3 of the 5 community keys/);
  for (const t of [dormant, dex, ps]) assert.ok(F.weightedLength(t) <= 280, t);
  const daily = F.dailyPost({ day: '2026-10-20', moves: 3, largest: 456638, dex: 1, flowIn: 820000, flowOut: 1100000, platform: 87344000, platformDays: 377, notPosted: 0 });
  assert.match(daily, /\n\n🏦 Exchanges, last 24h\nTotal: 820K KDA deposited · 1\.1M withdrawn\n\n🧊 Platform share: 87\.3M KDA, frozen 377 days$/);
  assert.match(daily, /^📊 Kadena whale summary · Oct 20\n\n🐋 100K\+ KDA moves: 3 \(largest 456,638\)\n💱 DEX trades and pool moves 100K\+: 1\n/);
  assert.doesNotMatch(daily, /https?:/); // summaries stay link-free ($0.015)
  const weekly = F.weeklyPost({ from: '2026-10-14', to: '2026-10-20', moves: 9, largest: 999746, conc: { w1m: 43, w100k: 404, top10: 131009517 }, prev: { w1m: 42, w100k: 407 }, flowIn: 1e6, flowOut: 2.2e6 });
  assert.equal(weekly, ['🗓 Kadena whale week · Oct 14–20', '', '🐋 100K+ KDA moves: 9 (largest 999,746)', '', '👥 Holders', '1M+ KDA: 43 wallets (+1)', '100K+ KDA: 404 wallets (−3)', 'Top 10 wallets hold 131M KDA', '', '🏦 Exchanges, this week', 'Total: 1M KDA deposited · 2.2M withdrawn', 'Net: 1.2M more KDA withdrawn than deposited'].join('\n'));
  assert.match(F.weeklyPost({ from: '2026-10-28', to: '2026-11-03', moves: 0, flowIn: 0, flowOut: 0 }), /· Oct 28–Nov 3\n/);
  // with a per-exchange breakdown the summaries name the exchanges
  const ex = [
    { display: 'Gate', in: 15000, out: 80000 },
    { display: 'Binance', in: 7000, out: 0 },
    { display: 'Bybit (likely)', in: 0, out: 400 },
    { display: 'KuCoin', in: 38, out: 0 },
  ];
  const named = F.dailyPost({ day: '2026-10-21', moves: 0, flowIn: 22038, flowOut: 80400, exchanges: ex, platform: 87344000, platformDays: 377 });
  assert.match(named, /🏦 Exchanges, last 24h\nGate: 15K KDA deposited · 80K withdrawn\nBinance: 7K KDA deposited\n\n/); // under 1,000 KDA is left out
  assert.ok(F.weightedLength(named) <= 280, named);
  const busy = F.dailyPost({ day: '2026-10-21', moves: 4, largest: 1234567, dex: 2, notPosted: 3, flowIn: 1e6, flowOut: 1e6,
    exchanges: ['Binance.US (likely)', 'Coinmetro (likely)', 'TradeOgre (likely)', 'KuCoin (likely)'].map((display) => ({ display, in: 123456, out: 654321 })), platform: 87344000, platformDays: 377 });
  assert.ok(F.weightedLength(busy) <= 280, busy);
  assert.match(F.weeklyPost({ from: '2026-10-14', to: '2026-10-20', moves: 0, flowIn: 1, flowOut: 2, exchanges: ex }), /🏦 Exchanges, this week\nGate: 15K KDA deposited · 80K withdrawn\nBinance: 7K KDA deposited\nNet: 58K more KDA withdrawn than deposited$/);
});

test('oauth header has the required fields and a stable signature', () => {
  const h = oauthHeader({ method: 'POST', url: 'https://api.x.com/2/tweets', consumerKey: 'ck', consumerSecret: 'cs', token: 'tk', tokenSecret: 'ts', nonce: 'n1', timestamp: 1700000000 });
  assert.match(h, /^OAuth oauth_consumer_key="ck", oauth_nonce="n1", oauth_signature="[^"]+", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_token="tk", oauth_version="1.0"$/);
  // independently computed with Python hmac/hashlib for the same inputs
  assert.match(h, /oauth_signature="IkqzcoSodURYDr0EVrc6NxWWJfI%3D"/);
});

test('only confirmed exchanges are named, sweeps inside one exchange are not posted', async () => {
  const { w, posts, dir } = tmpWatcher();
  const A = 'k:0d584a4cbbfd9a4878d816512894e65918e54fae13df39a6f520fc90caea2fb0';
  const B = 'k:a143f4504985' + '0'.repeat(52);
  fs.writeFileSync(path.join(dir, 'labels.json'), JSON.stringify({ accounts: {
    [A]: { name: 'Gate', type: 'exchange', confidence: 'confirmed', source: 'x' },
    'k:a143f45049850d6ae3a5e0d3dd02c0ea9b9a1f6b58c8bd29a8e8aa9cdb8d6f43': { name: 'CoinEx', type: 'exchange', confidence: 'likely', source: 'x' },
  } }));
  w.loadLabels();
  w.processBlock(fixture('1-7266334'));
  const item = w.feed[0];
  assert.equal(item.fromLabel, 'Gate');
  // pretend the receiver is the likely-CoinEx wallet
  item.to = 'k:a143f45049850d6ae3a5e0d3dd02c0ea9b9a1f6b58c8bd29a8e8aa9cdb8d6f43';
  const text = F.movePost(item, { labelOf: w.labelOf, price: 0.0108, thresholds: { big: 5e5, huge: 1e6 } });
  assert.match(text, /moved from Gate to an exchange\n🔁 Moved between two exchanges\n\n⛓ Chain 1\n/);
  assert.doesNotMatch(text, /CoinEx/);
  // a sweep between two wallets of the same exchange: kept on the page, never posted, not counted
  w.addItem({ type: 'move', id: 'sweep', time: item.time + 1000, chain: 1, toChain: 0, requestKey: 'sweepsweep', amount: 300000, from: B, to: A, internal: true });
  await w.postFresh();
  assert.equal(posts.length, 1);
  assert.equal(w.state.posted.sweep, 'internal');
  assert.equal(w.day(item.time).moves, 1);
  assert.deepEqual(w.publish() ?? null, null);
  const stats = JSON.parse(fs.readFileSync(path.join(w.cfg.publicDir, 'stats.json'), 'utf8'));
  assert.deepEqual(stats.labelledExchanges.sort(), ['Gate', 'Other exchange']);
  assert.deepEqual(stats.exchangeList, ['Gate', 'Other exchanges']);
});

test('nothing is posted when the state cannot be stored first (no double posts)', async () => {
  const { w, posts, dir } = tmpWatcher({ checkpointCmd: 'exit 3' });
  w.processBlock(fixture('1-7266334'));
  await assert.rejects(() => w.postFresh());
  assert.equal(posts.length, 0);
  const ok = tmpWatcher({ checkpointCmd: `touch ${JSON.stringify(path.join(dir, 'synced'))}` });
  ok.w.processBlock(fixture('1-7266334'));
  await ok.w.postFresh();
  assert.equal(ok.posts.length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'synced')));
});

test('label changes reach items already in the feed', () => {
  const { w, dir } = tmpWatcher();
  w.processBlock(fixture('1-7266334'));
  assert.equal(w.feed[0].fromLabel, null);
  fs.writeFileSync(path.join(dir, 'labels.json'), JSON.stringify({ accounts: { 'k:0d584a4cbbfd9a4878d816512894e65918e54fae13df39a6f520fc90caea2fb0': { name: 'Gate', type: 'exchange', confidence: 'confirmed', source: 'x' } } }));
  w.loadLabels();
  w.publish();
  const feed = JSON.parse(fs.readFileSync(path.join(w.cfg.publicDir, 'feed.json'), 'utf8'));
  assert.equal(feed.items[0].fromLabel, 'Gate');
});

test('names carry delisted / closed and likely tags', () => {
  assert.equal(F.displayName({ name: 'Binance', status: 'delisted', confidence: 'likely' }), 'Binance (delisted, likely)');
  assert.equal(F.displayName({ name: 'Gate', confidence: 'confirmed' }), 'Gate');
  assert.equal(F.displayName({ name: 'TradeOgre', status: 'closed', confidence: 'confirmed' }), 'TradeOgre (closed)');
  const labels = JSON.parse(fs.readFileSync(new URL('../labels.json', import.meta.url), 'utf8')).accounts;
  const ex = Object.values(labels).filter((l) => l.type === 'exchange');
  assert.deepEqual([...new Set(ex.filter((l) => l.confidence === 'confirmed').map((l) => l.name))].sort(), ['CoinEx', 'Gate']);
  for (const n of ['Binance.US', 'KuCoin', 'Binance', 'Bybit', 'Coinmetro']) assert.ok(ex.filter((l) => l.name === n).every((l) => l.status === 'delisted'), n);
  for (const n of ['CoinEx', 'TradeOgre']) assert.ok(ex.filter((l) => l.name === n).every((l) => l.status === 'closed'), n);
});

test('watcher: DEX and pool alerts post with the real KDA amount and one cashtag', async () => {
  const { w, posts } = tmpWatcher();
  w.processBlock(fixture('2-7314870')); // 501,772 KDA taken out of the Mercatus KDA/BRO pool
  const lp = w.feed.find((f) => f.type === 'liquidity');
  assert.ok(lp, 'liquidity item');
  w.now = () => lp.time + 60000;
  w.fresh = [...w.feed];
  // a DEX sale stored the way the watcher stores it (amount, not kda)
  w.addItem({ type: 'dex', id: 'sale1', time: lp.time, chain: 2, height: 1, requestKey: 'pNCPDjedezU3_wwfpw2fwZHUY3tnAnAAAAAAAAAAAAA', amount: 475868, side: 'sell', other: { token: 'n_e595727b657fbbb3b8e362a05a7bb8d12865c1ff.kb-USDC', amount: 3307.39 }, trader: 'k:' + 'c'.repeat(64), dex: 'Mercatus' });
  await w.postFresh();
  const texts = posts.map((p) => p.text);
  const pool = texts.find((t) => /pool/.test(t)), sale = texts.find((t) => /sold on/.test(t));
  assert.match(pool, /501,772 \$KDA .*taken out of the Mercatus KDA\/BRO pool\nLiquidity removed, not a sale/);
  assert.match(sale, /^💱 475,868 \$KDA( \(~\$[\d,]+\))? sold on Mercatus for 3,307 kb-USDC/);
  for (const t of texts) assert.equal(F.postProblem(t), null, t);
});

test('postProblem catches what X rejects', () => {
  assert.equal(F.postProblem('💱 NaN $KDA (~$NaN) sold'), 'broken value in text');
  assert.equal(F.postProblem('$KDA and $BRO'), 'more than one cashtag');
  assert.equal(F.postProblem('🐋 100,000 $KDA (~$1,060) moved'), null);
});

test('alerts explain themselves in one plain line', () => {
  const gate = { name: 'Gate', type: 'exchange', confidence: 'confirmed' };
  const bin = { name: 'Binance', type: 'exchange', confidence: 'likely', status: 'delisted' };
  const cx = { name: 'CoinEx', type: 'exchange', confidence: 'likely', status: 'closed' };
  const A = 'k:' + '1'.repeat(64), B = 'k:' + '2'.repeat(64), G = 'k:' + '3'.repeat(64), N = 'k:' + '4'.repeat(64), C = 'k:' + '5'.repeat(64);
  const labels = { [G]: gate, [N]: bin, [C]: cx };
  const ctx = { labelOf: (a) => labels[a] || null, price: 0.0106, thresholds: { big: 500000, huge: 1000000 } };
  const base = { chain: 1, toChain: 1, requestKey: 'vWiX6xDWQ7EMcM0YbgKRO1tBXEDRVnNneJkfUXkQ20g', time: Date.parse('2026-10-23T01:00:00Z') };
  const dep = F.movePost({ ...base, amount: 250000, from: A, to: G }, ctx);
  assert.match(dep, /deposited to Gate\n📥 Exchange deposit: KDA sent to an exchange can be sold there/);
  assert.match(F.movePost({ ...base, amount: 250000, from: G, to: A }, ctx), /withdrawn from Gate\n📤 Exchange withdrawal/);
  assert.match(F.movePost({ ...base, amount: 250000, from: A, to: N }, ctx), /\n📥 Sent to an exchange that no longer trades KDA/);
  const leave = F.movePost({ ...base, amount: 250000, from: C, to: A }, ctx);
  assert.match(leave, /withdrawn from an exchange\n📤 Leaving an exchange that no longer trades KDA\n\n🔹 From: Other exchange\n/);
  assert.doesNotMatch(leave, /CoinEx|closed|likely/);
  assert.match(F.movePost({ ...base, amount: 250000, from: N, to: C }, ctx), /moved between two exchanges/);
  assert.match(F.movePost({ ...base, amount: 2e6, from: A, to: B, newWhale: 1.2e6 }, ctx), /🆕 New whale: the receiver now holds 1\.2M KDA \(under 1M before this move\)/);
  // the longest case still fits: dormant + delisted to closed + new whale
  const long = F.movePost({ ...base, amount: 12345678, from: N, to: C, dormantDays: 1500, lastActive: Date.parse('2022-09-14T00:00:00Z'), newWhale: 1.3e6 }, ctx);
  assert.ok(F.weightedLength(long) <= 280, long);
  // a sale far below market says so
  const sale = F.dexPost({ chain: 2, requestKey: base.requestKey, amount: 475868, type: 'dex', side: 'sell', other: { token: 'n_e595727b657fbbb3b8e362a05a7bb8d12865c1ff.kb-USDC', amount: 3307.39 }, trader: A, dex: 'Mercatus' }, ctx);
  assert.match(sale, /\n📉 About \$0\.0070 per KDA, 34% below the market price\n/);
  const add = F.dexPost({ chain: 2, requestKey: base.requestKey, amount: 370000, type: 'liquidity', side: 'add', other: { token: 'n_582fed11af00dc626812cd7890bb88e72067f28c.bro', amount: 0.764 }, trader: A, dex: 'Mercatus' }, ctx);
  assert.match(add, /put into the Mercatus KDA\/BRO pool\nLiquidity added, not a purchase/);
  for (const t of [dep, long, sale, add]) assert.equal(F.postProblem(t), null, t);
});

test('summaries name Gate and group every other exchange', () => {
  const ex = [
    { name: 'Gate', display: 'Gate', in: 140157, out: 758 },
    { name: 'Other exchanges', display: 'Other exchanges', other: true, in: 515, out: 1024 },
  ];
  const daily = F.dailyPost({ day: '2026-10-24', moves: 0, flowIn: 140672, flowOut: 1782, exchanges: ex, platform: 87344000, platformDays: 380 });
  assert.match(daily, /🏦 Exchanges, last 24h\nGate: 140K KDA deposited\nOther exchanges: 1K KDA withdrawn\n/);
  assert.doesNotMatch(daily, /more exchange/);
  assert.ok(F.weightedLength(daily) <= 280, daily);
  const weekly = F.weeklyPost({ from: '2026-10-18', to: '2026-10-24', moves: 0, flowIn: 140672, flowOut: 1782, exchanges: ex });
  assert.match(weekly, /🏦 Exchanges, this week\nGate: 140K KDA deposited\nOther exchanges: 1K KDA withdrawn\nNet: 139K more KDA deposited than withdrawn$/);
  const L = JSON.parse(fs.readFileSync(new URL('../labels.json', import.meta.url), 'utf8')).accounts;
  assert.equal(L['k:bfcfdd740857ab6be8d6acce80f9fef6c0ad99e46c9b6e2dc24e0fe2850bede9'].name, 'Binance');
  assert.ok(!Object.values(L).some((l) => l.name === 'OKX'), 'no wallet is labelled OKX any more');
  const mexc = { name: 'MEXC', type: 'exchange', confidence: 'likely', status: 'withdrawals only' };
  const MX = 'k:' + '6'.repeat(64), U = 'k:' + '7'.repeat(64);
  const t = F.movePost({ chain: 2, toChain: 2, requestKey: 'vWiX6xDWQ7EMcM0YbgKRO1tBXEDRVnNneJkfUXkQ20g', amount: 150000, from: MX, to: U }, { labelOf: (a) => (a === MX ? mexc : null), price: 0.0106, thresholds: { big: 5e5, huge: 1e6 } });
  assert.match(t, /withdrawn from an exchange\n📤 Leaving an exchange that no longer trades KDA/);
  assert.doesNotMatch(t, /MEXC/);
});

test('CoinEx is named once confirmed, and its closing is reported', async () => {
  const { w, dir } = tmpWatcher();
  const HOT = 'k:7cfe3761add000c3e711fdd3316d625365ab7b9ed97a8a814acabff0359d8e10', DEP = 'k:55de87' + '0'.repeat(58), U = 'k:' + '8'.repeat(64);
  fs.writeFileSync(path.join(dir, 'labels.json'), JSON.stringify({ accounts: {
    [HOT]: { name: 'CoinEx', type: 'exchange', confidence: 'confirmed', status: 'closed', closesOn: '2026-12-22', source: 'x' },
    [DEP]: { name: 'CoinEx', type: 'exchange', confidence: 'likely', status: 'closed', closesOn: '2026-12-22', source: 'x' },
    ['k:' + '9'.repeat(64)]: { name: 'MEXC', type: 'exchange', confidence: 'likely', status: 'withdrawals only', source: 'x' },
  } }));
  w.loadLabels();
  assert.equal(F.displayName(w.labelOf(HOT)), 'CoinEx (closed)');
  assert.equal(F.displayName(w.labelOf(DEP)), 'CoinEx (closed, likely)');
  assert.equal(F.displayName(w.labelOf('k:' + '9'.repeat(64))), 'Other exchange');
  const ctx = { labelOf: w.labelOf, price: 0.0106, thresholds: { big: 5e5, huge: 1e6 } };
  const t = F.movePost({ chain: 0, toChain: 0, requestKey: 'vWiX6xDWQ7EMcM0YbgKRO1tBXEDRVnNneJkfUXkQ20g', amount: 300000, from: HOT, to: U }, ctx);
  assert.match(t, /withdrawn from CoinEx \(closed\)\n📤 CoinEx is closing: withdrawals end Dec 22, 2026\n/);
  // the hourly balance read feeds the daily summary
  w.now = () => Date.parse('2026-10-24T18:00:00Z');
  const seen = [];
  w.cw = { local: async (c, code) => { seen.push(code); return c === 0 ? 3244927.55 : 0; } };
  await w.checkClosing();
  assert.equal(Math.round(w.state.closing.CoinEx.balance), 3244928);
  assert.ok(seen[0].includes(HOT) && seen[0].includes(DEP));
  const daily = F.dailyPost({ day: '2026-10-24', moves: 0, flowIn: 0, flowOut: 0, closing: Object.values(w.state.closing), platform: 87344000, platformDays: 380 });
  assert.match(daily, /🐋 No moves of 100K\+ KDA in the last 24h\n\n⏳ CoinEx closes Dec 22: 3\.24M KDA still remaining on the exchange\n🧊 Platform share/);
  // a busy day: Gate, CoinEx's own flow folded into its closing line, other exchanges, all under 280
  const ex = [{ name: 'Gate', display: 'Gate', label: 'Gate', in: 140157, out: 758 }, { name: 'CoinEx (closed)', display: 'CoinEx (closed)', label: 'CoinEx', status: 'closed', in: 0, out: 24 }, { name: 'Other exchanges', display: 'Other exchanges', other: true, in: 515, out: 1000 }];
  const busy = F.dailyPost({ day: '2026-10-24', moves: 0, flowIn: 140672, flowOut: 1782, exchanges: ex, closing: Object.values(w.state.closing), platform: 87344000, platformDays: 380 });
  assert.match(busy, /🏦 Exchanges, last 24h\nGate: 140K KDA deposited\nOther exchanges: 1K KDA withdrawn\n\n⏳ CoinEx closes Dec 22: 3\.24M KDA still remaining on the exchange\n/);
  assert.ok(F.weightedLength(busy) <= 280, busy);
  // after the closing date it is no longer read
  w.now = () => Date.parse('2026-12-23T00:00:00Z');
  await w.checkClosing();
  assert.deepEqual(w.state.closing, {});
});

test('a repeated transfer between the same wallets says so, not a duplicate', async () => {
  const { w, posts } = tmpWatcher({ postMin: 100000 });
  const A = 'k:7cfe3761add000c3e711fdd3316d625365ab7b9ed97a8a814acabff0359d8e10', B = 'k:175d5d7fa286' + '0'.repeat(48) + '00a3';
  const t0 = Date.parse('2026-10-26T17:36:00Z');
  w.now = () => t0 + 60e3;
  w.addItem({ type: 'move', id: 'r1', time: t0, chain: 0, toChain: 0, requestKey: 'VWjg-ehwLDod2xZPL8k5zOr7DLATaShygf4ByL0TxS0', amount: 100000, from: A, to: B });
  await w.postFresh();
  w.now = () => t0 + 7 * 60e3;
  w.addItem({ type: 'move', id: 'r2', time: t0 + 6 * 60e3, chain: 0, toChain: 0, requestKey: 'b5RvcxjKN70RxhUwz61NmX7e6U_FGcyti_EXrWav5-A', amount: 100000, from: A, to: B });
  await w.postFresh();
  assert.equal(posts.length, 2);
  assert.doesNotMatch(posts[0].text, /🔁/);
  assert.match(posts[1].text, /\n🔁 2nd transfer to this wallet in 6 minutes · 200,000 KDA so far\n/);
  // a third, two hours later
  w.now = () => t0 + 121 * 60e3;
  w.addItem({ type: 'move', id: 'r3', time: t0 + 120 * 60e3, chain: 0, toChain: 0, requestKey: 'c'.repeat(43), amount: 150000, from: A, to: B });
  await w.postFresh();
  assert.match(posts[2].text, /🔁 3rd transfer to this wallet in 2 hours · 350,000 KDA so far/);
  // outside the 6-hour window it is a fresh first transfer again
  assert.equal(w.repeatOf({ type: 'move', id: 'r4', time: t0 + 7 * 3600e3, from: A, to: B, amount: 1 }).n, 2);
  assert.equal(w.repeatOf({ type: 'move', id: 'r5', time: t0 + 9 * 3600e3, from: A, to: B, amount: 1 }), null);
  assert.equal(F.repeatLine({ n: 11, span: 30e3, total: 1 }), '🔁 11th transfer to this wallet in 1 minute · 1 KDA so far');
});

test('daily summary layout (Oct 25 data)', () => {
  const ex = [{ name: 'Gate', display: 'Gate', label: 'Gate', in: 21000, out: 209 }, { name: 'Other exchanges', display: 'Other exchanges', other: true, in: 516, out: 0 }];
  const t = F.dailyPost({ day: '2026-10-25', moves: 0, flowIn: 21516, flowOut: 209, exchanges: ex, closing: [{ name: 'CoinEx', closesOn: '2026-12-22', balance: 3244000 }], platform: 87344000, platformDays: 381 });
  assert.equal(t, [
    '📊 Kadena whale summary · Oct 25', '',
    '🐋 No moves of 100K+ KDA in the last 24h', '',
    '🏦 Exchanges, last 24h', 'Gate: 21K KDA deposited', '',
    '⏳ CoinEx closes Dec 22: 3.24M KDA still remaining on the exchange',
    '🧊 Platform share: 87.3M KDA, frozen 381 days',
  ].join('\n'));
  // a quiet day: no exchange block at all
  assert.doesNotMatch(F.dailyPost({ day: '2026-10-25', moves: 0, flowIn: 300, flowOut: 0, exchanges: [{ name: 'Gate', display: 'Gate', label: 'Gate', in: 300, out: 0 }], platform: 87344000, platformDays: 381 }), /🏦/);
});

test('the Friday digest stays under 280 on a full week, dropping the least important lines first', () => {
  const ex = [{ name: 'Gate', display: 'Gate', label: 'Gate', in: 255498, out: 262552 }, { name: 'CoinEx (closed)', display: 'CoinEx (closed)', label: 'CoinEx', status: 'closed', in: 0, out: 310000 }, { name: 'Other exchanges', display: 'Other exchanges', other: true, in: 1810, out: 2990 }];
  const t = F.weeklyPost({ from: '2026-10-24', to: '2026-10-30', moves: 6, largest: 1234567, dex: 2, conc: { w1m: 43, w100k: 404, top10: 131009517 }, prev: { w1m: 42, w100k: 407 }, flowIn: 257308, flowOut: 575542, exchanges: ex, closing: [{ name: 'CoinEx', closesOn: '2026-12-22', balance: 2930000 }], platform: 87344000, platformDays: 385 });
  assert.ok(F.weightedLength(t) <= 280, t);
  assert.match(t, /👥 Holders\n1M\+ KDA: 43 wallets \(\+1\)/);
  assert.match(t, /🏦 Exchanges, this week\nGate: 255K KDA deposited · 263K withdrawn/);
  assert.match(t, /⏳ CoinEx closes Dec 22: 2\.93M KDA (left|still remaining on the exchange)/);
  assert.equal(F.postProblem(t), null);
  const ps = F.platformPost({ kind: 'release', account: 'PS_C5_001', amount: 400000, chain: 5, requestKey: 'vWiX6xDWQ7EMcM0YbgKRO1tBXEDRVnNneJkfUXkQ20g', remaining: 86944000 }, { price: 0.0106 });
  assert.match(ps, /^🚨 Platform share moved\n\n🔓 400,000 \$KDA \(~\$4,240\) of the frozen Kadena platform share was released from allocation PS_C5_001\n\n🔑 Moving it needs 3 of the 5 community keys\n🧊 Still frozen: 86\.9M KDA\n\n⛓ Chain 5\n/);
});

test('alert layout matches the summaries (Oct 26 CoinEx repeat)', () => {
  const HOT = 'k:7cfe3761add000c3e711fdd3316d625365ab7b9ed97a8a814acabff0359d8e10', B = 'k:175d5d7fa286' + '0'.repeat(48) + '00a3';
  const cx = { name: 'CoinEx', type: 'exchange', confidence: 'confirmed', status: 'closed', closesOn: '2026-12-22', public: true };
  const t = F.movePost({ chain: 0, toChain: 0, requestKey: 'b5RvcxjKN70RxhUwz61NmX7e6U_FGcyti_EXrWav5-A', amount: 100000, from: HOT, to: B, repeat: { n: 2, span: 6 * 60e3, total: 200000 } },
    { labelOf: (a) => (a === HOT ? cx : null), price: 0.00958, thresholds: { big: 5e5, huge: 1e6 } });
  assert.equal(t, [
    '🐋 100,000 $KDA (~$958) withdrawn from CoinEx (closed)',
    '📤 CoinEx is closing: withdrawals end Dec 22, 2026',
    '🔁 2nd transfer to this wallet in 6 minutes · 200,000 KDA so far', '',
    '🔹 From: CoinEx (closed)',
    '🔸 To: unknown wallet k:175d…00a3', '',
    '⛓ Chain 0',
    'https://kadenascan.com/transactions/b5RvcxjKN70RxhUwz61NmX7e6U_FGcyti_EXrWav5-A',
  ].join('\n'));
  assert.ok(F.weightedLength(t) <= 280);
});


test('without a deep-history indexer, a wallet KadenaScan has no record of is unknown, not dormant', async () => {
  const { Indexer } = await import('../lib/indexer.mjs');
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, json: async () => ({ data: { transfers: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] } } }) };
  };
  try {
    const ix = new Indexer('', { kadenascan: 'https://kadenascan.example' });
    assert.equal(await ix.lastActivityBefore('k:abc', Date.parse('2026-12-17T00:00:00Z'), 'rk'), undefined);
    assert.deepEqual(asked, ['https://kadenascan.example/api/public/graphql']);
  } finally { globalThis.fetch = realFetch; }
});

test('X alerts start at 250K KDA; smaller moves still reach the page feed', async () => {
  const { w, posts } = tmpWatcher();
  assert.equal(CONFIG.postMin, 250000);
  assert.equal(CONFIG.moveMin, 100000);
  const t0 = Date.parse('2026-12-21T17:00:00Z');
  w.now = () => t0 + 60e3;
  const A = 'k:' + '1'.repeat(64), B = 'k:' + '2'.repeat(64), C = 'k:' + '3'.repeat(64);
  w.addItem({ type: 'move', id: 's1', time: t0, chain: 0, toChain: 0, requestKey: 'small', amount: 249999, from: A, to: B });
  w.addItem({ type: 'move', id: 'b1', time: t0 + 1000, chain: 0, toChain: 0, requestKey: 'big', amount: 250000, from: A, to: C });
  await w.postFresh();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /250,000 \$KDA/);
  assert.ok(w.feed.some((i) => i.id === 's1'), 'the smaller move is still listed on the page');
});

test('a Kuantum vault is named "Kuantum vault (quantum-resistant)", its owner stays an unknown wallet', async () => {
  const { w, posts } = tmpWatcher();
  const VAULT = 'c:' + 'v'.repeat(43), OTHER_C = 'c:' + 'o'.repeat(43), FAKE = 'c:' + 'f'.repeat(43), OWNER = 'k:' + '9'.repeat(64);
  const asked = [];
  w.ix = {
    capabilityGuard: async (a) => { asked.push(a); return a === VAULT ? 'free.quantum-vault-v2.VAULT' : a === FAKE ? 'free.quantum-vault-v3.VAULT' : 'n_abc.some-contract.TREASURY'; },
    lastActivityBefore: async () => { throw new Error('a labeled vault needs no dormant check'); },
  };
  w.cw = { local: async () => 0 };
  const t0 = Date.parse('2026-12-24T11:00:00Z');
  w.now = () => t0 + 60e3;
  const out = { type: 'move', id: 'v1', time: t0, chain: 1, toChain: 1, requestKey: 'vaultout', amount: 300000, from: VAULT, to: OWNER };
  w.addItem(out);
  assert.equal(out.fromLabel, null);
  await w.enrich(out);
  assert.equal(out.fromLabel, 'Kuantum vault (quantum-resistant)');
  assert.equal(out.toLabel, null);
  await w.postFresh();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /From: Kuantum vault \(quantum-resistant\)/);
  assert.match(posts[0].text, /To: unknown wallet k:9999…9999/);
  // another contract's c: account is not a vault, and is looked up once only
  const other = { type: 'move', id: 'o1', time: t0, chain: 1, toChain: 1, requestKey: 'other', amount: 300000, from: OWNER, to: OTHER_C };
  w.cw = { local: async () => 0 };
  w.ix.lastActivityBefore = async () => null;
  await w.enrich(other); await w.enrich(other);
  assert.equal(asked.filter((a) => a === OTHER_C).length, 1);
  assert.equal(w.labelOf(OTHER_C), null);
  // a look-alike contract in the open free namespace is not trusted
  await w.enrich({ ...other, id: 'f1', to: FAKE });
  assert.equal(w.labelOf(FAKE), null);
  // the existing vault is labeled in labels.json
  const real = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'labels.json'), 'utf8')).accounts;
  assert.equal(F.displayName(real['c:-bH3t3VtuliFjFIxkp5Wzf09fTFcVsM9n-47ztjkKyE']), 'Kuantum vault (quantum-resistant)');
});
