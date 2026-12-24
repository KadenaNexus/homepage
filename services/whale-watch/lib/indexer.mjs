// Read-only helpers for history the node cannot answer quickly: when a wallet was
// last active, and holder counts. Every caller treats a failure here as "unknown"
// and carries on.
//
// KadenaScan (our own explorer) is asked first. It keeps about 90 days of history,
// so a wallet it has no record of is then looked up on a deep-history indexer
// (INDEXER_URL), the only place that can say a wallet has been quiet for a year.
// None is set by default (chaddex, the earlier one, was shut down in December 2026):
// such a wallet is then "unknown" and gets no dormant tag.

export class Indexer {
  constructor(url, { timeoutMs = 30000, kadenascan = '' } = {}) {
    this.url = url || ''; // deep-history indexer (GraphQL), optional
    this.kadenascan = String(kadenascan || '').replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  async post(url, query, variables) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`indexer HTTP ${res.status}`);
    const d = await res.json();
    if (d.errors && !d.data) throw new Error(`indexer: ${JSON.stringify(d.errors).slice(0, 200)}`);
    return d.data;
  }

  // General queries go to the deep-history indexer when one is set, otherwise to KadenaScan.
  q(query, variables = {}) {
    const url = this.url || (this.kadenascan ? `${this.kadenascan}/api/public/graphql` : '');
    if (!url) throw new Error('no indexer is set (KADENASCAN_URL or INDEXER_URL)');
    return this.post(url, query, variables);
  }

  // Most recent earlier transfer of the account. KadenaScan answers when the wallet
  // was active in the last 90 days or so; otherwise the deep-history indexer decides.
  async lastActivityBefore(account, beforeMs, excludeRequestKey) {
    if (this.kadenascan) {
      try {
        const t = await this.lastActivityOn(`${this.kadenascan}/api/public/graphql`, account, beforeMs, excludeRequestKey);
        if (t) return t;
      } catch { /* fall through to the deep-history indexer */ }
    }
    if (!this.url) return undefined; // KadenaScan's window cannot prove a long silence: not dormant
    return this.lastActivityOn(this.url, account, beforeMs, excludeRequestKey);
  }

  // Time (ms) of the account's most recent KDA transfer before `beforeMs`, ignoring
  // `excludeRequestKey`. null when the account has no earlier activity in the indexer.
  async lastActivityOn(url, account, beforeMs, excludeRequestKey) {
    let after = null;
    for (let page = 0; page < 6; page++) {
      const d = await this.post(url,
        `query($a:String!,$after:String){transfers(accountName:$a,fungibleName:"coin",first:50,after:$after){pageInfo{hasNextPage endCursor} edges{node{creationTime requestKey}}}}`,
        { a: account, after },
      );
      for (const { node } of d.transfers.edges) {
        const t = Date.parse(node.creationTime);
        if (node.requestKey === excludeRequestKey) continue;
        if (t < beforeMs - 1000) return t;
      }
      if (!d.transfers.pageInfo.hasNextPage) return null;
      after = d.transfers.pageInfo.endCursor;
    }
    return undefined; // too busy to tell: not dormant
  }

  // The KadenaScan rich list: every balance read from the chain on all 20 chains.
  // Returns null when it cannot answer for this threshold.
  async holdersFromKadenaScan(minBalance) {
    const res = await fetch(`${this.kadenascan}/api/richlist`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`rich list HTTP ${res.status}`);
    const d = await res.json();
    const rows = Array.isArray(d.rows) ? d.rows : [];
    if (!d.ready || rows.length < 100) return null;
    const all = rows.map((r) => ({ account: r.account, balance: Number(r.total) })).sort((x, y) => y.balance - x.balance);
    // The list is cut at a fixed length. Trust it only if it reaches below the threshold.
    if (!(all[all.length - 1].balance < minBalance)) return null;
    return all.filter((h) => h.balance >= minBalance);
  }

  // The capability name guarding an account (e.g. "free.quantum-vault-v2.VAULT"), or null when
  // the account is not guarded by a capability on any chain.
  async capabilityGuard(account) {
    const d = await this.q(
      `query($a:String!){fungibleAccount(accountName:$a,fungibleName:"coin"){chainAccounts{guard{raw}}}}`,
      { a: account },
    );
    for (const c of d.fungibleAccount?.chainAccounts || []) {
      try { const g = JSON.parse(c.guard?.raw || 'null'); if (g?.cgName) return g.cgName; } catch {}
    }
    return null;
  }

  // Holders with at least `minBalance` KDA, largest first (balances summed across chains).
  async holdersAbove(minBalance, maxPages = 30) {
    if (this.kadenascan) {
      try {
        const own = await this.holdersFromKadenaScan(minBalance);
        if (own) return own;
      } catch { /* fall through to the indexer */ }
    }
    const out = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const d = await this.q(
        `query($after:String){topFungibleAccounts(first:100,fungibleName:"coin",after:$after){pageInfo{hasNextPage endCursor} edges{node{accountName totalBalance}}}}`,
        { after },
      );
      for (const { node } of d.topFungibleAccounts.edges) {
        const b = Number(node.totalBalance);
        if (b < minBalance) return out;
        out.push({ account: node.accountName, balance: b });
      }
      if (!d.topFungibleAccounts.pageInfo.hasNextPage) return out;
      after = d.topFungibleAccounts.pageInfo.endCursor;
    }
    return out;
  }
}
