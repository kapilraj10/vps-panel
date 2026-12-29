# Customer domains (example.com) by nameservers

## Once: connect Cloudflare (super admin, Domains page)

Cloudflare → My Profile → API Tokens → Create Token → Custom token, with:

- Account · Cloudflare Tunnel · Edit
- Zone · Zone · Edit
- Zone · DNS · Edit
- Zone Resources: **All zones from an account** (creating new zones needs this)

Paste it on the Domains page. The panel finds the account and the running tunnel, and stores the token encrypted
(`settings.cloudflare`). `CF_API_TOKEN` / `CF_ACCOUNT_ID` / `CF_TUNNEL_ID` in `.env` still work and win.

## What a customer does

1. Domains → type `example.com`, pick the app, Connect domain (`www` is included).
2. Set the two shown nameservers at the registrar.
3. Nothing more. The panel checks every 2 minutes (`ZONE_CHECK_MS`); when Cloudflare reports the zone active it adds the
   tunnel route and DNS record, and Cloudflare issues the certificate.

## Rules (`backend/zones.js`, `backend/domains.js`, migration 12 `domain_zones`)

- Only the owner of a domain can change its nameservers, so that is the ownership proof. No admin approval, and nothing
  is routed before it. Another customer cannot use a domain that is already connected.
- Names inside zones the platform already had (e.g. `x.sampannatech.online`) keep the TXT proof + admin approval.
- MX, TXT and common address records (www, mail, ftp, ...) are copied first, so e-mail keeps working. Unusual names
  cannot be discovered by DNS; the page says so. Connecting an exact name replaces its copied address record.
- A customer can have 5 domains waiting. A domain that never switched is removed from Cloudflare when it is deleted;
  an active one stays, because the domain's DNS runs on it.
- Apps on a customer's own VPS keep the TXT + A record flow.
