#!/usr/bin/env bash
# #2169: people who only share a mailbox provider each get their own free search; a proven company still shares one.
# The release that is live is the commit under check, and that commit carries the rule: a domain is held to one trial
# only on evidence it is one company's own, with a daily limit on new accounts at an unlisted domain. What this cannot
# show from outside is two real accounts at one provider each running a search (GetFoolish/dazl-qa#1 stays open until
# someone does that on production).
set -euo pipefail
node ops/health-smoke.mjs "$BASE_URL" "$SHA" 30000 || { echo "FAIL: $BASE_URL is not healthy on $SHA"; exit 1; }
has() { git grep -q -F -e "$2" "$SHA" -- "$1" 2>/dev/null || { echo "$1 in $SHA lacks: $2"; exit 1; }; }
has web/lib/billing/trial-budget.ts "companyDomainUsed"
has web/lib/billing/trial-budget.ts "DAZL_TRIAL_NEW_ACCOUNTS_PER_DOMAIN_DAY"
has web/test/trial-shared-mailbox-domain.test.ts "sapo.pt"
echo "live commit $SHA carries the shared-mailbox free-search rule"
