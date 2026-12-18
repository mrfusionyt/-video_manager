import os
import re
import sys
import json
import uuid
import time
import threading
import subprocess
from datetime import datetime

from helpers.subprocess_utils import hidden_process_kwargs
import task_registry


TASKS = {}
_lock = threading.Lock()


# ===================================================================
#         ПУТИ К _dop (ffmpeg, ffprobe, deno, yt-dlp, cookies)
# ===================================================================
def _dop_dir():
    meipass = getattr(sys, '_MEIPASS', None)

    candidates = []
    if meipass:
        candidates.append(os.path.join(meipass, '_dop'))

    candidates.append(os.path.normpath(os.path.join(
        os.path.dirname(os.path.abspath(__file__)), '..', '..', '_dop'
    )))
    candidates.append(os.path.normpath(os.path.join(
        os.path.dirname(os.path.abspath(__file__)), '_dop'
    )))

    for p in candidates:
        if p and os.path.isfile(os.path.join(p, 'ffmpeg.exe')):
            return os.path.abspath(p)
    for p in candidates:
        if p and os.path.isdir(p):
            return os.path.abspath(p)
    return None


DOP_DIR = _dop_dir()

FFMPEG_DIR = None
if DOP_DIR:
    _ff = os.path.join(DOP_DIR, 'ffmpeg.exe')
    if os.path.isfile(_ff):
        FFMPEG_DIR = DOP_DIR

DENO_PATH = None
if DOP_DIR:
    _dn = os.path.join(DOP_DIR, 'deno.exe')
    if os.path.isfile(_dn):
        DENO_PATH = _dn

YTDLP_EXE = None
if DOP_DIR:
    _yd = os.path.join(DOP_DIR, 'yt-dlp.exe')
    if os.path.isfile(_yd):
        YTDLP_EXE = _yd

COOKIES_FILE = None
_cookie_candidates = []
if DOP_DIR:
    _cookie_candidates.append(os.path.join(DOP_DIR, 'cookies.txt'))
_cookie_candidates.append(os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', '..', 'cookies.txt'
)))
_cookie_candidates.append(os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), 'cookies.txt'
)))
for _c in _cookie_candidates:
    if os.path.isfile(_c):
        COOKIES_FILE = _c
        break

if DOP_DIR:
    os.environ['PATH'] = DOP_DIR + os.pathsep + os.environ.get('PATH', '')

IS_FROZEN = getattr(sys, 'frozen', False)

if not FFMPEG_DIR:
    print("[downloader] ⚠️ ffmpeg.exe not found in _dop.")
if IS_FROZEN and not YTDLP_EXE:
    print("[downloader] ⚠️ WARNING: yt-dlp.exe not found in _dop.")


# -------------------------------------------------------------------
#   Окружение для дочерних процессов (UTF-8)
# -------------------------------------------------------------------
def _sp_env():
    env = os.environ.copy()
    env['PYTHONIOENCODING'] = 'utf-8'
    # PYTHONUTF8=1 breaks curl_cffi's CA loading when certifi's path contains
    # non-ASCII characters (e.g. "Администратор"): curl fails with error 77.
    env.pop('PYTHONUTF8', None)
    env['PYTHONLEGACYWINDOWSSTDIO'] = '0'
    return env


def _ytdlp_base_cmd():
    """
    dev  → python -m yt_dlp (curl_cffi из venv)
    EXE  → standalone yt-dlp.exe из _dop
    """
    if IS_FROZEN and YTDLP_EXE:
        return [YTDLP_EXE]
    return [sys.executable, '-m', 'yt_dlp']


def _cookie_args():
    if COOKIES_FILE:
        return ['--cookies', COOKIES_FILE]
    return []


# ===================================================================
#                     СОЗДАНИЕ ЗАДАЧИ
# ===================================================================
def create_task(url, mode, save_dir):
    task_id = uuid.uuid4().hex[:12]

    with _lock:
        TASKS[task_id] = {
            'id': task_id,
            'url': url,
            'mode': mode,
            'save_dir': save_dir,
            'base_save_dir': save_dir,
            'status': 'starting',
            'returncode': None,
            'log': [],
            'created_at': datetime.now().isoformat(timespec='seconds'),
            'finished_at': None,
            'cancel_requested': False,
            'process': None,
            'started_at': time.time(),
            'current_video': None,
            'progress_percent': 0.0,
            'items_total': 0,
            'items_done': 0,
            'result_files': [],
        }

    # The shared registry is a mirror of this local cache: a failure here
    # must never prevent the download itself from starting.
    try:
        task_registry.create(
            task_id, 'pornhub_download', status='starting',
            message='Initializing...', mode=mode,
            payload={'url': url, 'mode': mode, 'save_dir': save_dir},
        )
        task_registry.register_cancel_handler(
            task_id, lambda: _cancel_internal(task_id))
    except Exception as e:
        print(f"[pornhub] registry create error for {task_id}: {e}")

    thread = threading.Thread(target=_run_download, args=(task_id,), daemon=True)
    thread.start()
    return task_id


