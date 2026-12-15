import unittest
from unittest.mock import Mock

from check_stripe_sandbox import check, EVENTS


class SandboxTests(unittest.TestCase):
    def setUp(self):
        self.env = dict(STRIPE_SECRET_KEY="sk_test_example", STRIPE_PRICE_PRO="price_Test",
                        STRIPE_WEBHOOK_SECRET="whsec_example", PUBLIC_BASE_URL="https://staging.dazl.ai")
        self.price = dict(id="price_Test", livemode=False, active=True, currency="usd", unit_amount=4900,
                          recurring=dict(interval="month", interval_count=1, usage_type="licensed"),
                          product=dict(name="dazl Pro", active=True))
        self.endpoint = dict(url="https://staging.dazl.ai/api/billing/webhook", status="enabled",
                             livemode=False, enabled_events=list(EVENTS))

    def run_check(self):
        get = Mock(side_effect=[self.price, dict(data=[self.endpoint])])
        check(self.env, get)
        self.assertEqual(get.call_count, 2)

    def test_valid(self):
        self.run_check()
        self.endpoint["enabled_events"] = ["*"]
        self.run_check()

    def test_restricted_app_key_can_use_separate_verification_key(self):
        app_key = "rk_test_app"
        check_key = "rk_test_verifier"

        def get(path, key):
            if key != check_key:
                raise ValueError("Stripe returned HTTP 403")
            return self.price if path.startswith("prices/") else dict(data=[self.endpoint])

        check({**self.env, "STRIPE_SECRET_KEY": app_key, "STRIPE_SANDBOX_CHECK_KEY": check_key}, get)

    def test_live_verification_key_is_refused_without_network(self):
        get = Mock()
        with self.assertRaisesRegex(ValueError, "verification key.*test mode"):
            check({**self.env, "STRIPE_SANDBOX_CHECK_KEY": "rk_live_verifier"}, get)
        get.assert_not_called()

    def test_staging_alias_on_next_page(self):
        self.endpoint["url"] = "https://staging.dazl.ai/api/stripe"
        get = Mock(side_effect=[self.price, dict(data=[dict(id="we_Test")], has_more=True),
                                dict(data=[self.endpoint])])
        check(self.env, get)
        self.assertTrue(get.call_args.args[0].endswith("starting_after=we_Test"))

    def test_unsafe_config_never_calls_stripe(self):
        for key, value in [("STRIPE_SECRET_KEY", "sk_live_example"), ("STRIPE_PRICE_PRO", "../customers"),
                           ("PUBLIC_BASE_URL", "https://dazl.ai"), ("STRIPE_WEBHOOK_SECRET", "")]:
            get = Mock()
            with self.assertRaises(ValueError):
                check({**self.env, key: value}, get)
            get.assert_not_called()

    def test_wrong_product_or_price(self):
        for change in [dict(currency="cad", unit_amount=9900), dict(unit_amount=9900), dict(active=False),
                       dict(livemode=True), dict(product=dict(name="other", active=True)),
                       dict(recurring=None), dict(recurring={**self.price["recurring"], "interval_count": 2})]:
            with self.assertRaises(ValueError):
                check(self.env, Mock(return_value={**self.price, **change}))

    def test_wrong_destination_or_missing_event(self):
        for change in [dict(url="https://dazl.ai/api/billing/webhook"), dict(status="disabled"),
                       dict(livemode=True), dict(enabled_events=["checkout.session.completed"])]:
            with self.assertRaises(ValueError):
                check(self.env, Mock(side_effect=[self.price, dict(data=[{**self.endpoint, **change}])]))


if __name__ == "__main__":
    unittest.main()
