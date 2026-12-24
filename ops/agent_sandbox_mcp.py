#!/usr/bin/python3
"""Stdio MCP server inside the agent's unit: `terminal` and `run_python`, run in the run's sandbox (ops/agent_sandbox.py).

It runs nothing itself. It sends the text to the broker on DAZL_SANDBOX_SOCKET and returns what came back.
"""
import json
import os
import socket
import sys

RULES = ('Runs in a throwaway Linux sandbox with public web access on ports 80 and 443 only, no files of ours and no secrets. '
         'Scratch folder: /scratch. Each command is cut at 60 seconds. Use it when a source fails or a page will not read: '
         'for a dead or unreadable page, find the same fact at another public source (the company\'s own other pages, its '
         'sitemap or feed, a public register, a news report). When a site refuses (401, 403, 429 or a bot check), that is '
         'its answer: do not disguise the request, rotate addresses, solve or bypass the check, or retry it another way. '
         'Never post, submit, sign up or send anything. Output here is not proof: cite only pages opened with read_page.')
TOOLS = [{'name': name, 'description': f'{what} {RULES}',
          'inputSchema': {'type': 'object', 'properties': {'code': {'type': 'string'}}, 'required': ['code']}}
         for name, what in (('terminal', 'Run a shell script.'), ('run_python', 'Run Python 3 (standard library).'))]


def ask(path, tool, code):
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(120)
        link.connect(path)
        link.sendall(json.dumps({'tool': tool, 'code': code}).encode() + b'\n')
        with link.makefile('rb') as answer:
            return json.loads(answer.readline())


def handle(message, path):
    method, ident = message.get('method'), message.get('id')
    if ident is None:
        return None
    if method == 'initialize':
        result = {'protocolVersion': message.get('params', {}).get('protocolVersion', '2025-06-18'),
                  'capabilities': {'tools': {}}, 'serverInfo': {'name': 'sandbox', 'version': '1'}}
    elif method == 'tools/list':
        result = {'tools': TOOLS}
    elif method == 'ping':
        result = {}
    elif method == 'tools/call':
        try:
            params = message['params']
            done = ask(path, {'terminal': 'terminal', 'run_python': 'python'}[params['name']], params['arguments']['code'])
            text = f"exit {done['exit_code']}{' (timed out)' if done['timed_out'] else ''}\n{done['stdout']}"
            if done['stderr']:
                text += f"\nstderr:\n{done['stderr']}"
            result = {'content': [{'type': 'text', 'text': text}], 'isError': done['exit_code'] != 0}
        except (OSError, ValueError, KeyError, TypeError) as error:
            result = {'content': [{'type': 'text', 'text': f'sandbox unavailable: {type(error).__name__}'}], 'isError': True}
    else:
        return {'jsonrpc': '2.0', 'id': ident, 'error': {'code': -32601, 'message': 'unknown method'}}
    return {'jsonrpc': '2.0', 'id': ident, 'result': result}


if __name__ == '__main__':
    for line in sys.stdin:
        try:
            reply = handle(json.loads(line), os.environ.get('DAZL_SANDBOX_SOCKET', ''))
        except (ValueError, AttributeError):
            continue
        if reply:
            print(json.dumps(reply), flush=True)
