"""Bounded Dazl completion transport: one native Claude call, no agent or tools."""
MODEL = 'claude-sonnet-4-6'
# The model a company's research agent runs on. The provider has it think before every answer, so a call on it always names
# how hard (EFFORTS), and its answer, its wait and its prompt are sized for that (LIMITS).
RESEARCH_MODEL = 'claude-fable-5-2'
# A caller may name one of these instead for a call; anything else is refused. The first is what a call gets by default.
MODELS = (MODEL, 'claude-haiku-4-5', RESEARCH_MODEL)
# How hard a model that thinks may be asked to think. A call names one of these or gets DEFAULT_EFFORT; a call on a model that
# does not think may not name one at all.
EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')
DEFAULT_EFFORT = 'high'
THINKING_MODELS = (RESEARCH_MODEL,)
MAX_TOKENS = 4096
# Per model: the longest answer a call may ask for (thinking counts toward it), the answer length a call gets when it names
# none, and the longest prompt in bytes. Every model not named here keeps the limits the transport always had.
LIMITS = {RESEARCH_MODEL: {'max_tokens': 32000, 'default_tokens': 16000, 'prompt_bytes': 200000}}
STANDARD_LIMITS = {'max_tokens': MAX_TOKENS, 'default_tokens': MAX_TOKENS, 'prompt_bytes': 32000}
CONCURRENCY = 8
CONCURRENCY_MAX = 64
CACHE_BREAKS_MAX = 64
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
    # Who signs for this purchase at these buyers: job titles only, worked out for the search (never a stock list).
    'buyer_roles': object_schema({'roles': TEXTS}),
    # The OpenStreetMap tags (key=value) for each kind of buyer in a list, one list a kind, in the list's order.
    'buyer_map_tags': object_schema({'tags': {'type': 'array', 'items': TEXTS}}),
    # The site reader's two questions: who a team page names (checked against the page's own text afterwards), and which of a
    # home page's numbered links lead to its people.
    'buyer_page_people': object_schema({'people': {'type': 'array', 'items': object_schema({'name': TEXT, 'title': TEXT})}}),
    'buyer_people_links': object_schema({'links': {'type': 'array', 'items': {'type': 'integer'}}}),
    # One turn of a company's research agent (web/lib/search/company-agent): what it does next, or the record it ends with.
    # Every part of the record is checked by code against the pages that were fetched; nothing in it is taken on trust.
    'company_agent_turn': object_schema({
        'note': NULLABLE_TEXT,
        'action': {'type': 'string', 'enum': ['search', 'read', 'finish']},
        'queries': {'type': ['array', 'null'], 'items': TEXT},
        'time_range': NULLABLE_TEXT,
        'urls': {'type': ['array', 'null'], 'items': TEXT},
        'part': {'type': ['integer', 'null']},
        'record': {**object_schema({key: NULLABLE_TEXT for key in (
            'competitive_relation', 'primary_business_quote', 'primary_business_source_url', 'located_in', 'area',
            'canonical_company', 'domain', 'evidence_url', 'evidence_quote', 'why',
            'person', 'title', 'person_source_url', 'email', 'email_source_url', 'linkedin_url',
            'reason', 'reason_quote', 'reason_source_url', 'reason_date',
        )}), 'type': ['object', 'null']},
    }),
    'buyer_verification': object_schema({key: NULLABLE_TEXT for key in (
        'domain', 'signal', 'signal_date', 'evidence_url', 'evidence_quote',
        'person', 'title', 'person_source_url', 'email', 'email_source_url', 'linkedin_url',
    )}),
}

