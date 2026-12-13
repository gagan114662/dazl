"""Bounded Dazl completion transport: one native Claude call, no agent or tools."""
MODEL = 'claude-sonnet-4-6'
# A caller may name one of these instead for a call; anything else is refused. The first is what a call gets by default.
MODELS = (MODEL, 'claude-haiku-4-5')
MAX_TOKENS = 4096
# A prompt that grows turn by turn (a record of what was done so far) may mark where earlier turns ended (cache_breakpoints):
# the provider then reads back what it was already sent for a tenth of the price and reads afresh only what is new. It keeps
# at most four marked parts of one request (the standing opening counts as one). Such a prompt may be longer than any other,
# because most of it is read back.
CACHE_MARKS_MAX = 4
MARKED_PROMPT_MAX_BYTES = 64000
CONTRACT = 'single-anthropic-v1'
SCHEMA_MAX_BYTES = 4096

def object_schema(properties):
    return {'type': 'object', 'properties': properties, 'required': list(properties), 'additionalProperties': False}

TEXT = {'type': 'string'}
NULLABLE_TEXT = {'type': ['string', 'null']}
TEXTS = {'type': 'array', 'items': TEXT}
SCHEMAS = {
    'buyer_plan': object_schema({
        'seller_category': TEXT, 'buyer_types': TEXTS, 'buyer_contacts': TEXTS,
        'location': TEXT, 'search_queries': TEXTS,
        'buyer_kind': {'type': 'string', 'enum': ['organisations', 'individuals', 'both']}, 'request_queries': TEXTS,
        'venues': {'type': 'array', 'items': object_schema({'name': TEXT, 'domain': TEXT, 'kind': TEXT, 'search_query': TEXT, 'listing_url': NULLABLE_TEXT})},
    }),
    # The same plan asked as two questions at once, so the company search does not wait for the list of request sites.
    'buyer_company_plan': object_schema({
        'seller_category': TEXT, 'buyer_types': TEXTS, 'buyer_contacts': TEXTS,
        'location': TEXT, 'search_queries': TEXTS,
        'buyer_kind': {'type': 'string', 'enum': ['organisations', 'individuals', 'both']}, 'request_queries': TEXTS,
        'rival_types': TEXTS,
    }),
    'buyer_venues': object_schema({
        'venues': {'type': 'array', 'items': object_schema({'name': TEXT, 'domain': TEXT, 'kind': TEXT, 'search_query': TEXT, 'listing_url': NULLABLE_TEXT})},
    }),
    'buyer_requests': object_schema({'posts': {'type': 'array', 'items': object_schema({
        'poster': NULLABLE_TEXT, 'quote': TEXT, 'post_url': NULLABLE_TEXT, 'date_printed': NULLABLE_TEXT,
        'place': NULLABLE_TEXT, 'needed_on_printed': NULLABLE_TEXT,
        'role': {'type': 'string', 'enum': ['person_requesting', 'different_need', 'seller_advertising', 'business_hiring_staff', 'other']},
        'reply_contact': NULLABLE_TEXT,
    })}}),
    'buyer_candidates': object_schema({'candidates': {'type': 'array', 'items': object_schema({
        'company': TEXT, 'evidence_url': TEXT, 'signal': TEXT,
        'buyer_fit': {'type': 'boolean'}, 'is_competitor': {'type': 'boolean'},
        'competitive_relation': {'type': 'string', 'enum': ['end_buyer', 'same_category', 'close_substitute', 'unknown']},
        'entity': {'type': 'string', 'enum': ['single_organisation', 'directory_or_list', 'government_dataset', 'other']},
    })}}),
    'buyer_research_turn': object_schema({
        'action': {'type': 'string', 'enum': ['search', 'read', 'mx', 'finish']},
        'queries': {'type': ['array', 'null'], 'items': TEXT},
        'url': NULLABLE_TEXT, 'domain': NULLABLE_TEXT,
        'record': {**object_schema({key: NULLABLE_TEXT for key in (
            'domain', 'person', 'title', 'person_source_url', 'email', 'email_source_url',
            'linkedin_url', 'evidence_url', 'evidence_quote', 'signal', 'signal_date', 'why',
            'canonical_company', 'primary_business_quote', 'primary_business_source_url',
            'competitive_relation', 'status',
            # Where the sources place the organisation, and how that compares with the place the seller typed.
            'located_in', 'area',
        )}), 'type': ['object', 'null']},
    }),
    # Which names in a numbered list are one organisation at one premises: groups of the list's numbers.
    'buyer_same_places': object_schema({'groups': {'type': 'array', 'items': {'type': 'array', 'items': {'type': 'integer'}}}}),
    'buyer_verification': object_schema({key: NULLABLE_TEXT for key in (
        'domain', 'signal', 'signal_date', 'evidence_url', 'evidence_quote',
        'person', 'title', 'person_source_url', 'email', 'email_source_url', 'linkedin_url',
    )}),
}

