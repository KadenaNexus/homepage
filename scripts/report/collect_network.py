"""Collect daily Kadena mainnet statistics from the KadenaScan GraphQL indexer.

Usage: python3 scripts/report/collect_network.py 2026-10-15 2026-10-31 days.json

For each chain and each UTC day: the first block height at or after 00:00 UTC
(binary search on block creationTime), then every block of the day read in
50-block windows (the indexer returns at most about 50 blocks per query, and its
bulk transaction count ignores filters). Only canonical blocks count. Per day:
blocks, transactions (non-coinbase, per chain; calls to the free.block-history
recorder counted separately) and hashrate (sum of block
difficulty / 86,400 s). Progress is cached next to the output file
(<out>.heights.json, <out>.cache.jsonl), so an interrupted run resumes.
Requests are paced to stay under the indexer's limit of 120 a minute for one
address (REPORT_RATE_PER_MIN, default 100), and a "too many requests" answer is
waited out, so a day of data takes roughly 6 minutes. Python 3 standard library only.
"""
import concurrent.futures as cf
import datetime as dt
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

G = "https://kadenascan.com/api/public/graphql"
CHAINS = list(range(20))
# Automated calls to the free.block-history contract (an on-chain record of each
# block's hash and time) are counted separately: until October 12, 2026 they were
# most of Kadena's transactions, about 8 per block on every chain.
RECORDER = "block-history.attest"


# KadenaScan allows 120 requests a minute from one address; stay under it across all threads.
RATE_PER_MIN = float(os.environ.get("REPORT_RATE_PER_MIN", "100"))
_pace = threading.Lock()
_next = [0.0]


def wait_turn():
    with _pace:
        now = time.monotonic()
        at = max(now, _next[0])
        _next[0] = at + 60.0 / RATE_PER_MIN
    if at > now:
        time.sleep(at - now)


def q(s, tries=5):
    i = limited = 0
    while True:
        wait_turn()
        try:
            r = urllib.request.Request(G, data=json.dumps({"query": s}).encode(),
                                       headers={"content-type": "application/json"})
            d = json.load(urllib.request.urlopen(r, timeout=90))
            if "errors" in d:
                raise RuntimeError(d["errors"])
            return d["data"]
        except Exception as e:  # noqa: BLE001
            if isinstance(e, urllib.error.HTTPError) and e.code == 429 and limited < 6:
                limited += 1            # over the limit: its window is one minute
                time.sleep(61)
                continue
            i += 1
            if i >= tries:
                raise
            time.sleep(2 + 3 * i)


def recorder_calls(block):
    return sum(RECORDER in (((e["node"]["cmd"]["payload"] or {}).get("code")) or "")
               for e in block["transactions"]["edges"])


def block_time(chain, h):
    d = q('{ blocksFromHeight(startHeight:%d, endHeight:%d, chainIds:["%d"], first:1){ edges { node { creationTime } } } }' % (h, h, chain))
    e = d["blocksFromHeight"]["edges"]
    return dt.datetime.fromisoformat(e[0]["node"]["creationTime"].replace("Z", "+00:00")) if e else None


def tip(chain):
    d = q('{ blocksFromDepth(chainIds:["%d"], minimumDepth:0, first:1){ edges { node { height creationTime } } } }' % chain)
    n = d["blocksFromDepth"]["edges"][0]["node"]
    return n["height"], dt.datetime.fromisoformat(n["creationTime"].replace("Z", "+00:00"))


def block_times(probes):
    """{chain: height} -> {chain: creationTime}, all chains in one request."""
    d = q('{ %s }' % ' '.join(
        'c%d: blocksFromHeight(startHeight:%d, endHeight:%d, chainIds:["%d"], first:1){ edges { node { creationTime } } }' % (c, h, h, c)
        for c, h in probes.items()))
    return {c: dt.datetime.fromisoformat(d["c%d" % c]["edges"][0]["node"]["creationTime"].replace("Z", "+00:00")) for c in probes}