def timeout_for(model, tokens):
    """How long the provider is given to answer: the wait every call always had, or, for a model that thinks, a wait that
    grows with the answer asked for (a minute, plus a second for every sixty tokens, ten minutes at most)."""
    return min(600, 60 + tokens // 60) if model in THINKING_MODELS else 90

def content_for(prompt, stable, breaks):
    """The prompt as it is sent: whole, or cut where the caller says so that the provider keeps what it has already been
    sent. The cuts never change the text."""
    if stable is not None:
        return [{'type': 'text', 'text': prompt[:stable], 'cache_control': {'type': 'ephemeral'}}, {'type': 'text', 'text': prompt[stable:]}]
    if breaks is None:
        return prompt
    edges = [0, *breaks, len(prompt)]
    content = [{'type': 'text', 'text': prompt[a:b]} for a, b in zip(edges, edges[1:])]
    # Kept by the provider: the standing opening (the same for every agent of a search), and everything up to the newest cut,
    # which is what the next turn of this agent sends again.
    content[0]['cache_control'] = {'type': 'ephemeral'}
    content[len(breaks) - 1]['cache_control'] = {'type': 'ephemeral'}
    return content

def complete_once(payload, *, resolve, build, kwargs_for):
    if not isinstance(payload, dict) or set(payload) - {'prompt', 'max_tokens', 'model', 'response_kind', 'cache_prefix_chars', 'cache_breaks', 'effort'}:
        raise ValueError('unsupported_request')
    model = payload.get('model', MODEL)
    if not isinstance(model, str) or model not in MODELS:
        raise ValueError('invalid_completion_limit')
    limits = LIMITS.get(model, STANDARD_LIMITS)
    prompt, tokens = payload.get('prompt'), payload.get('max_tokens', limits['default_tokens'])
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode('utf-8')) > limits['prompt_bytes']:
        raise ValueError('invalid_prompt')
    if type(tokens) is not int or not 1 <= tokens <= limits['max_tokens']:
        raise ValueError('invalid_completion_limit')
    # Thinking is turned on for a model that thinks, at the effort named (or the default), and for no other model.
    thinking = model in THINKING_MODELS
    effort = payload.get('effort', DEFAULT_EFFORT if thinking else None)
    if effort is not None and (not thinking or not isinstance(effort, str) or effort not in EFFORTS):
        raise ValueError('invalid_effort')
    # The opening of a prompt that is the same on every call of a search (its standing instructions) may be marked for the
    # provider's prompt cache: later calls then pay a tenth for that part. The split never changes the text that is sent.
    stable = payload.get('cache_prefix_chars')
    if stable is not None and (type(stable) is not int or not 0 < stable < len(prompt)):
        raise ValueError('invalid_cache_prefix')
    # A prompt that grows turn by turn (an agent's own record of what it did) names every place a turn ended. Cut at the same
    # places each time, the part sent before is recognised by the provider and only the new turn is read afresh.
    breaks = payload.get('cache_breaks')
    if breaks is not None and (stable is not None or not isinstance(breaks, list) or not 1 <= len(breaks) <= CACHE_BREAKS_MAX
                               or any(type(b) is not int for b in breaks) or any(b <= a for a, b in zip([0, *breaks], breaks)) or breaks[-1] >= len(prompt)):
        raise ValueError('invalid_cache_prefix')
    content = content_for(prompt, stable, breaks)
    kind = payload.get('response_kind')
    if kind is not None and (not isinstance(kind, str) or kind not in SCHEMAS):
        raise ValueError('unsupported_response_kind')
    runtime = resolve(requested='anthropic', target_model=model)
    if runtime.get('provider') != 'anthropic' or runtime.get('api_mode') != 'anthropic_messages' or not runtime.get('api_key'):
        raise ValueError('anthropic_auth_unavailable')
    client = build(runtime['api_key'], runtime.get('base_url'), timeout=timeout_for(model, tokens), drop_context_1m_beta=True, provider='anthropic', requested_provider='anthropic')
    try:
        kwargs = kwargs_for(model=model, messages=[{'role': 'user', 'content': content}], tools=None, max_tokens=tokens, reasoning_config={'enabled': True, 'effort': effort} if thinking else None, tool_choice='none', is_oauth=runtime.get('is_oauth', False), base_url=runtime.get('base_url'), drop_context_1m_beta=True)
        # Enforce the transport boundary even if the native compatibility adapter changes: the answer length asked for, no
        # tools, and thinking exactly when this call is on a model that thinks.
        if kwargs.get('max_tokens') != tokens or kwargs.get('tools') or bool(kwargs.get('thinking')) != thinking:
            raise ValueError('unbounded_completion')
        if kind is not None:
            import json
            schema = SCHEMAS[kind]
            if len(json.dumps(schema).encode('utf-8')) > SCHEMA_MAX_BYTES:
                raise ValueError('schema_too_large')
            # Beside the effort, when there is one: the provider takes a fixed answer format and thinking together.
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


