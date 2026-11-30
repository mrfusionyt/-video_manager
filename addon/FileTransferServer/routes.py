"""File Transfer as a VideoManager blueprint (mounted under /transfer).

The original standalone project was a FastAPI app. This module keeps its
behaviour — upload files/folders, choose a destination on the server, avoid
name collisions and show recent files — but uses Flask and stores settings in
the common VideoManager app-data folder.

Uploads are chunked jobs. The browser sends chunks from several workers, and
the server writes each chunk at its exact offset: chunks may arrive out of
order and duplicated chunks are ignored. The job state lives on the server,
so progress survives a page refresh and the transfer can be cancelled at any
moment.
"""

import json
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path

from flask import current_app, jsonify, render_template, request

import task_registry
from db.connection import APP_DATA_DIR

from . import file_transfer_bp

CONFIG_PATH = os.path.join(APP_DATA_DIR, 'file_transfer_config.json')
# Settings of the original standalone FileTransferServer, used only once.
LEGACY_CONFIG_PATH = os.path.join(os.path.dirname(__file__), 'config.json')
JOBS_DIR = os.path.join(APP_DATA_DIR, 'file_transfer_jobs')

DEFAULT_DESTINATION = (
    r'C:\FileDrop' if os.name == 'nt'
    else os.path.join(os.path.expanduser('~'), 'FileDrop')
)

DEFAULTS = {
    'destination': DEFAULT_DESTINATION,
    'max_file_size': 0,
    'preserve_structure': True,
    'collision': 'rename',
    'parallel': 3,
}

_INVALID_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')
_COLLISION_MODES = ('rename', 'overwrite', 'skip')


