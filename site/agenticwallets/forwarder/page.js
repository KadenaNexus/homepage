// Operator page: deploy the forwarder once, forward a deposit by hand. All signing happens in the connected Ethereum wallet.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); }, F = window.FWD, E = window.ethereum, acct = null;
  var USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7', USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', KINESIS = '0x81C2813aa88F66bca1e55838045Aaceb72FEbFc1';
  var ADDR = /^0x[0-9a-fA-F]{40}$/, KEY = /^[0-9a-f]{64}$/, look = null;
  var say = function (t) { $('log').textContent = new Date().toLocaleTimeString() + '  ' + t + '\n' + ($('log').textContent === 'Nothing yet.' ? '' : $('log').textContent); };
  var req = function (method, params) { return E.request({ method: method, params: params || [] }); };
  var pad = function (a) { return a.slice(2).toLowerCase().padStart(64, '0'); };
  var call = function (to, data) { return req('eth_call', [{ to: to, data: data }, 'latest']); };
  var units = function (hex, d) { return Number(BigInt(hex)) / Math.pow(10, d); };
  $('size').textContent = (F.bytecode.length - 2) / 2; $('sha').textContent = F.sha256; $('solc').textContent = F.compiler;
  try { var saved = localStorage.getItem('aw-forwarder'); if (saved && ADDR.test(saved)) $('fwd').value = saved; } catch (e) {}

  async function receipt(hash) { for (var i = 0; i < 150; i++) { var r = await req('eth_getTransactionReceipt', [hash]); if (r) return r; await new Promise(function (ok) { setTimeout(ok, 4000); }); } throw new Error('Not confirmed after 10 minutes: ' + hash); }
  async function refresh() {
    var chain = await req('eth_chainId'); $('chain').textContent = chain === '0x1' ? 'Ethereum Mainnet' : 'WRONG NETWORK (' + chain + ')';
    $('acct').textContent = acct; $('eth').textContent = units(await req('eth_getBalance', [acct, 'latest']), 18).toFixed(5);
    var ok = chain === '0x1'; $('deploy').disabled = !ok; $('look').disabled = !ok; return ok;
  }
  $('connect').addEventListener('click', async function () {
    try { if (!E) throw new Error('No Ethereum wallet found in this browser.'); acct = (await req('eth_requestAccounts'))[0]; await refresh(); say('Connected ' + acct); }
    catch (e) { say('Connect: ' + (e.message || e)); }
  });
  $('deploy').addEventListener('click', async function () {
    try {
      if (!(await refresh())) throw new Error('Switch the wallet to Ethereum Mainnet.');
      $('deploy').disabled = true; say('Confirm the deployment in your wallet…');
      var h = await req('eth_sendTransaction', [{ from: acct, data: F.bytecode }]); $('dtx').textContent = h; say('Deployment sent: ' + h);
      var r = await receipt(h); if (r.status !== '0x1' || !r.contractAddress) throw new Error('The deployment failed (reverted).');
      var code = await call(r.contractAddress, F.sel.DEPOSIT_CODE);
      $('daddr').textContent = r.contractAddress; $('dcode').textContent = '0x' + code.slice(26); $('fwd').value = r.contractAddress;
      try { localStorage.setItem('aw-forwarder', r.contractAddress); } catch (e) {}
      say('Deployed. Forwarder ' + r.contractAddress + ', deposit code 0x' + code.slice(26) + ', gas ' + parseInt(r.gasUsed, 16) + '. Send both addresses for checking before anything else.');
    } catch (e) { say('Deploy: ' + (e.message || e)); $('deploy').disabled = false; }
  });
  $('look').addEventListener('click', async function () {
    try {
      look = null; $('forward').disabled = true;
      var fwd = $('fwd').value.trim(), key = $('key').value.trim().replace(/^k:/, '');
      if (!ADDR.test(fwd)) throw new Error('Enter the forwarder address.'); if (!KEY.test(key)) throw new Error('Enter the Kadena public key: 64 lower-case hex characters.');
      if ((await req('eth_getCode', [fwd, 'latest'])).length < 10) throw new Error('There is no contract at that address.');
      var dep = '0x' + (await call(fwd, F.sel.depositAddress + key)).slice(26);
      var usdt = units(await call(USDT, '0x70a08231' + pad(dep)), 6), usdc = units(await call(USDC, '0x70a08231' + pad(dep)), 6);
      var min = units(await call(fwd, F.sel.MIN_DEPOSIT), 6);   // read from the deployed contract, so an older forwarder shows its own minimum
      var fee = BigInt(await call(KINESIS, '0xf2ed8c53' + (626).toString(16).padStart(64, '0')));
      $('dep').textContent = dep; $('wait').textContent = usdt.toFixed(6) + ' USDT, ' + usdc.toFixed(6) + ' USDC'; $('fee').textContent = (Number(fee) / 1e18).toFixed(6) + ' ETH';
      look = { fwd: fwd, key: key, fee: fee }; $('forward').disabled = usdt + usdc < min;
      say(usdt + usdc < min ? 'Less than the minimum of ' + min + ' is waiting, so a forward would be refused.' : 'Ready to forward ' + (usdt + usdc).toFixed(2) + ' to k:' + key);
    } catch (e) { say('Look up: ' + (e.message || e)); }
  });
  $('forward').addEventListener('click', async function () {
    try {
      if (!look || !(await refresh())) throw new Error('Look it up again first.');
      $('forward').disabled = true; say('Confirm the forward in your wallet…');
      var h = await req('eth_sendTransaction', [{ from: acct, to: look.fwd, data: F.sel.forward + look.key, value: '0x' + look.fee.toString(16) }]); $('ftx').textContent = h; say('Forward sent: ' + h);
      var r = await receipt(h); say(r.status === '0x1' ? 'Forwarded, gas ' + parseInt(r.gasUsed, 16) + '. The kb-USDC should reach the Kadena account in 15 to 30 minutes.' : 'The forward failed (reverted). Nothing moved.');
    } catch (e) { say('Forward: ' + (e.message || e)); }
  });
})();
