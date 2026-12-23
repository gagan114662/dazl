"""#2257: the wording question for a request that names several countries (web/lib/search/market-sources.ts) is answered under
a schema the provider enforces, and the gateway says on /health that it offers it, so a search never asks a gateway that does not."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location('buyer_gateway', Path(__file__).with_name('hermes_buyer_gateway.py'))
assert spec is not None and spec.loader is not None
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class MarketWording(unittest.TestCase):
    def test_the_wording_answer_is_held_to_its_schema(self):
        calls = []
        def create(**kw):
            calls.append(kw)
            return SimpleNamespace(model=gateway.MODEL, content=[SimpleNamespace(type='text', text='{"markets": []}')], usage=SimpleNamespace(model_dump=lambda: {'input_tokens': 100, 'output_tokens': 20}))
        gateway.complete_once({'prompt': 'Fixture wording question', 'response_kind': 'buyer_market_wording'},
                              resolve=lambda **kw: {'provider': 'anthropic', 'api_mode': 'anthropic_messages', 'api_key': 'fixture-only', 'base_url': 'https://api.anthropic.com'},
                              build=lambda *a, **kw: SimpleNamespace(messages=SimpleNamespace(create=create), close=lambda: None),
                              kwargs_for=lambda **kw: {k: kw[k] for k in ('model', 'messages', 'max_tokens')})
        schema = calls[0]['output_config']['format']['schema']
        self.assertEqual(schema['required'], ['markets'])
        market = schema['properties']['markets']['items']
        self.assertEqual(set(market['required']), {'country', 'translated', 'queries'})
        self.assertIs(market['additionalProperties'], False)
        self.assertEqual(market['properties']['queries']['items'], {'type': 'string'})
        self.assertEqual(set(market['properties']['translated']['type']), {'string', 'null'}, 'a request that cannot be translated faithfully says so')
        self.assertLessEqual(len(json.dumps(schema).encode('utf-8')), gateway.SCHEMA_MAX_BYTES)


class MarketWordingOffered(unittest.IsolatedAsyncioTestCase):
    async def test_health_offers_the_wording_question(self):
        from aiohttp.test_utils import TestClient, TestServer
        client = TestClient(TestServer(gateway.create_app('fixture-service-token', lambda payload: {})))
        await client.start_server()
        try:
            health = await (await client.get('/health', headers={'Authorization': 'Bearer fixture-service-token'})).json()
            self.assertEqual(health['market_wording'], 'v1')
        finally:
            await client.close()


if __name__ == '__main__':
    unittest.main()
