# kadena.ws/visitors

A password-protected page with daily visitors for the whole site, each subdomain
and each page. Nothing is sent to any outside analytics service; the numbers come
from the server's own nginx logs.

- `site/visitors/index.html` is the page. It deploys with the rest of the site.
- `visitors_stats.py` runs on the server every 30 minutes and writes
  `/var/lib/kadena-visitors/www/data.json`, which nginx serves at
  `/visitors/data.json` behind the same password.
- `install.sh` is the one-time setup, run as root on the server.

## Setup (once, on the server)

    git clone --depth 1 https://github.com/KadenaNexus/homepage.git /root/homepage-visitors
    bash /root/homepage-visitors/deploy/visitors/install.sh

It asks for a username and password (stored only as a hash in
`/etc/nginx/kadena-visitors.htpasswd`), adds a second nginx access log with the
site name (`/var/log/nginx/visitors.log`), protects `/visitors/` in the kadena.ws
server block, and starts the `kadena-visitors.timer`. Every nginx change is backed
up under `/root/kadena-visitors-backup-*` and rolled back if `nginx -t` fails.
Running it again updates the collector and can keep or change the password.

## Notes

- Per-site and per-page numbers start when the new log starts. Earlier days (as far
  back as the rotated logs go, usually 14 days) show whole-site estimates only,
  because the default nginx log does not record the site name.
- Finished days are frozen in `/var/lib/kadena-visitors/days/`, so history keeps
  growing after the raw logs rotate away. Only counts are stored.
- Change the password later: run `install.sh` again and answer `n` to "Keep it?".
- Check the timer: `systemctl list-timers kadena-visitors.timer` and
  `journalctl -u kadena-visitors -n 20`.
