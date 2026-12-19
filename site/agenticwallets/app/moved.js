/* Kadena Agentic Wallet: the app moved to kadenaagentic.com. This page only reads what the old app saved in this
   browser, builds a link that carries the wallet id and plan ids (never a key), and can remove the old agent keys. */
(function () {
  'use strict';
  var LS = 'aw-app-mainnet01', NEW = 'https://kadenaagentic.com/app/';
  var idOk = function (s) { return typeof s === 'string' && /^[A-Za-z0-9_-]{3,64}$/.test(s); };
  var isSeed = function (s) { return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s); };
  var $ = function (id) { return document.getElementById(id); };
  function read() { try { var s = JSON.parse(localStorage.getItem(LS) || '{}'); return s && typeof s === 'object' ? s : {}; } catch (e) { return {}; } }
  function owners(s) { var o = s.owners; return o && typeof o === 'object' ? Object.keys(o).map(function (k) { return o[k]; }).filter(function (x) { return x && typeof x === 'object'; }) : []; }
  /** Every place the old app kept a key: per wallet, per owner (first version) and the key prepared for the next wallet. */
  function seedsIn(o) {
    var n = 0, c = function (x) { if (isSeed(x)) n++; }, l = function (a) { if (Array.isArray(a)) a.forEach(c); };
    c(o.agentSeed); c(o.agentSeedNext); c(o.draftSeed); l(o.oldSeeds);
    return n;
  }
  function scan() {
    var s = read(), wallets = {}, keys = 0;
    owners(s).forEach(function (me) {
      keys += seedsIn(me);
      var w = me.wallets && typeof me.wallets === 'object' ? me.wallets : {};
      Object.keys(w).forEach(function (wid) {
        var d = w[wid]; if (!d || typeof d !== 'object') return;
        keys += seedsIn(d);
        if (!idOk(wid)) return;
        var plans = (Array.isArray(d.plans) ? d.plans : []).filter(idOk);
        var at = wallets[wid] = wallets[wid] || { plans: [], key: false };
        plans.forEach(function (p) { if (at.plans.indexOf(p) < 0) at.plans.push(p); });
        if (isSeed(d.agentSeed)) at.key = true;
      });
      if (idOk(me.wid) && !wallets[me.wid]) wallets[me.wid] = { plans: (Array.isArray(me.plans) ? me.plans : []).filter(idOk), key: isSeed(me.agentSeed) };
    });
    return { wallets: wallets, keys: keys };
  }
  function link(wid, plans) {
    var list = [], len = 0;
    for (var i = 0; i < plans.length && list.length < 20; i++) { if (len + plans[i].length + 1 > 1400) break; list.push(plans[i]); len += plans[i].length + 1; }
    return NEW + '#bring=' + wid + (list.length ? '&plans=' + list.join(',') : '');
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function show() {
    var r = scan(), ids = Object.keys(r.wallets);
    if (!ids.length && !r.keys) return;
    $('none').hidden = true; $('found').hidden = false;
    var box = $('list'); box.textContent = '';
    if (!ids.length) box.appendChild(el('p', 'small', 'No wallet id is saved here. Open the new address and enter your wallet id.'));
    ids.forEach(function (wid) {
      var w = r.wallets[wid];
      box.appendChild(el('p', 'id', wid));
      box.appendChild(el('p', 'small', (w.plans.length ? w.plans.length + (w.plans.length === 1 ? ' plan' : ' plans') : 'No plans') + ' · ' + (w.key ? 'agent key stored here' : 'no agent key stored here')));
      var row = el('div', 'row'), a = el('a', 'btn', 'Open this wallet at the new address');
      a.href = link(wid, w.plans); a.rel = 'noopener'; row.appendChild(a); box.appendChild(row);
    });
    if (!ids.length) { var row = el('div', 'row'), a = el('a', 'btn', 'Open the wallet'); a.href = NEW; row.appendChild(a); box.appendChild(row); }
    $('keys').hidden = r.keys === 0; $('gone').hidden = r.keys !== 0;
    $('nkeys').textContent = r.keys === 1 ? '1 agent key' : r.keys + ' agent keys';
  }
  function strip(o) { delete o.agentSeed; delete o.agentSeedNext; delete o.draftSeed; delete o.oldSeeds; }
  var armed = false;
  function disarm() { armed = false; $('rm').textContent = 'Remove the old agent key'; $('rm-no').hidden = true; }
  $('rm').addEventListener('click', function () {
    if (!armed) { armed = true; $('rm').textContent = 'Yes, remove it for good'; $('rm-no').hidden = false; $('msg').textContent = ''; return; }
    disarm();
    try {
      var s = read();
      owners(s).forEach(function (me) {
        strip(me);
        var w = me.wallets && typeof me.wallets === 'object' ? me.wallets : {};
        Object.keys(w).forEach(function (wid) { if (w[wid] && typeof w[wid] === 'object') strip(w[wid]); });
      });
      localStorage.setItem(LS, JSON.stringify(s));
      $('msg').textContent = scan().keys === 0 ? 'Removed. Your wallet id and plan list are kept so the link above still works.' : 'The browser did not save the change. Nothing was removed.';
    } catch (e) { $('msg').textContent = 'The browser did not save the change. Nothing was removed.'; }
    show();
  });
  $('rm-no').addEventListener('click', disarm);
  show();
})();
