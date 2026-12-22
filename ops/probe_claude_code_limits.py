#!/usr/bin/env python3
"""Measure Claude Code's Messages requests without a real sign-in or provider."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from urllib.parse import urlsplit

import hermes_buyer_gateway as gateway


GROUPS = {'groups': [[1, 2]]}


def response_events(model, stop, output_tokens, structured_tool=False):
    # Anthropic's Messages streaming protocol: message_start through message_stop.
    if structured_tool:
        content = {'type': 'tool_use', 'id': 'toolu_loopback', 'name': 'StructuredOutput', 'input': {}}
        delta = {'type': 'input_json_delta', 'partial_json': json.dumps(GROUPS)}
    else:
        content = {'type': 'text', 'text': ''}
        delta = {'type': 'text_delta', 'text': 'Hello'}
    return [
        {'type': 'message_start', 'message': {'id': 'msg_loopback', 'type': 'message', 'role': 'assistant',
            'model': model, 'content': [], 'stop_reason': None, 'stop_sequence': None,
            'usage': {'input_tokens': 38, 'output_tokens': 1}}},
        {'type': 'content_block_start', 'index': 0, 'content_block': content},
        {'type': 'content_block_delta', 'index': 0, 'delta': delta},
        {'type': 'content_block_stop', 'index': 0},
        {'type': 'message_delta', 'delta': {'stop_reason': stop, 'stop_sequence': None},
            'usage': {'output_tokens': output_tokens}},
        {'type': 'message_stop'},
    ]


def measure(cli, temp_dir, scenario, cap):
    requests = []

    class Recorder(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, status, data, mime='application/json'):
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_CONNECT(self):
            self.reply(403, b'{}')

        def do_POST(self):
            url = urlsplit(self.path)
            if url.netloc or url.path != '/v1/messages':
                self.reply(403, b'{}')
                return
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append({'max_tokens': body['max_tokens'], 'stream': body.get('stream', False)})
            if scenario in ('http_429', 'http_500'):
                status, kind = (429, 'rate_limit_error') if scenario == 'http_429' else (500, 'api_error')
                error = {'type': 'error', 'error': {'type': kind, 'message': 'Loopback refusal'}, 'request_id': 'req_loopback'}
                self.reply(status, json.dumps(error).encode())
                return
            uses_schema_tool = scenario == 'structured' and any(
                tool.get('name') == 'StructuredOutput' for tool in body.get('tools', []))
            stop = 'max_tokens' if scenario == 'max_tokens' else 'tool_use' if uses_schema_tool else 'end_turn'
            events = [] if scenario == 'stream_closed' else response_events(
                body['model'], stop, cap if scenario == 'max_tokens' else 2, structured_tool=uses_schema_tool)
            sse = ''.join(f'event: {event["type"]}\ndata: {json.dumps(event)}\n\n' for event in events)
            self.reply(200, sse.encode(), 'text/event-stream')

    with tempfile.TemporaryDirectory(dir=temp_dir) as home, ThreadingHTTPServer(('127.0.0.1', 0), Recorder) as server:
        listener = threading.Thread(target=server.serve_forever)
        listener.start()
        endpoint = 'http://127.0.0.1:' + str(server.server_port)

        def run(command, **kwargs):
            # The CLI sees no real HOME, credential, or upstream. Proxy CONNECT requests are refused.
            kwargs['env'].update(ANTHROPIC_BASE_URL=endpoint, ANTHROPIC_AUTH_TOKEN='fixture-only',
                                 HTTP_PROXY=endpoint, HTTPS_PROXY=endpoint, NO_PROXY='127.0.0.1')
            kwargs['timeout'] = 8
            return subprocess.run(command, cwd=home, **kwargs)

        try:
            payload = {'prompt': 'Reply with one word: hello.', 'max_tokens': cap}
            if scenario == 'structured':
                payload.update(prompt='Group equivalent places by list number: 1. UK Parliament, Palace of Westminster. '
                                      '2. Houses of Parliament, Palace of Westminster.', response_kind='buyer_same_places')
            result = gateway.claude_code_complete(payload, command=[cli], run=run,
                                                  environ={'HOME': home, 'PATH': '/usr/bin:/bin'})
            answered = json.loads(result['response']) == GROUPS if scenario == 'structured' else result['response'] == 'Hello'
        except (gateway.ClaudeFailed, gateway.ClaudeLimited, json.JSONDecodeError):
            answered = False
        finally:
            server.shutdown()
            listener.join()
    return {'scenario': scenario, 'requested': cap, 'requests': requests, 'answered': answered}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cli', help='Path or executable name of the Claude Code binary under test')
    parser.add_argument('--temp-dir', type=Path)
    parser.add_argument('--expect', choices=('single', 'replays'), default='single')
    args = parser.parse_args()
    cli = shutil.which(args.cli)
    if cli is None:
        parser.error('Claude Code executable not found')
    cli = str(Path(cli).absolute())
    with tempfile.TemporaryDirectory(dir=args.temp_dir) as home:
        version = subprocess.run([cli, '--version'], env=gateway.claude_cli_env({'HOME': home}),
                                 cwd=home, capture_output=True, text=True, timeout=5, check=True).stdout.strip()
    print(json.dumps({'cli_version': version}), flush=True)
    valid = True
    for scenario, cap, answered in (('end_turn', 128, True), ('structured', 128, True),
                                    ('http_429', 128, False), ('http_500', 128, False),
                                    ('stream_closed', 128, False), ('max_tokens', 128, False)):
        row = measure(cli, args.temp_dir, scenario, cap)
        print(json.dumps(row), flush=True)
        expected = {'max_tokens': cap, 'stream': True}
        requests = row['requests']
        replays = scenario == 'max_tokens' and args.expect == 'replays'
        valid &= row['answered'] == answered and all(request == expected for request in requests)
        valid &= len(requests) > 1 if replays else len(requests) == 1
    return 0 if valid else 1


if __name__ == '__main__':
    raise SystemExit(main())
