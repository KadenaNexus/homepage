#!/usr/bin/env python3
"""Daily visitor counts for kadena.ws and its subdomains, for kadena.ws/visitors/.

Reads the nginx logs on the kadena.ws server and writes one JSON file per day
plus the combined data.json that the dashboard loads. Runs every 30 minutes
from a systemd timer (kadena-visitors.timer), as root, with no network access.

Two log sources:
  visitors.log*  JSON lines with the host name and content type, written by the
                 kadena_visitors log format that install.sh adds. Gives the
                 whole site, each subdomain and each page.
  access.log*    nginx's default combined log, which has no host name. Used only
                 for days before visitors.log started, and then only for
                 whole-site totals (marked "estimated" on the page).

Definitions:
  page view  a GET for an HTML page that returned 200 (or 304 for a page path),
             not from a bot, not an asset, API call or scanner probe.
  visitor    one IP address plus browser (user agent) within one day.
             Counted once per scope: once for the whole site, once per
             subdomain, once per page. Only counts are stored; no IP address,
             user agent or hash is written to disk.
  real-browser check (method 2)
             a visitor counts only if, on the same day, the same IP and
             browser also loaded something a real browser loads after the
             page: a script, style, image, font or data request (an API or
             JSON call from the page's JavaScript). Bots that pretend to be
             Chrome or Safari usually fetch only the HTML. Favicons, robots.txt,
             sitemaps and link-preview images do not count as proof, because
             scanners fetch those too. Visitors left out this way are reported
             as "unconfirmed".

Days are in Riyadh time (UTC+3). A day is frozen once it has ended, so its
numbers stay after the raw logs rotate away (about 14 days on Ubuntu).
"""
import datetime as dt
import glob
import gzip
import ipaddress
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from urllib.parse import unquote, urlsplit

LOG_DIR = os.environ.get("KV_LOG_DIR", "/var/log/nginx")
STATE_DIR = os.environ.get("KV_STATE_DIR", "/var/lib/kadena-visitors")
DAYS_DIR = os.path.join(STATE_DIR, "days")
OUT_FILE = os.path.join(STATE_DIR, "www", "data.json")
TZ = dt.timezone(dt.timedelta(hours=3), "Asia/Riyadh")
NOW = dt.datetime.fromisoformat(os.environ["KV_NOW"]) if os.environ.get("KV_NOW") else dt.datetime.now(dt.timezone.utc)
GRACE = dt.timedelta(minutes=20)  # let late lines land before a day is frozen
ROOT_DOMAIN = "kadena.ws"
METHOD = 2  # bump when the counting rules change; days still in the logs are recounted
TOP_PAGES = 80
TOP_LIST = 20

BOT_RE = re.compile(
    r"bot|crawl|spider|slurp|scan|probe|python|curl|wget|httpie|libwww|perl|ruby|go-http|java/|okhttp|"
    r"axios|node-fetch|undici|aiohttp|httpx|requests|headless|phantom|puppeteer|playwright|selenium|"
    r"lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|statuscake|zgrab|masscan|nmap|nuclei|censys|"
    r"shodan|expanse|internet-measurement|facebookexternalhit|preview|embedly|whatsapp|telegram|discord|"
    r"slack|skype|feed|rss|archive|fetch|validator|checker|semrush|ahrefs|mj12|dotbot|petal|bytespider|"
    r"gptbot|chatgpt|claude|anthropic|perplexity|ccbot|amazonbot|applebot|yandex|baidu|sogou|seznam|"
    r"dataforseo|serpstat|barkrowler|blex|^-?$",
    re.I,
)
JUNK_PATH_RE = re.compile(
    r"\.(php\d?|env|git|asp|aspx|jsp|cgi|sql|bak|old|ini|ya?ml|xml|txt|json|map|lock|log|sh|py|rb|"
    r"tar|gz|zip|rar|7z|dll|exe)(/|$)|/wp-|/wordpress|/xmlrpc|cgi-bin|phpmyadmin|/\.|/vendor/|/admin|"
    r"/boaform|/actuator|/owa/|/autodiscover|/remote/|/HNAP|/sdk|/geoserver|/solr",
    re.I,
)
ASSET_RE = re.compile(
    r"\.(js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|wasm|"
    r"webmanifest|manifest)$",
    re.I,
)
SKIP_PREFIXES = ("/api/", "/v1/", "/v1", "/_next/", "/assets/", "/static/", "/socket", "/ws", "/rpc/",
                 "/health", "/metrics", "/.well-known/")