def heights_at(when, tips):
    """Per chain, the lowest height whose creationTime >= when. The chains are searched together, one request per step."""
    guess = {c: tips[c][0] - int((tips[c][1] - when).total_seconds() / 30) for c in tips}
    lo, hi = {c: g - 400 for c, g in guess.items()}, {c: g + 400 for c, g in guess.items()}
    todo = set(tips)
    while todo:                                   # move lo down until it is before `when`
        t = block_times({c: lo[c] for c in todo})
        todo = {c for c in todo if t[c] >= when}
        for c in todo:
            lo[c] -= 800
    todo = set(tips)
    while todo:                                   # move hi up until it is at or after `when`
        t = block_times({c: hi[c] for c in todo})
        todo = {c for c in todo if t[c] < when}
        for c in todo:
            hi[c] += 800
    while True:
        todo = {c for c in tips if hi[c] - lo[c] > 1}
        if not todo:
            return hi
        mid = {c: (lo[c] + hi[c]) // 2 for c in todo}
        t = block_times(mid)
        for c in todo:
            if t[c] >= when:
                hi[c] = mid[c]
            else:
                lo[c] = mid[c]


def main(start, end, out):
    days = []
    d = dt.datetime.fromisoformat(start).replace(tzinfo=dt.timezone.utc)
    stop = dt.datetime.fromisoformat(end).replace(tzinfo=dt.timezone.utc)
    while d <= stop:
        days.append(d)
        d += dt.timedelta(days=1)
    bounds = days + [days[-1] + dt.timedelta(days=1)]
    tips = {c: tip(c) for c in CHAINS}

    hfile = out + ".heights.json"
    if os.path.exists(hfile):
        H = {int(k): v for k, v in json.load(open(hfile)).items()}
    else:
        per_bound = [heights_at(b, tips) for b in bounds]
        H = {c: [hb[c] for hb in per_bound] for c in CHAINS}
        json.dump(H, open(hfile, "w"))
    print("heights done", file=sys.stderr)

    # 50-block windows: the indexer returns at most ~50 blocks per query.
    wins = []
    for c in CHAINS:
        for i in range(len(days)):
            h0, h1 = H[c][i], H[c][i + 1]
            for s in range(h0, h1, 50):
                wins.append((c, i, s, min(s + 49, h1 - 1)))

    FIELDS = '{ pageInfo { hasNextPage } edges { node { canonical height difficulty transactions(first:12){ totalCount edges { node { cmd { payload { ... on ExecutionPayload { code } } } } } } } } }'

    def window(c, s, e, first):
        return 'blocksFromHeight(startHeight:%d, endHeight:%d, chainIds:["%d"], first:%d)%s' % (s, e, c, first, FIELDS)

    def work_pair(pair):
        # Two windows in one request (2 x first:50 costs the indexer the same as 1 x first:100), to halve the requests.
        if len(pair) == 2:
            d = q('{ a: %s b: %s }' % (window(pair[0][0], pair[0][2], pair[0][3], 50), window(pair[1][0], pair[1][2], pair[1][3], 50)))
            # a window with more blocks than fit (orphans) is read again on its own
            return [work(w, None if d[k]["pageInfo"]["hasNextPage"] else d[k]["edges"]) for w, k in zip(pair, "ab")]
        return [work(pair[0])]

    def work(w, edges=None):
        c, i, s, e = w
        # first:100 blocks x first:12 transactions stays under the indexer's complexity limit.
        r = edges if edges is not None else q('{ %s }' % window(c, s, e, 100))["blocksFromHeight"]["edges"]
        r = [x["node"] for x in r if x["node"]["canonical"]]
        att = 0
        for x in r:
            a = recorder_calls(x)
            if x["transactions"]["totalCount"] > 12:   # read the whole block
                b = q('{ blocksFromHeight(startHeight:%d, endHeight:%d, chainIds:["%d"], first:6){ edges { node { canonical transactions(first:100){ totalCount edges { node { cmd { payload { ... on ExecutionPayload { code } } } } } } } } } }' % (x["height"], x["height"], c))
                a = recorder_calls([e["node"] for e in b["blocksFromHeight"]["edges"] if e["node"]["canonical"]][0])
            att += a
        return c, i, len(r), sum(x["transactions"]["totalCount"] for x in r), sum(int(x["difficulty"]) for x in r), att

    acc = {(c, i): [0, 0, 0, 0] for c in CHAINS for i in range(len(days))}
    cfile = out + ".cache.jsonl"
    done = {}
    if os.path.exists(cfile):
        for ln in open(cfile):
            try:
                r = json.loads(ln); done[tuple(r[:3])] = r
            except ValueError:
                pass
    todo = [w for w in wins if (w[0], w[1], w[2]) not in done]
    print("resuming:", len(done), "cached,", len(todo), "to go", file=sys.stderr, flush=True)

    def work2(pair):
        return [[c, i, w[2], nb, tx, diff, att] for w, (c, i, nb, tx, diff, att) in zip(pair, work_pair(pair))]

    pairs = [todo[k:k + 2] for k in range(0, len(todo), 2)]
    with open(cfile, "a") as cf_out, cf.ThreadPoolExecutor(8) as ex:
        for k, rs in enumerate(ex.map(work2, pairs)):
            for r in rs:
                cf_out.write(json.dumps(r) + "\n")
                done[tuple(r[:3])] = r
            cf_out.flush()
            if k % 500 == 0:
                print(len(done), "/", len(wins), file=sys.stderr, flush=True)
    for r in done.values():
        a = acc[(r[0], r[1])]; a[0] += r[3]; a[1] += r[4]; a[2] += r[5]; a[3] += r[6]

    rows = []
    for i, day in enumerate(days):
        rows.append({"date": day.date().isoformat(),
                     "blocks": sum(acc[(c, i)][0] for c in CHAINS),
                     "transactions": sum(acc[(c, i)][1] for c in CHAINS),
                     "hashrate_phs": round(sum(acc[(c, i)][2] for c in CHAINS) / 86400 / 1e15, 3),
                     "recorder_transactions": sum(acc[(c, i)][3] for c in CHAINS),
                     "per_chain_tx": [acc[(c, i)][1] for c in CHAINS],
                     "per_chain_recorder": [acc[(c, i)][3] for c in CHAINS]})
    json.dump({"generated_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
               "source": G, "days": rows,
               "heights": {str(c): H[c] for c in CHAINS},
               "boundaries_utc": [b.isoformat() for b in bounds]}, open(out, "w"), indent=1)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3])