def complete_once(payload, *, resolve, build, kwargs_for):
    if not isinstance(payload, dict) or set(payload) - {'prompt', 'max_tokens', 'model', 'response_kind', 'cache_prefix_chars', 'cache_breakpoints'}:
        raise ValueError('unsupported_request')
    prompt, tokens = payload.get('prompt'), payload.get('max_tokens', MAX_TOKENS)
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode('utf-8')) > (32000 if payload.get('cache_breakpoints') is None else MARKED_PROMPT_MAX_BYTES):
        raise ValueError('invalid_prompt')
    if type(tokens) is not int or not 1 <= tokens <= MAX_TOKENS or payload.get('model', MODEL) not in MODELS:
        raise ValueError('invalid_completion_limit')
    # The opening of a prompt that is the same on every call of a search (its standing instructions) may be marked for the
    # provider's prompt cache: later calls then pay a tenth for that part. The split never changes the text that is sent.
    stable = payload.get('cache_prefix_chars')
    if stable is not None and (type(stable) is not int or not 0 < stable < len(prompt)):
        raise ValueError('invalid_cache_prefix')
    content = prompt if stable is None else [{'type': 'text', 'text': prompt[:stable], 'cache_control': {'type': 'ephemeral'}}, {'type': 'text', 'text': prompt[stable:]}]
    model = payload.get('model', MODEL)
    kind = payload.get('response_kind')
    if kind is not None and (not isinstance(kind, str) or kind not in SCHEMAS):
        raise ValueError('unsupported_response_kind')
    # Where earlier turns of a growing prompt ended: character offsets, each further on than the one before and than the
    # standing opening. Every part up to a mark is kept by the provider; what follows the last mark is read afresh each time.
    marks = payload.get('cache_breakpoints')
    if marks is not None:
        if not isinstance(marks, list) or not marks or any(type(m) is not int for m in marks):
            raise ValueError('invalid_cache_breakpoints')
        cuts = ([] if stable is None else [stable]) + marks
        if len(cuts) > CACHE_MARKS_MAX or any(not a < b for a, b in zip([0] + cuts, cuts + [len(prompt)])):
            raise ValueError('invalid_cache_breakpoints')
        content = [{'type': 'text', 'text': prompt[a:b], 'cache_control': {'type': 'ephemeral'}} for a, b in zip([0] + cuts, cuts)] + [{'type': 'text', 'text': prompt[cuts[-1]:]}]
    runtime = resolve(requested='anthropic', target_model=model)
    if runtime.get('provider') != 'anthropic' or runtime.get('api_mode') != 'anthropic_messages' or not runtime.get('api_key'):
        raise ValueError('anthropic_auth_unavailable')
    client = build(runtime['api_key'], runtime.get('base_url'), timeout=90, drop_context_1m_beta=True, provider='anthropic', requested_provider='anthropic')
    try:
        kwargs = kwargs_for(model=model, messages=[{'role': 'user', 'content': content}], tools=None, max_tokens=tokens, reasoning_config=None, tool_choice='none', is_oauth=runtime.get('is_oauth', False), base_url=runtime.get('base_url'), drop_context_1m_beta=True)
        # Enforce the transport boundary even if the native compatibility adapter changes.
        if kwargs.get('max_tokens') != tokens or kwargs.get('tools') or kwargs.get('thinking'):
            raise ValueError('unbounded_completion')
        if kind is not None:
            import json
            schema = SCHEMAS[kind]
            if len(json.dumps(schema).encode('utf-8')) > SCHEMA_MAX_BYTES:
                raise ValueError('schema_too_large')
            kwargs['output_config'] = {**kwargs.get('output_config', {}), 'format': {'type': 'json_schema', 'schema': schema}}
        reply = client.messages.create(**kwargs)
        return {'response': ''.join(b.text for b in reply.content if b.type == 'text'), 'model': reply.model, 'usage': reply.usage.model_dump(), 'stop_reason': getattr(reply, 'stop_reason', None)}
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
        if not runtime['is_oauth']:
            raise ValueError('subscription_auth_required')
        return runtime
    return complete_once(payload, resolve=resolve, build=build_anthropic_client, kwargs_for=build_anthropic_kwargs)


def native_subscription_auth():
    try:
        from hermes_cli.runtime_provider import resolve_runtime_provider
        from agent.anthropic_adapter import anthropic_route_is_oauth
        runtime = resolve_runtime_provider(requested='anthropic', target_model=MODEL)
        return runtime.get('provider') == 'anthropic' and runtime.get('api_mode') == 'anthropic_messages' and anthropic_route_is_oauth(runtime.get('base_url'), runtime.get('api_key'), provider='anthropic')
    except Exception:
        return False


def create_app(token, complete=None):
    import asyncio
    import hmac
    from aiohttp import web
    if not isinstance(token, str) or not token:
        raise ValueError('gateway_auth_missing')
    subscription_auth = bool(complete is None and native_subscription_auth())
    complete = complete or native_complete
    semaphore = asyncio.Semaphore(8)
    @web.middleware
    async def authenticated(request, handler):
        if not hmac.compare_digest(request.headers.get('Authorization', ''), 'Bearer ' + token):
            return web.json_response({'error': 'unauthorized'}, status=401)
        return await handler(request)
    async def health(_request):
        return web.json_response({'completion_contract': CONTRACT, 'model': MODEL, 'max_tokens': MAX_TOKENS, 'tool_calls': False, 'retries': 0, 'structured_outputs': True, 'schema_max_bytes': SCHEMA_MAX_BYTES, 'competitive_scope': 'end-buyer-v1', 'subscription_auth': subscription_auth, 'prompt_cache': True, 'models': list(MODELS), 'cache_breakpoints': {'max': CACHE_MARKS_MAX, 'prompt_max_bytes': MARKED_PROMPT_MAX_BYTES}})
    async def analyze(request):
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
