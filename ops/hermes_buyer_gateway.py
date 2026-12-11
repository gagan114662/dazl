"""Bounded Dazl completion transport: one native Claude call, no agent or tools."""
MODEL = 'claude-sonnet-4-5'
MAX_TOKENS = 4096
CONTRACT = 'single-anthropic-v1'

def complete_once(payload, *, resolve, build, kwargs_for):
    if not isinstance(payload, dict) or set(payload) - {'prompt', 'max_tokens', 'model'}:
        raise ValueError('unsupported_request')
    prompt, tokens = payload.get('prompt'), payload.get('max_tokens', MAX_TOKENS)
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode('utf-8')) > 32000:
        raise ValueError('invalid_prompt')
    if type(tokens) is not int or not 1 <= tokens <= MAX_TOKENS or payload.get('model', MODEL) != MODEL:
        raise ValueError('invalid_completion_limit')
    runtime = resolve(requested='anthropic', target_model=MODEL)
    if runtime.get('provider') != 'anthropic' or runtime.get('api_mode') != 'anthropic_messages' or not runtime.get('api_key'):
        raise ValueError('anthropic_auth_unavailable')
    client = build(runtime['api_key'], runtime.get('base_url'), timeout=90, drop_context_1m_beta=True, provider='anthropic', requested_provider='anthropic')
    try:
        kwargs = kwargs_for(model=MODEL, messages=[{'role': 'user', 'content': prompt}], tools=None, max_tokens=tokens, reasoning_config=None, tool_choice='none', is_oauth=runtime.get('is_oauth', False), base_url=runtime.get('base_url'), drop_context_1m_beta=True)
        # Enforce the transport boundary even if the native compatibility adapter changes.
        if kwargs.get('max_tokens') != tokens or kwargs.get('tools') or kwargs.get('thinking'):
            raise ValueError('unbounded_completion')
        reply = client.messages.create(**kwargs)
        return {'response': ''.join(b.text for b in reply.content if b.type == 'text'), 'model': reply.model, 'usage': reply.usage.model_dump()}
    finally:
        client.close()

def native_complete(payload):
    # Use the existing credential resolver and its single refresh authority.
    # Never invoke a Hermes conversation, tool loop, memory or fallback provider.
    from hermes_cli.runtime_provider import resolve_runtime_provider
    from agent.anthropic_adapter import build_anthropic_client, build_anthropic_kwargs, anthropic_route_is_oauth
    def resolve(**kwargs):
        runtime = resolve_runtime_provider(**kwargs)
        runtime['is_oauth'] = anthropic_route_is_oauth(runtime.get('base_url'), runtime.get('api_key'), provider='anthropic')
        return runtime
    return complete_once(payload, resolve=resolve, build=build_anthropic_client, kwargs_for=build_anthropic_kwargs)


def create_app(token, complete=None):
    import asyncio
    import hmac
    from aiohttp import web
    if not isinstance(token, str) or not token:
        raise ValueError('gateway_auth_missing')
    complete = complete or native_complete
    semaphore = asyncio.Semaphore(2)
    @web.middleware
    async def authenticated(request, handler):
        if not hmac.compare_digest(request.headers.get('Authorization', ''), 'Bearer ' + token):
            return web.json_response({'error': 'unauthorized'}, status=401)
        return await handler(request)
    async def health(_request):
        return web.json_response({'completion_contract': CONTRACT, 'model': MODEL, 'max_tokens': MAX_TOKENS, 'tool_calls': False, 'retries': 0})
    async def analyze(request):
        if semaphore.locked():
            return web.json_response({'error': 'busy'}, status=429)
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({'error': 'invalid_request'}, status=400)
        async with semaphore:
            try:
                result = await asyncio.to_thread(complete, payload)
                return web.json_response(result)
            except ValueError:
                return web.json_response({'error': 'invalid_completion'}, status=400)
            except Exception as error:
                status = getattr(error, 'status_code', 502)
                if status not in (400, 401, 403, 404, 413, 429):
                    status = 502
                return web.json_response({'error': 'completion_unavailable'}, status=status)
    app = web.Application(client_max_size=262144, middlewares=[authenticated])
    app.router.add_get('/health', health)
    app.router.add_post('/api/hermes/analyze', analyze)
    return app


if __name__ == '__main__':
    import os
    from aiohttp import web
    web.run_app(create_app(os.environ.get('DAZL_HERMES_GATEWAY_TOKEN')), host='127.0.0.1', port=8901, access_log=None, print=None)
