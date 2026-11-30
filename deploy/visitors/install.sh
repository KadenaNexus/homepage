#!/usr/bin/env bash
# One-time setup (safe to re-run) for https://kadena.ws/visitors/ on the kadena.ws server.
#   sudo bash deploy/visitors/install.sh
# 1. Asks for the page's username and password (stored only as a hash on this server).
# 2. Adds a second nginx access log with the host name (visitors.log).
# 3. Password-protects /visitors/ in the kadena.ws server block.
# 4. Installs the collector and a timer that updates the numbers every 30 minutes.
# Every nginx change is backed up and rolled back if `nginx -t` fails.
set -Eeuo pipefail
umask 022

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "Run with sudo (or as root)."
src=$(dirname -- "$(readlink -f -- "$0")")
for f in visitors_stats.py nginx-log-format.conf nginx-location.conf kadena-visitors.service kadena-visitors.timer; do
    [[ -f "$src/$f" ]] || die "Missing $src/$f"
done
command -v nginx >/dev/null || die "nginx not found"
command -v python3 >/dev/null || die "python3 not found"
command -v openssl >/dev/null || die "openssl not found"

htpasswd_file=/etc/nginx/kadena-visitors.htpasswd
log_conf=/etc/nginx/conf.d/kadena-visitors-log.conf
snippet=/etc/nginx/snippets/kadena-visitors.conf
include_line='    include /etc/nginx/snippets/kadena-visitors.conf;'

# Find the HTTPS server block for the bare kadena.ws host.
mapfile -t vhosts < <(grep -lE '^\s*server_name\s+kadena\.ws\s*;' /etc/nginx/sites-enabled/* 2>/dev/null || true)
[[ ${#vhosts[@]} -eq 1 ]] || die "Expected one nginx site with 'server_name kadena.ws;', found ${#vhosts[@]}: ${vhosts[*]:-none}"
vhost=$(readlink -f -- "${vhosts[0]}")
[[ $(grep -cE '^\s*server_name\s+kadena\.ws\s*;' "$vhost") -eq 1 ]] || die "More than one 'server_name kadena.ws;' line in $vhost"
echo "kadena.ws nginx site: $vhost"

# 1. Username and password
if [[ -s "$htpasswd_file" ]]; then
    read -rp "A password is already set for the visitors page. Keep it? [Y/n] " keep
    [[ "${keep:-Y}" =~ ^[Nn] ]] && set_pw=1 || set_pw=0
else
    set_pw=1
fi
if [[ $set_pw -eq 1 ]]; then
    read -rp "Username for kadena.ws/visitors [naif]: " user
    user=${user:-naif}
    [[ "$user" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "Use letters, digits, dot, dash or underscore for the username."
    while true; do
        read -rsp "New password (12+ characters, not shown): " pw1; echo
        read -rsp "Repeat the password: " pw2; echo
        [[ "$pw1" == "$pw2" ]] || { echo "The two passwords differ. Try again."; continue; }
        [[ ${#pw1} -ge 12 ]] || { echo "Use at least 12 characters. Try again."; continue; }
        break
    done
    hash=$(printf '%s' "$pw1" | openssl passwd -apr1 -stdin)
    unset pw1 pw2
    tmp=$(mktemp)
    printf '%s:%s\n' "$user" "$hash" > "$tmp"
    install -o root -g www-data -m 640 "$tmp" "$htpasswd_file"
    rm -f "$tmp"
    echo "Password saved (as a hash) in $htpasswd_file"
fi

# 2. Collector files and state
install -d -m 755 /opt/kadena-visitors /var/lib/kadena-visitors /var/lib/kadena-visitors/www
install -d -m 700 /var/lib/kadena-visitors/days
install -m 755 "$src/visitors_stats.py" /opt/kadena-visitors/visitors_stats.py

# 3. nginx, with backup and rollback
backup=/root/kadena-visitors-backup-$(date +%Y%m%d-%H%M%S)
mkdir -p "$backup"
cp -a -- "$vhost" "$backup/"
[[ -f "$log_conf" ]] && cp -a -- "$log_conf" "$backup/"
[[ -f "$snippet" ]] && cp -a -- "$snippet" "$backup/"
rollback() {
    echo "nginx test failed; restoring the previous configuration from $backup" >&2
    cp -a -- "$backup/$(basename -- "$vhost")" "$vhost"
    if [[ -f "$backup/$(basename -- "$log_conf")" ]]; then cp -a -- "$backup/$(basename -- "$log_conf")" "$log_conf"; else rm -f -- "$log_conf"; fi
    if [[ -f "$backup/$(basename -- "$snippet")" ]]; then cp -a -- "$backup/$(basename -- "$snippet")" "$snippet"; else rm -f -- "$snippet"; fi
    nginx -t && systemctl reload nginx
    exit 1
}
install -m 644 "$src/nginx-log-format.conf" "$log_conf"
install -m 644 "$src/nginx-location.conf" "$snippet"
if ! grep -qF 'snippets/kadena-visitors.conf' "$vhost"; then
    sed -i -E "/^\s*server_name\s+kadena\.ws\s*;/a\\
$include_line" "$vhost"
fi
nginx -t || rollback
systemctl reload nginx
echo "nginx reloaded. Backup of the previous files: $backup"

own_logs=$(grep -lE '^\s*access_log\s' /etc/nginx/sites-enabled/* 2>/dev/null || true)
if [[ -n "$own_logs" ]]; then
    echo "NOTE: these sites set their own access_log, so they are not counted until they also log to visitors.log:"
    printf '  %s\n' $own_logs
fi

# 4. Timer
install -m 644 "$src/kadena-visitors.service" /etc/systemd/system/kadena-visitors.service
install -m 644 "$src/kadena-visitors.timer" /etc/systemd/system/kadena-visitors.timer
systemctl daemon-reload
systemctl enable --now kadena-visitors.timer >/dev/null
systemctl start kadena-visitors.service
journalctl -u kadena-visitors.service -n 3 --no-pager -o cat || true
command -v geoiplookup >/dev/null || echo "NOTE: geoiplookup is missing, so countries show as unknown (apt install geoip-bin geoip-database)."

echo
echo "Done. Open https://kadena.ws/visitors/ and sign in with the username and password you just set."
echo "Per-site and per-page numbers start now; earlier days show whole-site estimates from the old log."