COMBINED_RE = re.compile(
    r'^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d{3}) \S+ "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"'
)
WEAK_SIGNAL_RE = re.compile(
    r"^/(favicon[^/]*|apple-touch-icon[^/]*|robots\.txt|sitemap[^/]*|ads\.txt|security\.txt|humans\.txt|"
    r"browserconfig\.xml|site\.webmanifest|manifest\.json)$|^/og/|^/\.well-known/",
    re.I,
)
REFERRER_ALIASES = {"t.co": "x.com", "twitter.com": "x.com", "mobile.twitter.com": "x.com",
                    "m.facebook.com": "facebook.com", "l.facebook.com": "facebook.com",
                    "lm.facebook.com": "facebook.com", "out.reddit.com": "reddit.com",
                    "old.reddit.com": "reddit.com", "www.reddit.com": "reddit.com",
                    "t.me": "telegram", "web.telegram.org": "telegram", "com.google.android.gm": "gmail"}


def log_files(prefix):
    """Log files oldest first: name.log.14.gz ... name.log.1, name.log."""
    def rank(path):
        m = re.search(r"\.log\.(\d+)(\.gz)?$", path)
        return -int(m.group(1)) if m else 0
    files = [p for p in glob.glob(os.path.join(LOG_DIR, prefix + ".log*")) if re.search(r"\.log(\.\d+(\.gz)?)?$", p)]
    return sorted(files, key=rank)


def read_lines(path):
    opener = gzip.open if path.endswith(".gz") else open
    try:
        with opener(path, "rt", encoding="utf-8", errors="replace") as f:
            yield from f
    except (OSError, EOFError) as e:
        print(f"warning: could not read {path}: {e}", file=sys.stderr)


def first_time(paths, parse):
    for p in paths:
        for line in read_lines(p):
            rec = parse(line)
            if rec:
                return rec["t"]
    return None


def parse_visitors(line):
    try:
        d = json.loads(line)
        t = dt.datetime.fromisoformat(d["t"])
        status = int(d.get("s", 0))
    except (ValueError, KeyError, TypeError):
        return None
    return {"t": t, "host": (d.get("h") or "").lower().rstrip("."), "ip": d.get("ip", ""),
            "method": d.get("m", ""), "uri": d.get("u", ""), "status": status,
            "ctype": (d.get("ct") or "").lower(), "ref": d.get("r", ""), "ua": d.get("ua", "")}


def parse_combined(line):
    m = COMBINED_RE.match(line)
    if not m:
        return None
    try:
        t = dt.datetime.strptime(m.group(2), "%d/%b/%Y:%H:%M:%S %z")
    except ValueError:
        return None
    return {"t": t, "host": "", "ip": m.group(1), "method": m.group(3), "uri": m.group(4),
            "status": int(m.group(5)), "ctype": "", "ref": m.group(6), "ua": m.group(7)}


def norm_host(host):
    host = host.split(":")[0]
    if host.startswith("www."):
        host = host[4:]
    if host == ROOT_DOMAIN or host.endswith("." + ROOT_DOMAIN):
        if host.startswith("preview."):
            return None  # branch previews are not public traffic
        return host
    return None  # bare IP, scanners and other names


