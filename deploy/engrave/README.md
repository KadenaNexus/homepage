# kadena.ws/engrave

Password-protected page for writing a short message into a Kadena mainnet transaction.

- `site/engrave/index.html` is the page. It deploys with the rest of the site.
- `nginx-location.conf` protects `/engrave/` with a username and password.
- `install.sh` is the one-time setup, run as root on the kadena.ws server. It can reuse
  the visitors page login, and backs up and rolls back nginx if `nginx -t` fails.

## Setup (once, on the server)

    git clone --depth 1 -b main https://github.com/KadenaNexus/homepage.git /root/homepage-engrave
    bash /root/homepage-engrave/deploy/engrave/install.sh

Change the password later: run `install.sh` again and answer `n` to "Keep it?".
