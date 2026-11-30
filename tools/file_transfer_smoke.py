"""Smoke test for resumable, out-of-order File Transfer chunks.

Runs without a browser: posts chunks in a deliberately shuffled order and
checks that the server assembles the original bytes exactly once.
"""
import os
import shutil
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import werkzeug  # noqa: E402

# Some installed Werkzeug builds no longer expose __version__, which Flask's
# test client still reads.
if not hasattr(werkzeug, '__version__'):
    werkzeug.__version__ = '0'

from flask import Flask  # noqa: E402
from jinja2 import Environment  # noqa: E402

from addon.FileTransferServer import file_transfer_bp, routes as ft  # noqa: E402


def payload(index, length):
    return bytes([65 + (index % 26)]) * length


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def build_app(root):
    destination = root / 'destination'
    jobs = root / 'jobs'
    destination.mkdir(parents=True, exist_ok=True)
    jobs.mkdir(parents=True, exist_ok=True)

    ft.CONFIG_PATH = str(root / 'config.json')
    ft.LEGACY_CONFIG_PATH = str(root / 'missing-legacy.json')
    ft.JOBS_DIR = str(jobs)
    ft.config = dict(ft.DEFAULTS)
    ft.config['destination'] = str(destination)
    ft.config['parallel'] = 3
    ft._jobs.clear()
    ft._job_save_times.clear()
    ft.task_registry = SimpleNamespace(
        create=lambda *a, **k: None,
        update=lambda *a, **k: None,
        get=lambda *a, **k: None,
        register_cancel_handler=lambda *a, **k: None,
    )

    app = Flask(
        __name__,
        template_folder=str(ROOT / 'addon' / 'FileTransferServer' / 'templates'),
        static_folder=str(ROOT / 'addon' / 'FileTransferServer' / 'static'),
    )
    app.secret_key = 'smoke-test'
    app.register_blueprint(file_transfer_bp)
    return app, destination


def run():
    chunk_size = ft.CHUNK_SIZE
    sizes = [chunk_size + 1234, 2 * chunk_size + 77]
    expected = [b''.join(payload(i, min(chunk_size, size - offset))
                         for offset in range(0, size, chunk_size))
                for i, size in enumerate(sizes)]

    template = ROOT / 'addon' / 'FileTransferServer' / 'templates' / 'file_transfer.html'
    Environment().parse(template.read_text(encoding='utf-8'))

    with tempfile.TemporaryDirectory(prefix='vm-ft-smoke-') as tmp:
        app, destination = build_app(Path(tmp))
        client = app.test_client()

        bad = client.post('/transfer/api/config', json={'parallel': 99})
        check(bad.status_code == 400, 'parallel limit was not enforced')
        good = client.post('/transfer/api/config', json={'parallel': 3})
        check(good.status_code == 200 and good.json['config']['parallel'] == 3,
              'parallel setting was not saved')

        start = client.post('/transfer/api/upload/start', json={
            'files': [
                {'name': 'a.bin', 'path': 'a.bin', 'size': sizes[0]},
                {'name': 'b.bin', 'path': 'folder/b.bin', 'size': sizes[1]},
            ],
            'folder': '',
            'parallel': 3,
        })
        check(start.status_code == 200, f'start failed: {start.data[:200]!r}')
        job_id = start.json['job_id']
        check(start.json['parallel'] == 3, 'job did not keep its parallel setting')
        chunk_url = f'/transfer/api/upload/{job_id}/chunk'

        def send(file_index, chunk_index, data):
            response = client.post(
                chunk_url,
                data=data,
                headers={
                    'X-File-Index': str(file_index),
                    'X-Chunk-Index': str(chunk_index),
                },
            )
            check(response.status_code == 200,
                  f'chunk {file_index}:{chunk_index} failed: {response.data[:200]!r}')
            return response.json

        # File 0: send the second chunk first, then repeat it before chunk 0.
        chunks0 = [payload(0, min(chunk_size, sizes[0] - offset))
                   for offset in range(0, sizes[0], chunk_size)]
        result = send(0, 1, chunks0[1])
        check(result['next_chunk'] == 0, 'next_chunk must point at the first gap')
        check(result['received'] == len(chunks0[1]), 'late chunk was not counted')
        duplicate = send(0, 1, chunks0[1])
        check(duplicate['received'] == len(chunks0[1]), 'duplicate chunk was counted twice')
        result = send(0, 0, chunks0[0])
        check(result['next_chunk'] == 2 and result['file_status'] == 'done',
              'file 0 was not completed after filling the gap')

        ping = client.post(f'/transfer/api/upload/{job_id}/ping')
        check(ping.status_code == 200 and ping.json['ok'], 'heartbeat failed')

        # File 1: 0, 2, 1 — a parallel worker may finish chunk 2 first.
        chunks1 = [payload(1, min(chunk_size, sizes[1] - offset))
                   for offset in range(0, sizes[1], chunk_size)]
        send(1, 0, chunks1[0])
        result = send(1, 2, chunks1[2])
        check(result['next_chunk'] == 1, 'next_chunk ignored the middle gap')
        result = send(1, 1, chunks1[1])
        check(result['file_status'] == 'done', 'file 1 was not completed')

        status = client.get(f'/transfer/api/upload/{job_id}/status')
        check(status.status_code == 200, 'status lookup failed')
        payload_status = status.json
        check(payload_status['status'] == 'completed',
              f'job status is {payload_status["status"]}, expected completed')
        check(payload_status['received_bytes'] == sum(sizes), 'received bytes mismatch')

        for name, data in zip(('a.bin', 'folder/b.bin'), expected):
            target = destination / name
            check(target.is_file(), f'{name} was not finalized')
            check(target.read_bytes() == data, f'{name} bytes are wrong')

        history = client.get('/transfer/api/history')
        check(history.status_code == 200 and len(history.json) == 2, 'history is wrong')

    print('File Transfer smoke: OK (out-of-order chunks, duplicate, parallel=3, resume offsets)')


if __name__ == '__main__':
    run()