def configured_concurrency(value=None):
    """How many calls may be at the provider at once: the number given, else DAZL_GATEWAY_CONCURRENCY, else CONCURRENCY.
    Anything that is not a whole number from 1 to CONCURRENCY_MAX stops the service from starting."""
    import os
    if value is None:
        raw = os.environ.get('DAZL_GATEWAY_CONCURRENCY')
        if raw is None:
            return CONCURRENCY
        if not raw.strip().isascii() or not raw.strip().isdigit():
            raise ValueError('gateway_concurrency_invalid')
        value = int(raw.strip())
    if type(value) is not int or not 1 <= value <= CONCURRENCY_MAX:
        raise ValueError('gateway_concurrency_invalid')
    return value


def provider_wait(error):
    """The seconds the provider asked a refused caller to wait (its Retry-After), when it gave a plain number."""
    try:
        seconds = float(error.response.headers.get('retry-after'))
    except Exception:
        return None
    return seconds if 0 <= seconds <= 3600 else None


def create_app(token, complete=None, concurrency=None):
    import asyncio
    import hmac
    from concurrent.futures import ThreadPoolExecutor
    from aiohttp import web
    if not isinstance(token, str) or not token:
        raise ValueError('gateway_auth_missing')
    limit = configured_concurrency(concurrency)
    subscription_auth = bool(complete is None and native_subscription_auth())
    complete = complete or native_complete
    semaphore = asyncio.Semaphore(limit)
    # One worker a call that may run: the shared default pool is smaller than a raised limit.
    workers = ThreadPoolExecutor(max_workers=limit, thread_name_prefix='dazl-completion')
    @web.middleware
    async def authenticated(request, handler):
        if not hmac.compare_digest(request.headers.get('Authorization', ''), 'Bearer ' + token):
            return web.json_response({'error': 'unauthorized'}, status=401)
        return await handler(request)
    async def health(_request):
        research = LIMITS[RESEARCH_MODEL]
        return web.json_response({'completion_contract': CONTRACT, 'model': MODEL, 'max_tokens': MAX_TOKENS, 'tool_calls': False, 'retries': 0, 'structured_outputs': True, 'schema_max_bytes': SCHEMA_MAX_BYTES, 'competitive_scope': 'end-buyer-v1', 'subscription_auth': subscription_auth, 'prompt_cache': True, 'models': list(MODELS),
                                  'concurrency': limit,
                                  'research': {'model': RESEARCH_MODEL, 'efforts': list(EFFORTS), 'default_effort': DEFAULT_EFFORT, 'max_tokens': research['max_tokens'], 'default_tokens': research['default_tokens'], 'prompt_max_bytes': research['prompt_bytes'], 'timeout_s': timeout_for(RESEARCH_MODEL, research['max_tokens']), 'structured_outputs': True, 'cache_breaks': CACHE_BREAKS_MAX}})
    async def analyze(request):
        try:
            payload = await request.json()
        except Exception:
            return web.json_response({'error': 'invalid_request'}, status=400)
        async with semaphore:
            try:
                result = await asyncio.get_running_loop().run_in_executor(workers, complete, payload)
                return web.json_response(result)
            except ValueError:
                return web.json_response({'error': 'invalid_completion'}, status=400)
            except Exception as error:
                # What the provider answered is passed back as it is when the caller can act on it: a rate limit (429) or an
                # overloaded provider (529) is waited out by the caller, with the wait the provider named when it named one.
                provider_status = getattr(error, 'status_code', None)
                status = provider_status if provider_status in (400, 401, 403, 404, 413, 429, 529) else 502
                return web.json_response({'error': 'completion_unavailable', 'provider_status': provider_status if type(provider_status) is int else None, 'retry_after_s': provider_wait(error)}, status=status)
    async def close_workers(_app):
        workers.shutdown(wait=False, cancel_futures=True)
    app = web.Application(client_max_size=262144, middlewares=[authenticated])
    app.router.add_get('/health', health)
    app.router.add_post('/api/hermes/analyze', analyze)
    app.on_cleanup.append(close_workers)
    return app


if __name__ == '__main__':
    import os
    from aiohttp import web
    web.run_app(create_app(os.environ.get('DAZL_HERMES_GATEWAY_TOKEN')), host='127.0.0.1', port=8901, access_log=None, print=None)