def get_task(task_id):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return None
        result = {k: v for k, v in t.items() if k != 'process'}
        result['log'] = list(t['log'])
        result['result_files'] = list(t.get('result_files', []))
        return result


def get_all_tasks(limit=50):
    with _lock:
        items = []
        for t in TASKS.values():
            items.append({
                'id': t['id'],
                'url': t['url'],
                'mode': t['mode'],
                'save_dir': t['save_dir'],
                'status': t['status'],
                'created_at': t['created_at'],
                'finished_at': t['finished_at'],
                'log_count': len(t['log']),
                'current_video': t.get('current_video'),
                'items_total': t.get('items_total', 0),
                'items_done': t.get('items_done', 0),
                'progress_percent': t.get('progress_percent', 0.0),
                'result_files_count': len(t.get('result_files', [])),
            })
    items.sort(key=lambda x: x['created_at'], reverse=True)
    return items[:limit]


def get_log_since(task_id, offset=0):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return None, 0
        return list(t['log'])[offset:], len(t['log'])


def get_state(task_id):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return None
        return {
            'id': t['id'],
            'status': t['status'],
            'mode': t['mode'],
            'url': t['url'],
            'save_dir': t['save_dir'],
            'returncode': t['returncode'],
            'current_video': t.get('current_video'),
            'progress_percent': t.get('progress_percent', 0.0),
            'items_total': t.get('items_total', 0),
            'items_done': t.get('items_done', 0),
            'result_files': list(t.get('result_files', [])),
            'finished_at': t.get('finished_at'),
        }


def _cancel_internal(task_id):
    """Local cancellation logic shared by the HTTP route and the registry."""
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return 'not_found'
        if t['status'] in ('complete', 'error', 'cancelled'):
            return 'already_done'
        t['cancel_requested'] = True
        proc = t.get('process')
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        return 'ok'


def request_cancel(task_id):
    """Cancel adapter: the shared registry decides, local worker is signalled."""
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return 'not_found'
        if t['status'] in ('complete', 'error', 'cancelled'):
            return 'already_done'

    try:
        result = task_registry.request_cancel(task_id)
    except Exception:
        result = None

    if result == 'already_done':
        return 'already_done'
    if result == 'ok':
        # The registry normally calls the handler itself; this is a safety
        # net for tasks without a registered handler.
        with _lock:
            needs_local = not TASKS[task_id].get('cancel_requested')
        if needs_local:
            _cancel_internal(task_id)
        return 'ok'
    # No registry row (legacy task): keep the old local behaviour.
    return _cancel_internal(task_id)


_REGISTRY_TERMINAL = (
    'complete', 'completed', 'done', 'finished',
    'error', 'failed', 'cancelled', 'canceled', 'aborted',
)


def _sync_registry(task_id, status=None, message=None, final=False):
    """Mirror the local task snapshot into the shared registry, safely."""
    try:
        with _lock:
            t = TASKS.get(task_id)
            if not t:
                return
            local_status = str(status or t.get('status') or 'running')
            progress = int(t.get('progress_percent') or 0)
            if final and local_status == 'complete':
                progress = 100
            fields = {
                'status': local_status,
                'progress': progress,
                'processed': int(t.get('items_done') or 0),
                'total': int(t.get('items_total') or 0),
                'current': t.get('current_video') or '',
            }
            if (local_status not in _REGISTRY_TERMINAL
                    and t.get('cancel_requested')):
                fields['status'] = 'cancelling'
            if message is not None:
                fields['message'] = message
            if final:
                fields['result'] = {'files': len(t.get('result_files') or [])}
        task_registry.update(task_id, **fields)
    except Exception as e:
        print(f"[pornhub] registry sync error for {task_id}: {e}")
    finally:
        if final:
            try:
                task_registry.unregister_cancel_handler(task_id)
            except Exception:
                pass


def clear_all_tasks():
    # Only the local UI cache is cleared; registry rows are persistent.
    with _lock:
        TASKS.clear()


def delete_task(task_id):
    # Only the local UI cache is cleared; registry rows are persistent.
    with _lock:
        TASKS.pop(task_id, None)


# ===================================================================
#                     ПАРСИНГ ВЫВОДА YT-DLP
# ===================================================================
_DEST_RE = re.compile(r'\[download\]\s+Destination:\s+(.+)')
_MERGE_RE = re.compile(r'\[Merger\]\s+Merging formats into\s+"(.+)"')
_ALREADY_RE = re.compile(r'\[download\]\s+(.+)\s+has already been downloaded')
_PROGRESS_RE = re.compile(r'\[download\]\s+([\d.]+)%\s+of')
_ITEM_RE = re.compile(r'\[download\]\s+Downloading (?:item|video)\s+(\d+)\s+of\s+(\d+)')