def norm_path(uri):
    path = urlsplit(uri).path or "/"
    try:
        path = unquote(path)
    except Exception:  # noqa: BLE001
        pass
    path = re.sub(r"/{2,}", "/", path)
    if path.endswith("/index.html"):
        path = path[: -len("index.html")]
    if len(path) > 1:
        path = path.rstrip("/")
    if path.endswith(".html"):
        path = path[:-5]
    return path[:120] or "/"


def looks_like_page(path):
    if ASSET_RE.search(path) or JUNK_PATH_RE.search(path):
        return False
    if path.startswith(SKIP_PREFIXES) or path in ("/v1", "/api"):
        return False
    return True


def is_page_view(rec, host_aware):
    if rec["method"] != "GET" or BOT_RE.search(rec["ua"] or "-"):
        return False
    path = norm_path(rec["uri"])
    if not looks_like_page(path):
        return False
    if host_aware:
        if rec["status"] == 200:
            return rec["ctype"].startswith("text/html")
        return rec["status"] == 304
    return rec["status"] in (200, 304)


def is_browser_signal(rec, host_aware):
    """A follow-up request that real browsers make and HTML-only bots skip."""
    if rec["method"] not in ("GET", "POST") or rec["status"] >= 400:
        return False
    if BOT_RE.search(rec["ua"] or "-"):
        return False
    path = urlsplit(rec["uri"]).path or "/"
    if WEAK_SIGNAL_RE.search(path) or JUNK_PATH_RE.search(path.replace(".json", "")):
        return False
    if ASSET_RE.search(path) or path.endswith(".json"):
        return True
    if path.startswith(SKIP_PREFIXES) or path in ("/v1", "/api"):
        return True
    if host_aware and rec["status"] == 200 and rec["ctype"] and not rec["ctype"].startswith("text/html"):
        return True
    return False


def referrer_domain(ref, own_host):
    if not ref or ref == "-":
        return None
    try:
        host = (urlsplit(ref).hostname or "").lower()
    except ValueError:
        return None
    if not host:
        return None
    if host.startswith("android-app://"):
        host = host.split("//", 1)[1]
    if host == ROOT_DOMAIN or host.endswith("." + ROOT_DOMAIN) or host == own_host:
        return None
    host = REFERRER_ALIASES.get(host, host)
    if host.startswith("www."):
        host = host[4:]
    if re.match(r"(.+\.)?google\.[a-z.]+$", host):
        host = "google"
    elif re.match(r"(.+\.)?bing\.com$", host):
        host = "bing"
    elif re.match(r"(.+\.)?(duckduckgo\.com|yandex\.[a-z]+|search\.brave\.com|yahoo\.com)$", host):
        host = host.split(".")[-2] if host.count(".") else host
    return host[:60]


class Geo:
    """Country codes from the local GeoIP database (geoip-bin). Cached per run only."""

    def __init__(self):
        self.cache = {}
        self.tools = {4: self._which("geoiplookup"), 6: self._which("geoiplookup6")}

    @staticmethod
    def _which(name):
        for d in ("/usr/bin", "/usr/local/bin", "/bin"):
            p = os.path.join(d, name)
            if os.access(p, os.X_OK):
                return p
        return None

    def country(self, ip):
        if ip in self.cache:
            return self.cache[ip]
        cc = "??"
        try:
            version = ipaddress.ip_address(ip).version
            tool = self.tools.get(version)
            if tool:
                out = subprocess.run([tool, ip], capture_output=True, text=True, timeout=5).stdout
                m = re.search(r":\s*([A-Z0-9]{2}),", out)
                if m and m.group(1) not in ("IP", "--"):
                    cc = m.group(1)
        except (ValueError, OSError, subprocess.SubprocessError):
            pass
        self.cache[ip] = cc
        return cc


class DayAgg:
    def __init__(self):
        self.views = 0
        self.visitors = set()
        self.bot_hits = 0
        self.ref_vis = defaultdict(set)
        self.sites = defaultdict(lambda: {"views": 0, "visitors": set(), "pages": defaultdict(lambda: [set(), 0]),
                                          "ref_vis": defaultdict(set)})
        self.ips = {}