def valid_parallel(value, default=None):
    """Return a bounded worker count, or None when the value is unusable."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return number if MIN_PARALLEL <= number <= MAX_PARALLEL else None


CHUNK_SIZE = 8 * 1024 * 1024
MAX_CHUNK_SIZE = 8 * 1024 * 1024
MIN_PARALLEL = 1
MAX_PARALLEL = 8
JOB_TTL_SECONDS = 24 * 60 * 60
MAX_FILES_PER_JOB = 5000
JOB_SAVE_INTERVAL = 2.0

_jobs = {}
_job_save_times = {}
_jobs_lock = threading.RLock()


def load_config():
    data = dict(DEFAULTS)
    saved = {}
    try:
        with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
            saved = json.load(f) or {}
    except (OSError, ValueError, TypeError):
        pass

    # Keep the destination chosen in the old standalone app on first launch.
    # Credentials/port from that app are not needed inside VideoManager.
    if not saved:
        try:
            with open(LEGACY_CONFIG_PATH, 'r', encoding='utf-8') as f:
                legacy = json.load(f) or {}
            saved = {key: legacy[key] for key in DEFAULTS if key in legacy}
        except (OSError, ValueError, TypeError):
            pass

    for key in DEFAULTS:
        if key in saved:
            data[key] = saved[key]

    try:
        data['max_file_size'] = max(0, int(data['max_file_size'] or 0))
    except (TypeError, ValueError):
        data['max_file_size'] = 0
    data['preserve_structure'] = bool(data['preserve_structure'])
    if data['collision'] not in _COLLISION_MODES:
        data['collision'] = 'rename'
    data['parallel'] = valid_parallel(data.get('parallel'), DEFAULTS['parallel'])
    return data


config = load_config()


def public_config():
    return {
        'destination': str(destination()),
        'max_file_size': int(config.get('max_file_size') or 0),
        'preserve_structure': bool(config.get('preserve_structure', True)),
        'collision': config.get('collision', 'rename'),
        'parallel': int(config.get('parallel') or DEFAULTS['parallel']),
        'min_parallel': MIN_PARALLEL,
        'max_parallel': MAX_PARALLEL,
    }


def save_config():
    os.makedirs(APP_DATA_DIR, exist_ok=True)
    tmp = CONFIG_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(config, f, indent=4, ensure_ascii=False)
    os.replace(tmp, CONFIG_PATH)


def destination():
    path = Path(str(config.get('destination') or DEFAULT_DESTINATION)).expanduser()
    path.mkdir(parents=True, exist_ok=True)
    return path


def safe_part(part):
    """Keep Unicode names but remove characters Windows cannot use in a path."""
    part = _INVALID_CHARS.sub('_', str(part).strip()).rstrip(' .')
    if not part or part in ('.', '..'):
        return None
    return part


def safe_target(relative, root):
    """Resolve a relative upload path and make sure it stays inside root."""
    raw = str(relative or 'uploaded_file').replace('\\', '/')
    parts = [p for p in (safe_part(x) for x in raw.split('/')) if p]
    target = root.joinpath(*(parts or ['uploaded_file']))
    try:
        target.resolve().relative_to(root.resolve())
    except ValueError:
        raise ValueError('Invalid file path')
    return target


def upload_relative(item, folder, preserve):
    """Build a destination-relative path, optionally wrapping it in a folder.

    Browsers on phones often report no webkitRelativePath, so the selected
    folder name can be supplied separately by the page.
    """
    name = str(item.get('name') or 'uploaded_file')
    raw = str(item.get('path') or name).replace('\\', '/')
    parts = [p for p in (safe_part(x) for x in raw.split('/')) if p]
    if not parts:
        parts = [safe_part(name) or 'uploaded_file']
    # webkitRelativePath already starts with the selected folder name.
    if folder and '/' not in folder and parts and parts[0].lower() == folder.lower():
        parts = parts[1:]
    if not preserve:
        parts = parts[-1:]
    if folder:
        parts = [folder] + parts
    return '/'.join(parts)


def collision_target(path, mode=None):
    mode = mode or config.get('collision', 'rename')
    if mode != 'rename' or not path.exists():
        return path
    n = 1
    while True:
        candidate = path.with_name(f'{path.stem} ({n}){path.suffix}')
        if not candidate.exists():
            return candidate
        n += 1


def settings_snapshot():
    return {
        'destination': str(destination()),
        'max_file_size': int(config.get('max_file_size') or 0),
        'preserve_structure': bool(config.get('preserve_structure', True)),
        'collision': config.get('collision', 'rename'),
        'parallel': int(config.get('parallel') or DEFAULTS['parallel']),
    }


def _iso(ts):
    return datetime.fromtimestamp(ts).isoformat(timespec='seconds')


def save_job(job):
    path = os.path.join(job['dir'], 'job.json')
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(job, f, ensure_ascii=False)
    os.replace(tmp, path)


def maybe_save_job(job, force=False):
    """Persist state, but not on every chunk: the JSON grows with file count."""
    job_id = job['id']
    now = time.time()
    if force or now - _job_save_times.get(job_id, 0) >= JOB_SAVE_INTERVAL:
        save_job(job)
        _job_save_times[job_id] = now


def chunk_count(size, chunk_size=CHUNK_SIZE):
    """Number of 8 MiB chunks needed for a file of the given size."""
    return (max(0, int(size)) + chunk_size - 1) // chunk_size


def expected_chunk_length(size, chunk_index, chunk_size=CHUNK_SIZE):
    """Expected bytes for one chunk index, including the short final chunk."""
    offset = int(chunk_index) * chunk_size
    if offset >= int(size):
        return 0
    return min(chunk_size, int(size) - offset)


def next_missing_chunk(chunks, size, chunk_size=CHUNK_SIZE):
    """Smallest chunk index that has not been accepted yet."""
    index = 0
    total = chunk_count(size, chunk_size)
    while index < total and str(index) in chunks:
        index += 1
    return index


def ensure_chunk_state(file_state):
    """Normalise chunk bookkeeping, including jobs created by older builds."""
    size = int(file_state.get('size') or 0)
    chunks = file_state.get('chunks')
    if not isinstance(chunks, dict):
        # Older jobs only stored a contiguous chunk counter.
        chunks = {
            str(i): expected_chunk_length(size, i)
            for i in range(int(file_state.get('chunks_received') or 0))
        }
        chunks = {k: v for k, v in chunks.items() if v > 0}
    else:
        chunks = {
            str(k): int(v) for k, v in chunks.items()
            if str(k).isdigit() and int(v) > 0
        }
    file_state['chunks'] = chunks
    file_state['received'] = sum(chunks.values())
    file_state['chunks_received'] = len(chunks)
    file_state['next_chunk'] = next_missing_chunk(chunks, size)
    if not size or file_state['received'] >= size:
        if file_state.get('status') in ('pending', 'uploading'):
            file_state['status'] = 'done'


def migrate_job_chunks(job):
    for file_state in job.get('files', []):
        ensure_chunk_state(file_state)


_JOB_STATUS_MAP = {
    'uploading': 'uploading',
    'completed': 'complete',
    'cancelled': 'cancelled',
    'error': 'error',
}


def _sync_job_task(job):
    """Mirror a transfer job into the unified task registry."""
    total = int(job.get('total_bytes') or 0)
    received = sum(int(f.get('received') or 0) for f in job.get('files', []))
    status = _JOB_STATUS_MAP.get(job.get('status'), job.get('status') or 'uploading')
    message = (f"{len(job.get('uploaded') or [])} file(s) uploaded, "
               f"{len(job.get('skipped') or [])} skipped")
    fields = {
        'status': status,
        'progress': min(100, round(received * 100 / total)) if total else 100,
        'processed': received,
        'total': total,
        'message': message,
        'current': job.get('folder') or '',
    }
    if status in ('complete', 'cancelled', 'error'):
        fields['result'] = {
            'uploaded': len(job.get('uploaded') or []),
            'skipped': len(job.get('skipped') or []),
            'errors': len(job.get('errors') or []),
        }
    existing = task_registry.get(job['id'])
    if existing is None:
        task_registry.create(job['id'], 'file_transfer', **fields)
    else:
        task_registry.update(job['id'], **fields)


def _cancel_job_internal(job_id):
    """Idempotent cancellation shared by the transfer UI and task registry."""
    job = get_job(job_id)
    if job is None:
        return 'not_found'
    with _jobs_lock:
        if job['status'] in ('completed', 'cancelled', 'error'):
            return 'already_done'
        job['status'] = 'cancelled'
        job['updated'] = time.time()
        for f in job['files']:
            if f.get('temp'):
                try:
                    Path(f['temp']).unlink(missing_ok=True)
                except OSError:
                    pass
        maybe_save_job(job, force=True)
        _sync_job_task(job)
    return 'ok'


def cleanup_jobs():
    """Drop finished/abandoned jobs older than one day."""
    now = time.time()
    with _jobs_lock:
        for job_id, job in list(_jobs.items()):
            if now - job['updated'] > JOB_TTL_SECONDS:
                _jobs.pop(job_id, None)
                _job_save_times.pop(job_id, None)
                shutil.rmtree(job['dir'], ignore_errors=True)
        try:
            for entry in os.scandir(JOBS_DIR):
                if entry.is_dir() and entry.name not in _jobs:
                    if now - entry.stat().st_mtime > JOB_TTL_SECONDS:
                        shutil.rmtree(entry.path, ignore_errors=True)
        except OSError:
            pass


def get_job(job_id):
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job is not None:
            return job
        path = os.path.join(JOBS_DIR, job_id, 'job.json')
        if not os.path.isfile(path):
            return None
        try:
            with open(path, 'r', encoding='utf-8') as f:
                job = json.load(f)
            if not job.get('dir') or not os.path.isdir(job['dir']):
                return None
            migrate_job_chunks(job)
            _jobs[job_id] = job
            if job['status'] == 'uploading':
                maybe_finalize(job)
            maybe_save_job(job, force=True)
            _sync_job_task(job)
            task_registry.register_cancel_handler(
                job_id, lambda: _cancel_job_internal(job_id))
            return job
        except (OSError, ValueError, TypeError):
            return None


def job_payload(job):
    files = []
    for f in job['files']:
        status = f['status']
        if status == 'pending' and f['received'] > 0:
            status = 'uploading'
        files.append({
            'index': f['index'],
            'name': f['name'],
            'path': f['path'],
            'size': f['size'],
            'received': f['received'],
            'chunks_received': f['chunks_received'],
            'next_chunk': f.get('next_chunk', 0),
            'status': status,
            'error': f.get('error'),
        })

    total = int(job['total_bytes'])
    received = sum(int(f['received']) for f in job['files'])
    return {
        'job_id': job['id'],
        'status': job['status'],
        'folder': job.get('folder') or '',
        'chunk_size': CHUNK_SIZE,
        'parallel': int(job.get('parallel') or DEFAULTS['parallel']),
        'total_bytes': total,
        'received_bytes': received,
        'percent': min(100, round(received * 100 / total)) if total else 100,
        'files': files,
        'uploaded': job['uploaded'],
        'skipped': job['skipped'],
        'errors': job['errors'],
        'started': _iso(job['started']),
        'updated': _iso(job['updated']),
    }


def chunk_payload(job, file_state):
    """Small response for a single accepted chunk (no full file list)."""
    total = int(job['total_bytes'])
    received = sum(int(f['received']) for f in job['files'])
    return {
        'job_id': job['id'],
        'status': job['status'],
        'chunk_size': CHUNK_SIZE,
        'file_index': file_state['index'],
        'file_status': file_state['status'],
        'received': int(file_state['received']),
        'chunks_received': int(file_state['chunks_received']),
        'next_chunk': int(file_state.get('next_chunk') or 0),
        'received_bytes': received,
        'total_bytes': total,
        'percent': min(100, round(received * 100 / total)) if total else 100,
    }


def finalize_job(job):
    """Move completed chunks into the destination folder."""
    root = Path(job['destination'])
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        job['status'] = 'error'
        job['errors'].append({'file': '', 'error': f'Cannot use destination: {e}'})
        return

    for f in job['files']:
        if not f['accept'] or f['status'] in ('skipped', 'error'):
            continue
        temp = Path(f['temp']) if f['temp'] else None
        if temp is None or not temp.exists():
            f['status'] = 'error'
            job['errors'].append({'file': f['name'], 'error': 'Uploaded data is missing'})
            continue
        try:
            target = safe_target(f['path'], root)
            if job['collision'] == 'skip' and target.exists():
                f['status'] = 'skipped'
                job['skipped'].append(f['path'])
                continue
            target = collision_target(target, job['collision'])
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(temp), str(target))
            job['uploaded'].append({
                'name': target.name,
                'path': str(target),
                'size': target.stat().st_size,
                'time': datetime.now().isoformat(timespec='seconds'),
            })
            f['status'] = 'done'
        except Exception as e:
            f['status'] = 'error'
            job['errors'].append({'file': f['name'], 'error': str(e)})
        finally:
            if temp is not None:
                try:
                    temp.unlink(missing_ok=True)
                except OSError:
                    pass

    job['status'] = 'completed'
    job['updated'] = time.time()
    maybe_save_job(job, force=True)
    _sync_job_task(job)


def maybe_finalize(job):
    for f in job['files']:
        if f['accept'] and f['status'] not in ('done', 'error', 'skipped'):
            return False
    finalize_job(job)
    return True


@file_transfer_bp.route('/')
def index():
    return render_template('file_transfer.html', transfer_config=public_config())


@file_transfer_bp.route('/api/config')
def get_config():
    return jsonify(public_config())


@file_transfer_bp.route('/api/config', methods=['POST'])
def update_config():
    data = request.get_json(silent=True) or {}
    updated = dict(config)

    if 'destination' in data:
        raw = str(data['destination']).strip()
        if not raw:
            return jsonify({'error': 'Destination path cannot be empty'}), 400
        try:
            path = Path(raw).expanduser()
            path.mkdir(parents=True, exist_ok=True)
            if not path.is_dir():
                raise ValueError('Not a directory')
            updated['destination'] = str(path.resolve())
        except Exception as e:
            return jsonify({'error': f'Cannot use path: {e}'}), 400

    if 'max_file_size' in data:
        try:
            updated['max_file_size'] = max(0, int(data['max_file_size']))
        except (TypeError, ValueError):
            return jsonify({'error': 'Invalid file size limit'}), 400

    if 'preserve_structure' in data:
        updated['preserve_structure'] = bool(data['preserve_structure'])

    if 'collision' in data:
        if data['collision'] not in _COLLISION_MODES:
            return jsonify({'error': 'Invalid collision setting'}), 400
        updated['collision'] = data['collision']

    if 'parallel' in data:
        parallel = valid_parallel(data['parallel'])
        if parallel is None:
            return jsonify({
                'error': f'Parallel streams must be {MIN_PARALLEL}-{MAX_PARALLEL}',
            }), 400
        updated['parallel'] = parallel

    config.update(updated)
    save_config()
    return jsonify({'success': True, 'config': public_config()})


@file_transfer_bp.route('/api/upload/start', methods=['POST'])
def start_upload():
    data = request.get_json(silent=True) or {}
    items = data.get('files') or []
    folder = safe_part(data.get('folder') or '') or ''
    if not isinstance(items, list) or not items:
        return jsonify({'error': 'No files selected'}), 400
    if len(items) > MAX_FILES_PER_JOB:
        return jsonify({'error': f'Too many files (limit {MAX_FILES_PER_JOB})'}), 400

    cleanup_jobs()
    snap = settings_snapshot()
    parallel = valid_parallel(data.get('parallel')) if 'parallel' in data else snap['parallel']
    if parallel is None:
        return jsonify({
            'error': f'Parallel streams must be {MIN_PARALLEL}-{MAX_PARALLEL}',
        }), 400
    root = Path(snap['destination'])
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        return jsonify({'error': f'Cannot use destination: {e}'}), 400

    job_id = secrets.token_urlsafe(16)
    job_dir = os.path.join(JOBS_DIR, job_id)
    try:
        os.makedirs(job_dir, exist_ok=True)
    except OSError as e:
        return jsonify({'error': f'Cannot create job: {e}'}), 500

    now = time.time()
    job = {
        'id': job_id,
        'dir': job_dir,
        'status': 'uploading',
        'started': now,
        'updated': now,
        'total_bytes': 0,
        'files': [],
        'uploaded': [],
        'skipped': [],
        'errors': [],
        'destination': snap['destination'],
        'folder': folder,
        'collision': snap['collision'],
        'preserve_structure': snap['preserve_structure'],
        'max_file_size': snap['max_file_size'],
        'parallel': parallel,
    }

    preserve = bool(snap['preserve_structure'])
    for i, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        name = str(item.get('name') or 'uploaded_file')
        try:
            rel_path = upload_relative(item, folder, preserve)
            rel = safe_target(rel_path, root).relative_to(root).as_posix()
            size = max(0, int(item.get('size') or 0))
        except (ValueError, TypeError):
            job['errors'].append({'file': name, 'error': 'Invalid file path or size'})
            continue

        accept = True
        status = 'pending'
        error = None
        if snap['max_file_size'] and size > snap['max_file_size']:
            accept = False
            status = 'error'
            error = 'File exceeds the size limit'
            job['errors'].append({'file': name, 'error': error})
        elif snap['collision'] == 'skip' and safe_target(rel, root).exists():
            accept = False
            status = 'skipped'
            job['skipped'].append(rel)

        temp = None
        if accept:
            try:
                fd, temp = tempfile.mkstemp(prefix=f'file{i}.', suffix='.part', dir=job_dir)
                os.close(fd)
                if size == 0:
                    status = 'done'
                job['total_bytes'] += size
            except OSError as e:
                accept = False
                status = 'error'
                error = f'Cannot prepare upload: {e}'
                temp = None
                job['errors'].append({'file': name, 'error': error})

        job['files'].append({
            'index': i,
            'name': name,
            'path': rel,
            'size': size,
            'received': 0,
            'chunks_received': 0,
            'chunks': {},
            'next_chunk': 0,
            'temp': temp,
            'status': status,
            'error': error,
            'accept': accept,
        })

    if not job['files']:
        return jsonify({'error': 'No valid files selected'}), 400

    with _jobs_lock:
        _jobs[job_id] = job
        maybe_finalize(job)
        maybe_save_job(job, force=True)
        payload = job_payload(job)
        _sync_job_task(job)
    task_registry.register_cancel_handler(
        job_id, lambda: _cancel_job_internal(job_id))

    return jsonify({
        'job_id': job_id,
        'chunk_size': CHUNK_SIZE,
        'parallel': parallel,
        'status': payload['status'],
    })


@file_transfer_bp.route('/api/upload/<job_id>/chunk', methods=['POST'])
def upload_chunk(job_id):
    if get_job(job_id) is None:
        return jsonify({'error': 'Upload job not found'}), 404

    index_raw = request.headers.get('X-File-Index')
    chunk_raw = request.headers.get('X-Chunk-Index')
    if index_raw is None or chunk_raw is None:
        index_raw = request.form.get('index', -1)
        chunk_raw = request.form.get('chunk', -1)
    try:
        index = int(index_raw)
        chunk_index = int(chunk_raw)
    except (TypeError, ValueError):
        return jsonify({'error': 'Invalid chunk index'}), 400

    # Reading an 8 MiB body over WiFi can take a second. Do it before taking
    # the global lock so /status, /cancel and other jobs are not blocked.
    content_length = request.content_length
    if content_length is not None and content_length > MAX_CHUNK_SIZE:
        return jsonify({'error': 'Chunk is too large'}), 413
    read_started = time.perf_counter()
    data = request.get_data()
    read_ms = (time.perf_counter() - read_started) * 1000
    if not data:
        return jsonify({'error': 'Empty chunk'}), 400
    if len(data) > MAX_CHUNK_SIZE:
        return jsonify({'error': 'Chunk is too large'}), 413

    with _jobs_lock:
        job = get_job(job_id)
        if job is None:
            return jsonify({'error': 'Upload job not found'}), 404
        # The job may have been cancelled while the body was still arriving.
        if job['status'] != 'uploading':
            return jsonify({
                'error': 'Upload job is not active',
                'status': job['status'],
            }), 409
        if index < 0 or index >= len(job['files']):
            return jsonify({'error': 'Invalid file index'}), 400
        file_state = job['files'][index]
        if not file_state['accept']:
            return jsonify({'error': 'This file is not being uploaded'}), 409

        ensure_chunk_state(file_state)
        expected = expected_chunk_length(file_state['size'], chunk_index)
        if chunk_index < 0 or expected == 0:
            return jsonify({'error': 'Invalid chunk index'}), 400
        if len(data) != expected:
            return jsonify({'error': 'Unexpected chunk size'}), 400
        if not file_state.get('temp'):
            return jsonify({'error': 'This file is not being uploaded'}), 409

        chunk_key = str(chunk_index)
        chunks = file_state['chunks']
        if chunk_key in chunks:
            # A worker retried a chunk that had already landed — nothing to do.
            return jsonify(chunk_payload(job, file_state))

        # Writing by offset lets workers send different chunks of the same file
        # in parallel. A gap before this chunk is filled with zeros until its
        # own request arrives; every byte is written exactly once.
        offset = chunk_index * CHUNK_SIZE
        write_started = time.perf_counter()
        try:
            with open(file_state['temp'], 'r+b') as out:
                out.seek(offset)
                out.write(data)
        except OSError as e:
            return jsonify({'error': f'Cannot save chunk: {e}'}), 500
        write_ms = (time.perf_counter() - write_started) * 1000

        chunks[chunk_key] = len(data)
        file_state['received'] += len(data)
        file_state['chunks_received'] = len(chunks)
        while str(file_state['next_chunk']) in chunks:
            file_state['next_chunk'] += 1
        file_done = file_state['received'] >= file_state['size']
        job['updated'] = time.time()
        if file_done:
            file_state['status'] = 'done'

        save_started = time.perf_counter()
        finalized = maybe_finalize(job)
        maybe_save_job(job, force=finalized or file_done)
        save_ms = (time.perf_counter() - save_started) * 1000
        _sync_job_task(job)
        current_app.logger.debug(
            '[transfer] job=%s file=%s chunk=%s bytes=%d next=%s '
            'read=%.0fms write=%.0fms persist=%.0fms',
            job_id, index, chunk_index, len(data), file_state['next_chunk'],
            read_ms, write_ms, save_ms,
        )
        return jsonify(chunk_payload(job, file_state))


@file_transfer_bp.route('/api/upload/<job_id>/status')
def upload_status(job_id):
    job = get_job(job_id)
    if job is None:
        return jsonify({'error': 'Upload job not found'}), 404
    with _jobs_lock:
        return jsonify(job_payload(job))


@file_transfer_bp.route('/api/upload/<job_id>/ping', methods=['POST'])
def ping_upload(job_id):
    """Keep an active job fresh while the page is hidden or the phone sleeps."""
    job = get_job(job_id)
    if job is None:
        return jsonify({'error': 'Upload job not found'}), 404
    with _jobs_lock:
        job['updated'] = time.time()
        maybe_save_job(job)
        _sync_job_task(job)
    return jsonify({'ok': True, 'status': job['status']})


@file_transfer_bp.route('/api/upload/<job_id>/cancel', methods=['POST'])
def cancel_upload(job_id):
    result = _cancel_job_internal(job_id)
    if result == 'not_found':
        return jsonify({'error': 'Upload job not found'}), 404
    return jsonify(job_payload(get_job(job_id)))


@file_transfer_bp.route('/api/history')
def history():
    try:
        entries = []
        for path in destination().rglob('*'):
            if not path.is_file():
                continue
            stat = path.stat()
            entries.append({
                'name': path.name,
                'path': str(path),
                'size': stat.st_size,
                'modified': datetime.fromtimestamp(stat.st_mtime).isoformat(timespec='seconds'),
            })
        entries.sort(key=lambda x: x['modified'], reverse=True)
        return jsonify(entries[:100])
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@file_transfer_bp.route('/api/health')
def health():
    return jsonify({
        'status': 'ok',
        'destination': str(destination()),
        'time': datetime.now().isoformat(timespec='seconds'),
    })