def _register_file(t, path):
    if not path:
        return
    if '\ufffd' in path or '\x00' in path:
        return

    save_dir = t['save_dir']
    try:
        save_abs = os.path.abspath(save_dir)
        if os.path.isabs(path):
            full = os.path.abspath(os.path.normpath(path))
        else:
            full = os.path.abspath(os.path.normpath(os.path.join(save_abs, path)))
        rel = os.path.relpath(full, save_abs)
        rel = rel.replace('\\', '/')
    except Exception:
        return

    if rel.startswith('..') or '/..' in rel or rel == '.':
        return

    ext = os.path.splitext(rel)[1].lower()
    if ext not in ('.mp4', '.mkv', '.webm', '.mov', '.m4v',
                   '.jpg', '.jpeg', '.png', '.webp', '.gif'):
        return

    is_video = ext in ('.mp4', '.mkv', '.webm', '.mov', '.m4v')
    files = t.setdefault('result_files', [])
    for f in files:
        if f['name'] == rel:
            return
    files.append({'name': rel, 'is_video': is_video})


def _parse_line(task_id, line):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return
        old_progress = int(t.get('progress_percent') or 0)
        old_items = (t.get('items_done'), t.get('items_total'))
        old_current = t.get('current_video')

        m = _PROGRESS_RE.search(line)
        if m:
            try:
                t['progress_percent'] = float(m.group(1))
            except Exception:
                pass

        m = _ITEM_RE.search(line)
        if m:
            try:
                t['items_done'] = max(0, int(m.group(1)) - 1)
                t['items_total'] = int(m.group(2))
            except Exception:
                pass

        m = _DEST_RE.search(line)
        if m:
            path = m.group(1).strip()
            t['current_video'] = os.path.basename(path)
            t['progress_percent'] = 0.0

        m = _ALREADY_RE.search(line)
        if m:
            path = m.group(1).strip()
            t['current_video'] = os.path.basename(path)
            _register_file(t, path)

        m = _MERGE_RE.search(line)
        if m:
            path = m.group(1).strip()
            t['current_video'] = os.path.basename(path)
            t['progress_percent'] = 100.0
            _register_file(t, path)

        # One registry write per integer percent / item / current video change,
        # never per output chunk.
        changed = (
            int(t.get('progress_percent') or 0) != old_progress
            or (t.get('items_done'), t.get('items_total')) != old_items
            or t.get('current_video') != old_current
        )

    if changed:
        _sync_registry(task_id)


def _scan_new_files(task_id):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return
        save_dir = t['save_dir']
        started = t.get('started_at', 0)
    if not save_dir or not os.path.isdir(save_dir):
        return
    try:
        for root, dirs, files in os.walk(save_dir):
            for fn in files:
                ext = os.path.splitext(fn)[1].lower()
                if ext not in ('.mp4', '.mkv', '.webm', '.mov', '.m4v',
                               '.jpg', '.jpeg', '.png', '.webp', '.gif'):
                    continue
                full = os.path.join(root, fn)
                try:
                    mtime = os.path.getmtime(full)
                except Exception:
                    continue
                if started and mtime < started - 5:
                    continue
                with _lock:
                    t = TASKS.get(task_id)
                    if t:
                        _register_file(t, full)
    except Exception as e:
        print(f"[pornhub] scan error: {e}")


# ===================================================================
#                     ИМЯ КАНАЛА
# ===================================================================
def _sanitize_name(name):
    if not name:
        return None
    if '\ufffd' in name:
        return None
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', name)
    name = name.strip().strip('.')
    name = re.sub(r'\s+', ' ', name)
    if len(name) > 100:
        name = name[:100].rstrip()
    return name or None


def _base_yt_dlp_args():
    """
    Минимум флагов. yt-dlp сам выберет рабочий клиент Pornhub
    (обычно visionos), которому не нужны ни Deno, ни cookies.
    Cookies добавляются только если файл реально есть.
    """
    # Pornhub serves higher qualities only behind signed/visitor cookies in
    # some regions. Include cookies when available.
    args = _cookie_args()
    args += [
        ]
    return args


def _format_spec():
    # Max quality: highest resolution first, then fps/bitrate.
    # Pornhub exposes a small set of HLS formats; yt-dlp picks hls-2033
    # (1080p, highest bitrate) with this sort order.
    return 'best[acodec!=none]/best'


def _quality_args():
    return [
        '--format-sort', 'res,fps,vbr,abr,filesize',
        '--merge-output-format', 'mp4',
        '--no-keep-fragments',
    ]