def day_of(t):
    return t.astimezone(TZ).date()


def day_bounds(day):
    start = dt.datetime(day.year, day.month, day.day, tzinfo=TZ)
    return start, start + dt.timedelta(days=1)


def load_day(day):
    try:
        with open(os.path.join(DAYS_DIR, f"{day.isoformat()}.json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def top(counter, n):
    return dict(sorted(counter.items(), key=lambda kv: (-kv[1], kv[0]))[:n])


def collect(paths, parse, host_aware, wanted_days, geo):
    """Aggregate page views for the given days from one log source."""
    signals = defaultdict(set)   # day -> visitor keys that passed the real-browser check
    events = defaultdict(list)   # day -> page views (key, ip, host, path, referrer)
    bot_hits = Counter()
    for path in paths:
        for line in read_lines(path):
            rec = parse(line)
            if not rec:
                continue
            day = day_of(rec["t"])
            if day not in wanted_days:
                continue
            host = None
            if host_aware:
                host = norm_host(rec["host"])
                if not host:
                    continue
            key = (rec["ip"], rec["ua"])
            if not is_page_view(rec, host_aware):
                if is_browser_signal(rec, host_aware):
                    signals[day].add(key)
                elif rec["method"] == "GET" and BOT_RE.search(rec["ua"] or "-"):
                    bot_hits[day] += 1
                continue
            path_n = norm_path(rec["uri"])
            if host == ROOT_DOMAIN and (path_n == "/visitors" or path_n.startswith("/visitors/")):
                continue  # the owner's own dashboard
            events[day].append((key, rec["ip"], host, path_n, referrer_domain(rec["ref"], host)))

    days = defaultdict(DayAgg)
    unconfirmed = defaultdict(set)
    for day, evs in events.items():
        agg = days[day]
        agg.bot_hits = bot_hits[day]
        ok = signals[day]
        for key, ip, host, path_n, ref in evs:
            if key not in ok:
                unconfirmed[day].add(key)
                continue
            agg.views += 1
            agg.visitors.add(key)
            agg.ips[key] = ip
            if ref:
                agg.ref_vis[ref].add(key)
            if host:
                site = agg.sites[host]
                site["views"] += 1
                site["visitors"].add(key)
                page = site["pages"][path_n]
                page[0].add(key)
                page[1] += 1
                if ref:
                    site["ref_vis"][ref].add(key)
    out = {}
    for day, agg in days.items():
        countries = Counter()
        cc_of = {}
        for key in agg.visitors:
            cc = geo.country(agg.ips[key])
            cc_of[key] = cc
            countries[cc] += 1
        rec = {
            "visitors": len(agg.visitors),
            "views": agg.views,
            "bot_hits": agg.bot_hits,
            "unconfirmed": len(unconfirmed[day] - agg.visitors),
            "method": METHOD,
            "countries": top(countries, TOP_LIST),
            "referrers": top(Counter({r: len(v) for r, v in agg.ref_vis.items()}), TOP_LIST),
            "sites": {},
        }
        for host, s in agg.sites.items():
            pages = sorted(s["pages"].items(), key=lambda kv: (-kv[1][1], kv[0]))
            kept = {p: [len(v[0]), v[1]] for p, v in pages[:TOP_PAGES]}
            if len(pages) > TOP_PAGES:
                rest_vis = set().union(*(v[0] for _, v in pages[TOP_PAGES:]))
                kept["(other pages)"] = [len(rest_vis), sum(v[1] for _, v in pages[TOP_PAGES:])]
            sc = Counter(cc_of[k] for k in s["visitors"])
            rec["sites"][host] = {"visitors": len(s["visitors"]), "views": s["views"], "pages": kept,
                                  "countries": top(sc, 10),
                                  "referrers": top(Counter({r: len(v) for r, v in s["ref_vis"].items()}), 10)}
        out[day] = rec
    return out


def main():
    os.makedirs(DAYS_DIR, mode=0o700, exist_ok=True)
    os.makedirs(os.path.dirname(OUT_FILE), mode=0o755, exist_ok=True)
    geo = Geo()
    today = day_of(NOW)
    sources = [
        ("visitors", log_files("visitors"), parse_visitors, True),
        ("combined", log_files("access"), parse_combined, False),
    ]
    starts = {name: first_time(paths, parse) for name, paths, parse, _ in sources}
    visitors_start = starts["visitors"]

    candidates = set()
    for name, _, _, _ in sources:
        if starts[name]:
            d = day_of(starts[name])
            while d <= today:
                candidates.add(d)
                d += dt.timedelta(days=1)
    todo = set()
    for d in candidates:
        stored = load_day(d)
        if not (stored and stored.get("final") and stored.get("method") == METHOD):
            todo.add(d)

    per_source = {}
    for name, paths, parse, host_aware in sources:
        if not starts[name]:
            continue
        if name == "visitors":
            wanted = {d for d in todo if day_bounds(d)[1] > visitors_start}
        else:  # days the host-aware log does not reach, or reaches only part of
            wanted = {d for d in todo if not visitors_start or day_bounds(d)[0] < visitors_start}
        if not wanted:
            continue
        found = collect(paths, parse, host_aware, wanted, geo)
        for d, rec in found.items():
            start, end = day_bounds(d)
            rec["date"] = d.isoformat()
            rec["source"] = "host" if host_aware else "estimate"
            if starts[name] > start:
                rec["from"] = starts[name].astimezone(TZ).strftime("%H:%M")
            rec["final"] = NOW >= end + GRACE
            rec["updated"] = NOW.astimezone(TZ).isoformat(timespec="minutes")
        per_source[name] = found

    results = dict(per_source.get("combined", {}))
    for d, rec in per_source.get("visitors", {}).items():
        est = results.get(d)
        if rec.get("from") and est and not est.get("from"):
            # First day of host-aware logging: whole-site totals come from the full-day
            # combined log; the per-site and per-page breakdown starts at rec["from"].
            rec["sites_from"] = rec.pop("from")
            for k in ("visitors", "views", "countries", "referrers", "bot_hits", "unconfirmed"):
                rec[k] = est[k]
            rec["totals_estimated"] = True
        results[d] = rec

    for d, rec in results.items():
        stored = load_day(d)
        if stored and not stored.get("final") and stored.get("method") == METHOD:
            # Never let a later run lose data because older lines rotated away.
            if stored.get("source") == "host" and rec["source"] != "host":
                continue
            if stored.get("views", 0) > rec["views"] and not rec["final"]:
                continue
        tmp = os.path.join(DAYS_DIR, f".{d.isoformat()}.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(rec, f, separators=(",", ":"), sort_keys=True)
        os.replace(tmp, os.path.join(DAYS_DIR, f"{d.isoformat()}.json"))

    days = []
    for path in sorted(glob.glob(os.path.join(DAYS_DIR, "*.json"))):
        try:
            with open(path, encoding="utf-8") as f:
                days.append(json.load(f))
        except (OSError, ValueError):
            continue
    host_days = [d["date"] for d in days if d.get("source") == "host"]
    data = {
        "generated": NOW.astimezone(TZ).isoformat(timespec="minutes"),
        "timezone": "Asia/Riyadh (UTC+3)",
        "today": today.isoformat(),
        "host_tracking_since": host_days[0] if host_days else None,
        "geoip": bool(geo.tools[4]),
        "days": days,
    }
    tmp = OUT_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT_FILE)
    print(f"visitors: {len(results)} day(s) updated, {len(days)} day(s) total")


if __name__ == "__main__":
    main()
