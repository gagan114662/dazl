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


def _receipt_program(source):
    tree = ast.parse(source)
    reads = [node for node in ast.walk(tree) if isinstance(node, ast.Expr)
             and isinstance(node.value, ast.Call) and getattr(node.value.func, 'attr', None) == 'read'
             and isinstance(node.value.func.value, ast.Call)
             and getattr(node.value.func.value.func, 'attr', None) == 'urlopen']
    prints = [node for node in ast.walk(tree) if isinstance(node, ast.Expr)
              and isinstance(node.value, ast.Call) and getattr(node.value.func, 'id', None) == 'print']
    if len(reads) != 1 or len(prints) != 1 or reads[0].lineno >= prints[0].lineno:
        raise ValueError('Unrecognized OTLP relay body')
    read, summary = reads[0], prints[0]
    indent = ' ' * read.col_offset
    request = ast.unparse(read.value.func.value)
    confirm = (f'{indent}with {request} as reply:\n'
               f'{indent}    count = len(spans[i:i + {BATCH_SIZE}])\n'
               f'{indent}    rejected = _rejected(reply.read(), count) if reply.status == 200 else None\n'
               f'{indent}if rejected is None:\n'
               f'{indent}    raise SystemExit("No valid OTLP acknowledgment")\n'
               f'{indent}rejected_total += rejected')
    body = _replace_lines(source, [(read.lineno, read.end_lineno, confirm),
                                   (summary.lineno, summary.end_lineno, '')])
    return (getsource(_rejected) + '\nrejected_total = 0\n' + body +
            '\nprint(json.dumps({"partialSuccess": {"rejectedSpans": rejected_total}}))\n')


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
    revised = stage_receipt_relay(options.source.read_text())
    compile(revised, str(options.staged), 'exec')
    with options.staged.open('x') as staged:
        staged.write(revised)
