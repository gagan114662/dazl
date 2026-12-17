import unittest
from unittest.mock import Mock

from check_stripe_sandbox import check, EVENTS


class SandboxTests(unittest.TestCase):
    def setUp(self):
        self.env = dict(DAZL_ENV="staging", BILLING_AVAILABLE="1",
                        STRIPE_SECRET_KEY="sk_test_example", STRIPE_PRICE_PRO="price_Test",
                        STRIPE_WEBHOOK_SECRET="whsec_example", PUBLIC_BASE_URL="https://staging.dazl.ai")
        self.price = dict(id="price_Test", livemode=False, active=True, currency="usd", unit_amount=4900,
                          type="recurring", billing_scheme="per_unit", transform_quantity=None, custom_unit_amount=None,
                          recurring=dict(interval="month", interval_count=1, usage_type="licensed"),
                          product=dict(name="dazl Pro", active=True))
        self.endpoint = dict(url="https://staging.dazl.ai/api/billing/webhook", status="enabled",
                             livemode=False, enabled_events=list(EVENTS))

    def run_check(self):
        get = Mock(side_effect=[self.price, dict(data=[self.endpoint])])
        check(self.env, get)
        self.assertEqual(get.call_count, 2)

    def test_restricted_runtime_uses_separate_read_only_test_key(self):
        self.env.update(STRIPE_SECRET_KEY="rk_test_checkout", STRIPE_VERIFY_KEY="rk_test_readonly")
        get = Mock(side_effect=[self.price, dict(data=[self.endpoint])])
        check(self.env, get)
        self.assertEqual([call.args[1] for call in get.call_args_list], ["rk_test_readonly"] * 2)
        for invalid in ("sk_test_full", "rk_live_example", ""):
            self.env["STRIPE_VERIFY_KEY"] = invalid
            forbidden = Mock()
            with self.assertRaises(ValueError):
                check(self.env, forbidden)
            forbidden.assert_not_called()

    def test_valid(self):
        self.run_check()
        self.endpoint["enabled_events"] = ["*"]
        self.run_check()

    def test_staging_inventory_reports_checkout_switch_without_changing_it(self):
        # The app's staging-only checkout uses the exact switch documented in the staging runbook.
        for flag, expected in [(None, False), ("0", False), ("true", False), ("1", True)]:
            with self.subTest(flag=flag):
                env = {key: value for key, value in self.env.items() if key != "BILLING_AVAILABLE"}
                if flag is not None:
                    env["BILLING_AVAILABLE"] = flag
                get = Mock(side_effect=[self.price, dict(data=[self.endpoint])])
                self.assertIs(check(env, get), expected)
                self.assertEqual(get.call_count, 2)

    def test_non_staging_runtime_refuses_before_inventory_reads(self):
        for runtime in (None, "production", "Staging"):
            with self.subTest(runtime=runtime):
                env = {key: value for key, value in self.env.items() if key != "DAZL_ENV"}
                if runtime is not None:
                    env["DAZL_ENV"] = runtime
                get = Mock(side_effect=[self.price, dict(data=[self.endpoint])])
                with self.assertRaisesRegex(ValueError, "Expected the staging runtime"):
                    check(env, get)
                get.assert_not_called()

    def test_staging_alias_on_next_page(self):
        self.endpoint["url"] = "https://staging.dazl.ai/api/stripe"
        get = Mock(side_effect=[self.price, dict(data=[dict(id="we_Test")], has_more=True),
                                dict(data=[self.endpoint])])
        check(self.env, get)
        self.assertTrue(get.call_args.args[0].endswith("starting_after=we_Test"))

    def test_webhook_cursor_cycle_stops_before_fetching_another_page(self):
        pages = [dict(data=[dict(id=cursor)], has_more=True) for cursor in ("we_A", "we_B", "we_A")]
        get = Mock(side_effect=[self.price, *pages, dict(data=[self.endpoint])])
        with self.assertRaisesRegex(ValueError, "Unexpected webhook page cursor"):
            check(self.env, get)
        self.assertEqual(get.call_count, 4)

    def test_wildcard_string_is_not_an_enabled_event_list(self):
        endpoint = {**self.endpoint, "enabled_events": "*"}
        with self.assertRaisesRegex(ValueError, "Missing enabled staging sandbox webhook"):
            check(self.env, Mock(side_effect=[self.price, dict(data=[endpoint])]))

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

    def test_rejects_pricing_rules_that_can_change_the_checkout_amount(self):
        # Checkout sends quantity=1. Stripe can round that down before applying the displayed unit amount.
        changes = [
            dict(transform_quantity=dict(divide_by=2, round="down")),
            dict(custom_unit_amount=dict(preset=4900)),
            dict(billing_scheme="tiered"),
            dict(type="one_time"),
        ]
        for change in changes:
            with self.subTest(change=change):
                get = Mock(side_effect=[{**self.price, **change}, dict(data=[self.endpoint])])
                with self.assertRaisesRegex(ValueError, "Expected active sandbox dazl Pro"):
                    check(self.env, get)
                self.assertEqual(get.call_count, 1)


if __name__ == "__main__":
    unittest.main()
