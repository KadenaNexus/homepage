#!/usr/bin/env bash
# One-time setup (safe to re-run) that password-protects https://kadena.ws/engrave/.
#   sudo bash deploy/engrave/install.sh
# 1. Sets the page's username and password (stored only as a hash on this server).
#    It can reuse the login of the visitors page.
# 2. Adds the protected location to the kadena.ws nginx server block.
# Every nginx change is backed up and rolled back if `nginx -t` fails.
set -Eeuo pipefail
umask 022

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "Run with sudo (or as root)."
src=$(dirname -- "$(readlink -f -- "$0")")
[[ -f "$src/nginx-location.conf" ]] || die "Missing $src/nginx-location.conf"
command -v nginx >/dev/null || die "nginx not found"
command -v openssl >/dev/null || die "openssl not found"

htpasswd_file=/etc/nginx/kadena-engrave.htpasswd
visitors_file=/etc/nginx/kadena-visitors.htpasswd
snippet=/etc/nginx/snippets/kadena-engrave.conf
include_line='    include /etc/nginx/snippets/kadena-engrave.conf;'

mapfile -t vhosts < <(grep -lE '^\s*server_name\s+kadena\.ws\s*;' /etc/nginx/sites-enabled/* 2>/dev/null || true)
[[ ${#vhosts[@]} -eq 1 ]] || die "Expected one nginx site with 'server_name kadena.ws;', found ${#vhosts[@]}: ${vhosts[*]:-none}"
vhost=$(readlink -f -- "${vhosts[0]}")
[[ $(grep -cE '^\s*server_name\s+kadena\.ws\s*;' "$vhost") -eq 1 ]] || die "More than one 'server_name kadena.ws;' line in $vhost"
echo "kadena.ws nginx site: $vhost"

# 1. Username and password
new_login() {
    local user pass pass2 tmp
    read -r -p "Username for kadena.ws/engrave/: " user
    [[ "$user" =~ ^[A-Za-z0-9._-]{3,32}$ ]] || die "Username: 3-32 letters, numbers, dot, dash or underscore."
    read -r -s -p "Password (at least 10 characters): " pass; echo
    read -r -s -p "Same password again: " pass2; echo
    [[ "$pass" == "$pass2" ]] || die "The passwords do not match."
    [[ ${#pass} -ge 10 ]] || die "Use at least 10 characters."
    tmp=$(mktemp)
    printf '%s:%s\n' "$user" "$(printf '%s' "$pass" | openssl passwd -apr1 -stdin)" > "$tmp"
    install -o root -g www-data -m 640 "$tmp" "$htpasswd_file"; rm -f -- "$tmp"
    echo "Password saved (as a hash) in $htpasswd_file"
}
if [[ -s "$htpasswd_file" ]]; then
    read -r -p "A login for this page already exists. Keep it? [Y/n] " a
    [[ "${a:-y}" =~ ^[Nn] ]] && new_login
elif [[ -s "$visitors_file" ]]; then
    read -r -p "Use the same login as the visitors page? [Y/n] " a
    if [[ "${a:-y}" =~ ^[Nn] ]]; then new_login
    else install -o root -g www-data -m 640 "$visitors_file" "$htpasswd_file"; echo "Using the visitors page login."; fi
else
    new_login
fi

# 2. nginx, with backup and rollback
backup=/root/kadena-engrave-backup-$(date +%Y%m%d-%H%M%S)
mkdir -p "$backup"
cp -a -- "$vhost" "$backup/"
[[ -f "$snippet" ]] && cp -a -- "$snippet" "$backup/"
rollback() {
    echo "nginx test failed; restoring the previous configuration from $backup" >&2
    cp -a -- "$backup/$(basename -- "$vhost")" "$vhost"
    if [[ -f "$backup/$(basename -- "$snippet")" ]]; then cp -a -- "$backup/$(basename -- "$snippet")" "$snippet"; else rm -f -- "$snippet"; fi
    nginx -t && systemctl reload nginx
    exit 1
}
install -m 644 "$src/nginx-location.conf" "$snippet"
if ! grep -qF 'snippets/kadena-engrave.conf' "$vhost"; then
    sed -i -E "/^\s*server_name\s+kadena\.ws\s*;/a\\
$include_line" "$vhost"
fi
nginx -t || rollback
systemctl reload nginx
echo "nginx reloaded. Backup of the previous files: $backup"
code=$(curl -s -o /dev/null -w '%{http_code}' https://kadena.ws/engrave/ || true)
echo "Check without a password: https://kadena.ws/engrave/ answers $code (401 means protected)."