# ===================================================================
def _build_command_single(url, save_dir):
    output_template = os.path.join(save_dir, '%(title).200B [%(id)s].%(ext)s')

    cmd = [
        *_ytdlp_base_cmd(),
        *_base_yt_dlp_args(),
        *_quality_args(),
        '-f', _format_spec(),
        '--output', output_template,
        '--no-warnings',
        '--newline',
        '--no-playlist',
    ]
    if FFMPEG_DIR:
        cmd += ['--ffmpeg-location', FFMPEG_DIR]
    cmd.append(url)
    return cmd


def _build_command_playlist(url, save_dir, mode):
    output_template = os.path.join(save_dir, '%(title).200B [%(id)s].%(ext)s')

    cmd = [
        *_ytdlp_base_cmd(),
        *_base_yt_dlp_args(),
        *_quality_args(),
        '-f', _format_spec(),
        '--output', output_template,
        '--no-warnings',
        '--newline',
        '--yes-playlist',
    ]
    if FFMPEG_DIR:
        cmd += ['--ffmpeg-location', FFMPEG_DIR]
    cmd.append(url)
    return cmd


# ===================================================================
#                     ЗАПУСК
# ===================================================================
def _append_log(task_id, line):
    with _lock:
        t = TASKS.get(task_id)
        if t is None:
            return
        if len(t['log']) > 5000:
            t['log'] = t['log'][-4000:]
        t['log'].append(line)


def _run_download(task_id):
    with _lock:
        t = TASKS.get(task_id)
        if not t:
            return
        url = t['url']
        mode = t['mode']
        base_save_dir = t.get('base_save_dir') or t['save_dir']

    try:
        os.makedirs(base_save_dir, exist_ok=True)
    except Exception as e:
        _append_log(task_id, f'❌ Cannot create save dir: {e}')
        with _lock:
            TASKS[task_id]['status'] = 'error'
            TASKS[task_id]['finished_at'] = datetime.now().isoformat(timespec='seconds')
        _sync_registry(task_id, status='error',
                       message=f'Cannot create save dir: {e}', final=True)
        return

    with _lock:
        TASKS[task_id]['status'] = 'running'
    _sync_registry(task_id, status='running', message='Starting download...')
    _append_log(task_id, '? Starting Pornhub download?')

    save_dir = base_save_dir
    cmd = _build_command_single(url, save_dir)
    _append_log(task_id, f'▶️ {" ".join(cmd)}')

    try:
        proc = subprocess.Popen(
            cmd, **hidden_process_kwargs(
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, bufsize=1, cwd=save_dir, env=_sp_env(),
            ),
        )
        with _lock:
            TASKS[task_id]['process'] = proc

        for line in proc.stdout:
            line = line.rstrip('\n').rstrip('\r')
            if not line:
                continue
            _append_log(task_id, line)
            try:
                _parse_line(task_id, line)
            except Exception:
                pass

        proc.wait()
        with _lock:
            cancelled = TASKS[task_id].get('cancel_requested')
            TASKS[task_id]['returncode'] = proc.returncode

        try:
            _scan_new_files(task_id)
        except Exception:
            pass

        if cancelled:
            _append_log(task_id, '⏹️ Cancelled by user.')
            with _lock:
                TASKS[task_id]['status'] = 'cancelled'
                TASKS[task_id]['finished_at'] = datetime.now().isoformat(timespec='seconds')
            _sync_registry(task_id, status='cancelled',
                           message='Cancelled by user.', final=True)
            return

        if proc.returncode != 0:
            _append_log(task_id, f'❌ yt-dlp exited with code {proc.returncode}')
            with _lock:
                TASKS[task_id]['status'] = 'error'
                TASKS[task_id]['finished_at'] = datetime.now().isoformat(timespec='seconds')
            _sync_registry(task_id, status='error',
                           message=f'yt-dlp exited with code {proc.returncode}',
                           final=True)
        else:
            _append_log(task_id, '✅ Download finished successfully.')
            with _lock:
                TASKS[task_id]['status'] = 'complete'
                TASKS[task_id]['finished_at'] = datetime.now().isoformat(timespec='seconds')
                TASKS[task_id]['progress_percent'] = 100.0
            _sync_registry(task_id, status='complete',
                           message='Download finished successfully.', final=True)
    except Exception as e:
        _append_log(task_id, f'❌ Error: {e}')
        with _lock:
            TASKS[task_id]['status'] = 'error'
            TASKS[task_id]['finished_at'] = datetime.now().isoformat(timespec='seconds')
        _sync_registry(task_id, status='error', message=f'Error: {e}', final=True)
    finally:
        with _lock:
            if task_id in TASKS:
                TASKS[task_id]['process'] = None
