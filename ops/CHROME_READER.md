# Chrome page reader

`ops/chrome_reader.mjs` is a small HTTP service for pages that refuse plain HTTP readers. The web app uses it as its
third reader: the direct reader first (`lib/scan/fetch-page.ts`), then the keyless public reader
(`lib/search/public-reader.ts`), then this one (`lib/search/chrome-reader.ts`), and only when
`DAZL_CHROME_READER_URL` names the service. Unset, nothing changes.

    POST /read   {"url": "https://example.com/team"}
    200          {"ok": true, "url", "final_url", "status", "title", "text", "links", "truncated", "cached", "ms"}
    200          {"ok": false, "error": "blocked" | "robots" | "refused_address" | "empty" | "http_error" | "timeout" | "busy" | "error"}
    GET  /health {"ok": true, "cached", "loading", "waiting", "asked", "loaded"}

## What it does and refuses to do

- Loads the page in headless Chrome (`/opt/google/chrome/chrome`, sandbox on) with an ordinary Chrome user agent, waits
  for the network to go quiet (15 seconds at most), returns the title and the visible text, cut at 200 KB, and up to
  200 links. Pictures, video and fonts are not downloaded. Each page gets a fresh private context: no cookies kept.
- Two pages at once (three at most), 20 waiting at most (then `busy`), three seconds between two pages of one website.
- A page read is answered from memory for six hours; a failure for ten minutes; 200 pages kept.
- robots.txt is obeyed: the rules for every reader (`*`) and any that name `dazl`. A robots.txt that cannot be fetched
  because the server is failing means the website is left alone for ten minutes.
- Only public websites. The page address, the address after redirects and every request the page makes are checked, and
  every connection Chrome opens goes through a proxy inside the service that resolves the name itself, refuses unless
  every address is public, and connects to the address it checked. Loopback, private, link-local, carrier-NAT and
  metadata addresses are refused in both address families.
- It solves no puzzle and forges nothing. A website that shows a browser check which does not clear by itself in a few
  seconds is reported as `blocked`.

## Measured, 2026-12-13, from the OVH server

"Blocked" means both existing readers failed on the address in the same run.

| Website | Direct reader | Public reader | Chrome reader |
| --- | --- | --- | --- |
| https://www.cbre.ca/ | blocked | nothing | read, 3,474 characters |
| https://www.remax.ca/ | blocked | nothing | read, 5,186 characters |
| https://www.zolo.ca/ | blocked | nothing | read, 13,086 characters |
| https://www.remaxaboutowne.com | blocked | nothing | **blocked**: Cloudflare browser check that does not clear (also not in a windowed Chrome) |
| https://onereal.ca | blocked | nothing | **blocked**: the site's load balancer answers 403 to this server whatever the browser |
| https://www.kw.com/, https://www.colliers.com/en-ca, https://www.rew.ca/, https://www.staples.ca/ | blocked | nothing | blocked (browser check) |
| https://www.homestars.com/ | blocked | nothing | blocked through the service; read (6,621 characters) by the same Chrome without the address-checking proxy |
| https://www.yelp.ca/ | blocked | read | not read: robots.txt disallows it |

Three of the ten websites that both readers failed on were read (Yelp is listed for the robots.txt rule only). The server's address is in France and belongs to a
hosting company; the two named websites refuse it before any page is served, and a browser cannot change that.
HomeStars shows the cost of the proxy: Chrome cannot use HTTP/3 through it, and that website challenges a browser that
does not. The proxy stays, because without it a public page can redirect the browser to a private address.

## Putting it live (operator)

On the OVH server, as `ubuntu`:

    mkdir -p ~/dazl-chrome-reader && cd ~/dazl-chrome-reader
    npm init -y >/dev/null && npm install --no-audit --no-fund --ignore-scripts playwright-core@1.66.0
    cp <release>/ops/chrome_reader.mjs ~/dazl-chrome-reader/
    cp <release>/ops/dazl-chrome-reader.service ~/.config/systemd/user/
    systemctl --user daemon-reload && systemctl --user enable --now dazl-chrome-reader.service
    curl -s http://127.0.0.1:48904/health
    curl -s -X POST http://127.0.0.1:48904/read -d '{"url":"https://www.cbre.ca/"}' | head -c 300

Carry the port to the web server: add `-R 127.0.0.1:18904:127.0.0.1:48904` to the `ssh` line in
`~/.config/systemd/user/dazl-buyer-tunnel.service`, then `systemctl --user daemon-reload && systemctl --user restart dazl-buyer-tunnel.service`
(this drops the search link for a few seconds). On the web server set `DAZL_CHROME_READER_URL=http://127.0.0.1:18904`
and restart the web app. To switch it off again, unset the variable.

Tests: `node --test ops/chrome_reader.test.mjs` (15 tests; the last drives real Chrome and is skipped where Chrome or
playwright-core is missing) and `web/test/chrome-reader.test.ts`.
