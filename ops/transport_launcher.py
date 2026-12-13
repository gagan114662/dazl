"""Private bounded Claude completion and free SearxNG bridge; no agent tools."""
import asyncio
import importlib.util
import os
import sys
from aiohttp import web, ClientSession, ClientTimeout
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from free_buyer_sources import search_queries, fetch_source, SearchState


def search_app(upstream='http://127.0.0.1:48902', state=None):
    semaphore = asyncio.Semaphore(3)
    state = state or SearchState.live()
    async def search(request):
        try:
            data = await request.json()
            queries = data['queries']
            if not isinstance(queries, list) or not 1 <= len(queries) <= 3 or any(not isinstance(q, str) or not q.strip() or len(q) > 500 for q in queries):
                raise ValueError()
        except Exception:
            return web.json_response({'error': 'invalid_queries'}, status=400)
        async with semaphore:
            async with ClientSession(timeout=ClientTimeout(total=12)) as client:
                outcome = await search_queries(queries, lambda source, query: fetch_source(client, source, query, upstream), state)
        if outcome['all_unavailable']:
            return web.json_response({'error': 'search_sources_unavailable', 'message': 'All search sources are temporarily unavailable. No leads were saved. Try again later.'}, status=503)
        return web.json_response({**outcome['results'], '_sources': outcome['sources']})

    app = web.Application(client_max_size=16384)
    app.router.add_post('/search', search)
    # For the operator: which sources are resting and why, and how much the cache saves. No query text; asks no engine.
    async def stats(request):
        return web.json_response(state.snapshot())
    app.router.add_get('/stats', stats)
    return app


async def main():
    spec = importlib.util.spec_from_file_location('dazl_bounded_gateway', sys.argv[1])
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    runners = []
    try:
        for app, port in [(module.create_app(os.environ['DAZL_HERMES_GATEWAY_TOKEN']), 48901), (search_app(), 48903)]:
            runner = web.AppRunner(app, access_log=None)
            await runner.setup()
            runners.append(runner)
            await web.TCPSite(runner, '127.0.0.1', port).start()
        await asyncio.Event().wait()
    finally:
        for runner in reversed(runners):
            await runner.cleanup()

if __name__ == '__main__':
    asyncio.run(main())
