"""Stage the existing Mac relay with an opt-in, count-only OTLP receipt."""

import argparse
import ast
from inspect import getsource
from pathlib import Path

from export_codex_session_steps import BATCH_SIZE, _rejected


def _replace_lines(source, replacements):
    lines = source.splitlines(keepends=True)
    for start, end, text in sorted(replacements, reverse=True):
        lines[start - 1:end] = [text + '\n']
    return ''.join(lines)


def _relay_loop(tree):
    # The receipt counts the exact slice sent by each unconditional batch, not the size of the service group.
    match tree.body:
        case [*_, ast.For(target=ast.Tuple(elts=[ast.Name(), ast.Name(id='spans')]),
                          body=[ast.For(target=ast.Name(id='i'), iter=stride, body=steps, orelse=[]),
                                ast.Expr(value=ast.Call(func=ast.Name(id='print'))) as summary], orelse=[])]:
            match steps:
                case [ast.Assign(targets=[ast.Name(id=payload_name)], value=payload),
                      ast.Assign(targets=[ast.Name(id=request_name)], value=build) as make_request,
                      ast.Expr(value=ast.Call(func=ast.Attribute(value=ast.Call() as request, attr='read'),
                                              args=[], keywords=[])) as read]:
                    slices = [value for part in ast.walk(payload) if isinstance(part, ast.Dict)
                              for key, value in zip(part.keys, part.values)
                              if isinstance(key, ast.Constant) and key.value == 'spans']
                    if (ast.unparse(stride) == f'range(0, len(spans), {BATCH_SIZE})'
                            and len(slices) == 1 and ast.unparse(slices[0]) == f'spans[i:i + {BATCH_SIZE}]'
                            and any(isinstance(node, ast.Name) and node.id == payload_name for node in ast.walk(build))
                            and ast.unparse(request.func) == 'urllib.request.urlopen'
                            and request.args and ast.unparse(request.args[0]) == request_name
                            and make_request.end_lineno < read.lineno):
                        return read, summary, request
    raise ValueError('Unrecognized OTLP relay body')


def _receipt_program(source):
    tree = ast.parse(source)
    read, summary, request = _relay_loop(tree)
    prints = [node for node in ast.walk(tree) if isinstance(node, ast.Call) and ast.unparse(node.func) == 'print']
    indent = ' ' * read.col_offset
    if prints != [summary.value] or not source.splitlines()[read.lineno - 1].startswith(indent):
        raise ValueError('Unrecognized OTLP relay body')
    request = ast.unparse(request)
    confirm = (f'{indent}with {request} as reply:\n'
               f'{indent}    count = len(spans[i:i + {BATCH_SIZE}])\n'
               f'{indent}    rejected = _rejected(reply.read(), count) if reply.status == 200 else None\n'
               f'{indent}if rejected is None:\n'
               f'{indent}    raise SystemExit("No valid OTLP acknowledgment")\n'
               f'{indent}rejected_total += rejected')
    body = _replace_lines(source, [(read.lineno, read.end_lineno, confirm),
                                   (summary.lineno, summary.end_lineno, '')])
    program = (getsource(_rejected) + '\nrejected_total = 0\n' + body +
               '\nprint(json.dumps({"partialSuccess": {"rejectedSpans": rejected_total}}))\n')
    compile(program, '<Codex OTLP relay>', 'exec')
    return program


def stage_receipt_relay(source):
    tree = ast.parse(source)
    post = next(node for node in tree.body if isinstance(node, ast.Assign)
                and any(getattr(target, 'id', None) == 'POST' for target in node.targets))
    sender = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'send')
    calls = [node for node in sender.body if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call)
             and ast.unparse(node.value.func) == 'subprocess.run']
    if len(calls) != 2 or ast.unparse(sender.args) != 'rows' or not isinstance(post.value, ast.Constant):
        raise ValueError('Unrecognized Mac relay sender')
    upload, send = calls
    upload_input = next(kw for kw in upload.value.keywords if kw.arg == 'input')
    if not isinstance(upload_input.value, ast.Name) or upload_input.value.id != 'POST':
        raise ValueError('Unrecognized Mac relay upload')
    upload_input.value = ast.parse('CODEX_POST if receipt else POST', mode='eval').body
    send.value.keywords.append(ast.keyword(arg='capture_output', value=ast.Name(id='receipt', ctx=ast.Load())))
    return _replace_lines(source, [
        (post.end_lineno + 1, post.end_lineno, 'CODEX_POST = ' + repr(_receipt_program(post.value.value))),
        (sender.lineno, sender.lineno, 'def send(rows, *, receipt=False):\n'
         f'    if receipt and not 0 < len(rows) <= {BATCH_SIZE}:\n'
         '        raise ValueError("A Codex receipt requires a single nonempty batch")'),
        (upload.lineno, upload.end_lineno, '    ' + ast.unparse(upload.value)),
        (send.lineno, send.end_lineno, '    response = ' + ast.unparse(send.value) +
         '\n    if receipt:\n        return response.stdout'),
    ])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('staged', type=Path)
    options = parser.parse_args()
    try:
        revised = stage_receipt_relay(options.source.read_text())
        compile(revised, str(options.staged), 'exec')
    except SyntaxError:
        parser.exit(1, 'Unrecognized OTLP relay syntax\n')
    except ValueError as error:
        parser.exit(1, f'{error}\n')
    with options.staged.open('x') as staged:
        staged.write(revised)
