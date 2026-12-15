"""Read staging Stripe configuration without enabling billing or testing delivery.

When the app uses a restricted key, supply STRIPE_SANDBOX_CHECK_KEY for this
command. Use a key from the same test sandbox with read access to Prices,
Products and Webhook Endpoints. The app credential retains its existing scope.
"""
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
    app_key = env.get("STRIPE_SECRET_KEY", "")
    key = env.get("STRIPE_SANDBOX_CHECK_KEY", app_key)
    price_id = env.get("STRIPE_PRICE_PRO", "")
    if not re.fullmatch(r"(sk|rk)_test_[a-zA-Z0-9]+", app_key):
        raise ValueError("A Stripe test key is required.")
    if not re.fullmatch(r"(sk|rk)_test_[a-zA-Z0-9]+", key):
        raise ValueError("The Stripe sandbox verification key must be in test mode.")
    if not re.fullmatch(r"price_[a-zA-Z0-9]+", price_id):
        raise ValueError("Missing or invalid Pro price ID.")
    if env.get("PUBLIC_BASE_URL", "").rstrip("/") != ORIGIN:
        raise ValueError("Expected staging.dazl.ai as the public base URL.")
    if not re.fullmatch(r"whsec_[a-zA-Z0-9]+", env.get("STRIPE_WEBHOOK_SECRET", "")):
        raise ValueError("Missing or invalid webhook secret format.")

    price = get(f"prices/{price_id}?expand%5B%5D=product", key)
    product = price.get("product")
    cycle = price.get("recurring") or {}
    if not (price.get("id") == price_id and price.get("livemode") is False and price.get("active") is True
            and isinstance(product, dict) and product.get("active") is True and product.get("name") == "dazl Pro"
            and price.get("currency") == "usd" and price.get("unit_amount") == 4900
            and cycle.get("interval") == "month" and cycle.get("interval_count") == 1
            and cycle.get("usage_type") == "licensed"):
        raise ValueError("Expected active sandbox dazl Pro at USD 49 per month.")

    path = "webhook_endpoints?limit=100"
    while True:
        page = get(path, key)
        for endpoint in page["data"]:
            events = endpoint.get("enabled_events") or []
            if (endpoint.get("url") in (ORIGIN + "/api/billing/webhook", ORIGIN + "/api/stripe")
                    and endpoint.get("status") == "enabled"
                    and endpoint.get("livemode") is False and ("*" in events or EVENTS.issubset(events))):
                return
        if not page.get("has_more") or not page["data"]:
            raise ValueError("Missing enabled staging sandbox webhook with all required billing events.")
        cursor = page["data"][-1]["id"]
        if not re.fullmatch(r"we_[A-Za-z0-9]+", cursor) or path.endswith("=" + cursor):
            raise ValueError("Unexpected webhook page cursor.")
        path = "webhook_endpoints?limit=100&starting_after=" + cursor


if __name__ == "__main__":
    try:
        check(os.environ)
    except (OSError, http.client.HTTPException, KeyError, TypeError, AttributeError, json.JSONDecodeError):
        sys.exit("Stripe check failed. Check network access and response format.")
    except ValueError as exc:
        sys.exit(str(exc))
    print("Sandbox price and destination match. Still verify signed delivery with a test checkout.")
