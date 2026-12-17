"""Run on staging with the app environment. GET only. Does not verify delivery or enable billing."""
import http.client
import json
import os
import re
import sys

ORIGIN = "https://staging.dazl.ai"
EVENTS = {"checkout.session.completed", "checkout.session.async_payment_succeeded",
          "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
          "invoice.payment_failed", "charge.refunded"}


def stripe_get(path, key):
    # Fixed host, no redirects, never output the response or request headers.
    conn = http.client.HTTPSConnection("api.stripe.com", timeout=10)
    try:
        conn.request("GET", "/v1/" + path, headers={"Authorization": "Bearer " + key})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError(f"Stripe returned HTTP {response.status}. Check test key permissions and price ID.")
        return json.load(response)
    finally:
        conn.close()


def check(env, get=stripe_get):
    """Verify the sandbox inventory and report whether the supplied staging settings enable checkout."""
    if env.get("DAZL_ENV") != "staging":
        raise ValueError("Expected the staging runtime (DAZL_ENV=staging).")
    key = env.get("STRIPE_SECRET_KEY", "")
    price_id = env.get("STRIPE_PRICE_PRO", "")
    if not re.fullmatch(r"(sk|rk)_test_[a-zA-Z0-9]+", key):
        raise ValueError("A Stripe test key is required.")
    if not re.fullmatch(r"price_[a-zA-Z0-9]+", price_id):
        raise ValueError("Missing or invalid Pro price ID.")
    if env.get("PUBLIC_BASE_URL", "").rstrip("/") != ORIGIN:
        raise ValueError("Expected staging.dazl.ai as the public base URL.")
    if not re.fullmatch(r"whsec_[a-zA-Z0-9]+", env.get("STRIPE_WEBHOOK_SECRET", "")):
        raise ValueError("Missing or invalid webhook secret format.")

    # Optional separate read-only key. Never change the app's runtime permissions.
    if "STRIPE_VERIFY_KEY" in env:
        key = env["STRIPE_VERIFY_KEY"]
        if not re.fullmatch(r"rk_test_[a-zA-Z0-9]+", key):
            raise ValueError("Verification requires a restricted test key.")
    price = get(f"prices/{price_id}?expand%5B%5D=product", key)
    product = price.get("product")
    cycle = price.get("recurring") or {}
    if not (price.get("id") == price_id and price.get("livemode") is False and price.get("active") is True
            and isinstance(product, dict) and product.get("active") is True and product.get("name") == "dazl Pro"
            and price.get("type") == "recurring" and price.get("billing_scheme") == "per_unit"
            and price.get("currency") == "usd" and price.get("unit_amount") == 4900
            and price.get("transform_quantity") is None and price.get("custom_unit_amount") is None
            and cycle.get("interval") == "month" and cycle.get("interval_count") == 1
            and cycle.get("usage_type") == "licensed"):
        raise ValueError("Expected active sandbox dazl Pro at a fixed USD 49 per month.")

    path = "webhook_endpoints?limit=100"
    seen_cursors = set()
    while True:
        page = get(path, key)
        for endpoint in page["data"]:
            events = endpoint.get("enabled_events")
            if not isinstance(events, list) or not all(isinstance(event, str) for event in events):
                continue
            if (endpoint.get("url") in (ORIGIN + "/api/billing/webhook", ORIGIN + "/api/stripe")
                    and endpoint.get("status") == "enabled"
                    and endpoint.get("livemode") is False and ("*" in events or EVENTS.issubset(events))):
                return env.get("BILLING_AVAILABLE") == "1"
        if not page.get("has_more") or not page["data"]:
            raise ValueError("Missing enabled staging sandbox webhook with all required billing events.")
        cursor = page["data"][-1]["id"]
        if not re.fullmatch(r"we_[A-Za-z0-9]+", cursor) or cursor in seen_cursors:
            raise ValueError("Unexpected webhook page cursor.")
        seen_cursors.add(cursor)
        path = "webhook_endpoints?limit=100&starting_after=" + cursor


if __name__ == "__main__":
    try:
        checkout_enabled = check(os.environ)
    except (OSError, http.client.HTTPException, KeyError, TypeError, AttributeError, json.JSONDecodeError):
        sys.exit("Stripe check failed. Check network access and response format.")
    except ValueError as exc:
        sys.exit(str(exc))
    print("Sandbox price and destination match.")
    if checkout_enabled:
        print("The supplied staging settings enable test checkout. Verify signed delivery separately.")
    else:
        print("Test checkout is disabled in the supplied staging settings.")
