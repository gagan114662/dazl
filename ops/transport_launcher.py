"""Private bounded Claude completion and free SearxNG bridge; no agent tools."""
import asyncio
import importlib.util
import os
import sys
from aiohttp import web, ClientError, ClientSession, ClientTimeout
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from free_buyer_sources import search_queries, fetch_source, SearchState, valid_locale
import list_pages


def search_app(upstream='http://127.0.0.1:48902', companies='http://127.0.0.1:48904', token=None, pages=None, web_pages=None):
    semaphore = asyncio.Semaphore(3)
    state = SearchState()
    async def search(request):
        try:
            data = await request.json()
            queries = data['queries']
            if not isinstance(queries, list) or not 1 <= len(queries) <= 3 or any(not isinstance(q, str) or not q.strip() or len(q) > 500 for q in queries):
                raise ValueError()
        except Exception:
            return web.json_response({'error': 'invalid_queries'}, status=400)
        # Optional: the place's language and country, as `pl-PL`. Anything else is refused, never guessed.
        locale = data.get('locale')
        if locale is not None and not valid_locale(locale):
            return web.json_response({'error': 'invalid_locale'}, status=400)
        async with semaphore:
            async with ClientSession(timeout=ClientTimeout(total=12)) as client:
                outcome = await search_queries(queries, lambda source, query: fetch_source(client, source, query, upstream, locale), state, locale)
        if outcome['all_unavailable']:
            return web.json_response({'error': 'search_sources_unavailable', 'message': 'All search sources are temporarily unavailable. No leads were saved. Try again later.'}, status=503)
        return web.json_response({**outcome['results'], '_sources': outcome['sources']})

    # The company base (ops/company_base.py) runs beside this service with its own memory limit. Its three answers are passed on,
    # so production reaches it through this service's tunnel; a page of a list gains each company's team read (ops/list_pages.py).
    async def company_base(request):
        try:
            async with ClientSession(timeout=ClientTimeout(total=90)) as client:
                async with client.request(request.method, companies + request.path_qs, data=await request.read() or None,
                                          headers={'Content-Type': 'application/json'}) as answer:
                    body = await answer.read()
            if answer.status == 200 and request.method == 'GET' and 'id' in request.match_info:
                body = list_pages.with_reads(body, store)
            return web.Response(status=answer.status, body=body, content_type='application/json')
        except (ClientError, asyncio.TimeoutError):
            return web.json_response({'error': 'company_base_unavailable'}, status=503)

    app = web.Application(client_max_size=2_000_000)  # a country's boundary is part of the question
    app.router.add_post('/search', search)
    app.router.add_get('/companies/categories', company_base)
    app.router.add_get('/companies/{id:[0-9a-f]{24}}', company_base)
    app.router.add_post('/companies', company_base)
    store = list_pages.install(app, companies, token or os.environ.get('DAZL_HERMES_GATEWAY_TOKEN', ''), pages, web_pages)
    return app


async def main():
    spec = importlib.util.spec_from_file_location('dazl_bounded_gateway', sys.argv[1])
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # The gateway's serve stops both without cutting a running call (#2124), so the two files come from one release.
    await module.serve([(module.create_app(os.environ['DAZL_HERMES_GATEWAY_TOKEN']), 48901), (search_app(), 48903)])

if __name__ == '__main__':
    asyncio.run(main())
