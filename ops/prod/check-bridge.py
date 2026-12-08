#!/usr/bin/env python3
"""GetFoolish/dazl-qa#49: after a switch, do the home page's searches reach the release that is now live? Run by deploy-prod.sh after it
switches Caddy (a failure switches back) and after a rollback.

The home page (repo GetFoolish/dazl-next, unit dazl-next-compat on 127.0.0.1:3110, "the bridge") carries a visitor's search into this app on
loopback, not through Caddy. It had one app port fixed in its unit file, so after every deploy it kept sending searches to the PREVIOUS
release, which the deploy leaves running as the rollback target: a deployed fix to search did not reach home-page customers. The bridge now
reads the live port from the file Caddy reads (the same reverse_proxy line this deploy rewrites) for every request, and answers
GET /live-app with {"port": <the app port a search would go to now>, "commit": <what that port's /api/health reports>}, or 503 with the
reason when nothing says which release is live. This asks it and compares. It starts no search and costs nothing.

usage: check-bridge.py <bridge-url> <40-hex commit> [port]   exit 0 = the bridge reaches that commit (and port); 1 = it does not, the reason
                                                              printed; 2 = bad usage
       check-bridge.py <bridge-url> --show                    prints what the bridge reaches; always exit 0 (for --status)
The bridge URL must be loopback (http://127.0.0.1:<port>). Python standard library only.
"""
import http.client
import json
import os
import re
import sys
import time

TIMEOUT = 8
ROUTE = '/live-app'
TRIES = int(os.environ.get('BRIDGE_CHECK_TRIES', '5'))       # the bridge reads the port per request, so one try should do; the rest
WAIT_S = float(os.environ.get('BRIDGE_CHECK_WAIT_S', '2'))   # cover a release that is slow to answer its first health read
COMMIT = re.compile(r'[0-9a-f]{40}\Z')
BRIDGE = re.compile(r'http://(127\.0\.0\.1):([1-9][0-9]{1,4})/?\Z')   # the bridge answers only this name (its Host check), not localhost


def ask(host, port):
    """(reached, problem): reached = (commit, port) when the bridge names a release, else None with the reason."""
    conn = http.client.HTTPConnection(host, port, timeout=TIMEOUT)
    try:
        conn.request('GET', ROUTE, headers={'Host': f'{host}:{port}', 'Accept': 'application/json', 'User-Agent': 'dazl-deploy-check/1'})
        reply = conn.getresponse()
        status, raw = reply.status, reply.read(65536)
    except Exception as e:  # noqa: BLE001 - any failure to answer is a failed check, with its class named
        return None, f'nothing answers on http://{host}:{port}{ROUTE} ({type(e).__name__}): is dazl-next-compat running?'
    finally:
        conn.close()
    try:
        row = json.loads(raw)
    except ValueError:
        row = None
    if not isinstance(row, dict):
        row = {}
    if status in (401, 404):
        return None, (f'the bridge on :{port} has no {ROUTE} ({status}): its release is from before it followed the live app, so its app '
                      f'port is fixed in its unit file. Release the home page (GetFoolish/dazl-next ops/release.sh) first')
    if status != 200:
        reason = row.get('reason') if isinstance(row.get('reason'), str) else 'no reason given'
        return None, f'the bridge reaches no app release ({status}: {reason[:300]})'
    commit, app_port = row.get('commit'), row.get('port')
    if not isinstance(commit, str) or not COMMIT.match(commit) or type(app_port) is not int:
        return None, f'{ROUTE} on :{port} did not answer with a port and a commit'
    return (commit, app_port), ''


def main(argv):
    m = BRIDGE.match(argv[0]) if argv else None
    show = argv[1:] == ['--show']
    if not m or not (show or (len(argv) in (2, 3) and COMMIT.match(argv[1]) and (len(argv) == 2 or re.match(r'[1-9][0-9]{1,4}\Z', argv[2])))):
        print(__doc__.strip().split('usage: ')[1].join(('usage: ', '')), file=sys.stderr)
        return 2
    host, port = m.group(1), int(m.group(2))
    if show:
        reached, problem = ask(host, port)
        print(f'reaches {reached[0]} on :{reached[1]}' if reached else problem)
        return 0
    want, want_port = argv[1], int(argv[2]) if len(argv) == 3 else None
    problem = ''
    for t in range(1, TRIES + 1):
        reached, problem = ask(host, port)
        if reached:
            if reached[0] == want and want_port in (None, reached[1]):
                print(f'bridge ok: home-page searches reach {want} on :{reached[1]} (asked {ROUTE} on :{port})')
                return 0
            problem = (f'home-page searches reach {reached[0]} on :{reached[1]}, not the live release {want}'
                       + (f' on :{want_port}' if want_port else ''))
        if t < TRIES:
            time.sleep(WAIT_S)
    print(f'bridge check FAILED: {problem}')
    return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
