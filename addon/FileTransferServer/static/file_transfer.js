/* File Transfer addon — parallel, resumable background uploads. */
(function () {
    'use strict';

    const $ = id => document.getElementById(id);
    if (!$('uploadBtn')) return;

    const LS_JOB = 'vm_ft_active_job';
    const DB_NAME = 'vm_file_transfer';
    const DB_STORE = 'blobs';
    // Big videos must not be copied into IndexedDB: a phone cannot afford a
    // second 80 GB copy of a 20-file selection. Only small files are cached.
    const SOURCE_CACHE_LIMIT = 64 * 1024 * 1024;

    let chosenFiles = [];
    let activeJob = null;
    let lastDetectedFolder = '';
    let folderEdited = false;
    let worker = null;
    let lastSample = { bytes: 0, time: 0, speed: 0 };
    let lastDomUpdate = 0;
    let lastRenderedStatus = '';
    const DOM_UPDATE_MS = 150;

    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

    function timingsEnabled() {
        try {
            return localStorage.getItem('vm_ft_timings') === '1';
        } catch (_) {
            return false;
        }
    }

    function fmtBytes(n) {
        if (!n) return '0 B';
        if (n < 1024) return `${n} B`;
        if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
        if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
        return `${(n / 1024 ** 3).toFixed(2)} GB`;
    }

    function fmtSpeed(bytesPerSecond) {
        return bytesPerSecond > 0 ? `${fmtBytes(Math.round(bytesPerSecond))}/s` : '0 B/s';
    }

    function setStatus(el, message, type) {
        el.textContent = message;
        el.className = 'ft-status' + (type ? ' ' + type : '');
    }

    async function api(url, options) {
        const response = await fetch(url, { cache: 'no-store', ...options });
        let data = {};
        try {
            data = await response.json();
        } catch (_) {
            /* empty / non-JSON response */
        }
        if (!response.ok) {
            const error = new Error(data.error || data.detail || `${response.status} ${response.statusText}`);
            error.status = response.status;
            error.data = data;
            throw error;
        }
        return data;
    }

    function jobUrl(template, jobId) {
        return template.replace('__job__', encodeURIComponent(jobId));
    }

    /* --- IndexedDB: only small files are cached across a page reload --- */

    function requestDone(request) {
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
        });
    }

    function transactionDone(transaction) {
        return new Promise((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error || new Error('IndexedDB error'));
            transaction.onabort = () => reject(transaction.error || new Error('IndexedDB aborted'));
        });
    }

    function openDb() {
        return new Promise((resolve, reject) => {
            if (!window.indexedDB) {
                reject(new Error('IndexedDB is unavailable'));
                return;
            }
            const request = indexedDB.open(DB_NAME, 1);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('Cannot open IndexedDB'));
        });
    }

    async function dbPut(key, value) {
        const db = await openDb();
        try {
            const transaction = db.transaction(DB_STORE, 'readwrite');
            transaction.objectStore(DB_STORE).put(value, key);
            await transactionDone(transaction);
        } finally {
            db.close();
        }
    }

    async function dbGet(key) {
        const db = await openDb();
        try {
            const transaction = db.transaction(DB_STORE, 'readonly');
            const done = transactionDone(transaction);
            const result = await requestDone(transaction.objectStore(DB_STORE).get(key));
            await done;
            return result || null;
        } finally {
            db.close();
        }
    }

    async function dbDeletePrefix(prefix) {
        const db = await openDb();
        try {
            const transaction = db.transaction(DB_STORE, 'readwrite');
            const store = transaction.objectStore(DB_STORE);
            const done = transactionDone(transaction);
            const keys = await requestDone(store.getAllKeys());
            keys.filter(key => String(key).startsWith(prefix)).forEach(key => store.delete(key));
            await done;
        } finally {
            db.close();
        }
    }

    function namedBlob(blob, fileState) {
        if (!blob) return null;
        if (blob.name === fileState.name && blob.size === fileState.size) return blob;
        try {
            return new File([blob], fileState.name, { type: fileState.type || '' });
        } catch (_) {
            return null;
        }
    }

    /* --- Settings --- */

    function applyConfig(config) {
        $('destination').value = config.destination || '';
        $('collision').value = config.collision || 'rename';
        $('preserveStructure').checked = Boolean(config.preserve_structure);
        $('maxFileSize').value = String(Math.round((config.max_file_size || 0) / 1048576));
        const min = Number(config.min_parallel) || 1;
        const max = Number(config.max_parallel) || 8;
        const parallel = Math.min(max, Math.max(min, Number(config.parallel) || 3));
        $('parallel').value = String(parallel);
        $('parallel').min = String(min);
        $('parallel').max = String(max);
    }

    async function loadConfig() {
        try {
            applyConfig(await api(FT_API.config));
            setStatus($('configStatus'), 'Server settings loaded', 'ok');
        } catch (e) {
            setStatus($('configStatus'), 'Could not load settings: ' + e.message, 'error');
        }
    }

    async function saveConfig() {
        const destination = $('destination').value.trim();
        if (!destination) {
            setStatus($('configStatus'), 'Enter a destination path', 'error');
            return;
        }
        const mb = Number($('maxFileSize').value);
        if (!Number.isFinite(mb) || mb < 0) {
            setStatus($('configStatus'), 'Invalid file size limit', 'error');
            return;
        }
        const parallel = Number($('parallel').value);
        const min = Number($('parallel').min) || 1;
        const max = Number($('parallel').max) || 8;
        if (!Number.isInteger(parallel) || parallel < min || parallel > max) {
            setStatus($('configStatus'), `Parallel streams must be ${min}–${max}`, 'error');
            return;
        }

        $('saveConfig').disabled = true;
        try {
            const result = await api(FT_API.saveConfig, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    destination: destination,
                    max_file_size: Math.round(mb * 1048576),
                    preserve_structure: $('preserveStructure').checked,
                    collision: $('collision').value,
                    parallel: parallel,
                }),
            });
            applyConfig(result.config);
            setStatus($('configStatus'), 'Destination saved: ' + result.config.destination, 'ok');
            await refreshHistory();
        } catch (e) {
            setStatus($('configStatus'), 'Error: ' + e.message, 'error');
        } finally {
            $('saveConfig').disabled = false;
        }
    }

    /* --- File selection --- */

    function detectFolderName() {
        const input = $('folderInput');
        if (!input.files || !input.files.length) return '';
        const relative = String(input.files[0].webkitRelativePath || '').replace(/\\/g, '/');
        const parts = relative.split('/').filter(Boolean);
        if (parts.length > 1) return parts[0];
        try {
            const entries = input.webkitEntries || [];
            if (entries.length && entries[0].name) return entries[0].name;
        } catch (_) {
            /* some mobile browsers expose neither path nor entries */
        }
        return '';
    }

    function selectionUpdate() {
        const seen = new Map();
        [...$('fileInput').files, ...$('folderInput').files].forEach(file => {
            seen.set(`${file.webkitRelativePath || file.name}|${file.size}`, file);
        });
        chosenFiles = [...seen.values()];
        const total = chosenFiles.reduce((sum, file) => sum + file.size, 0);

        if ($('folderInput').files.length) {
            const detected = detectFolderName();
            if (!folderEdited && detected && detected !== lastDetectedFolder) {
                $('folderName').value = detected;
            }
            lastDetectedFolder = detected;
        } else {
            lastDetectedFolder = '';
        }
        const folder = $('folderName').value.trim();

        $('selectedTitle').textContent = chosenFiles.length
            ? `${chosenFiles.length} file(s) selected`
            : 'Nothing selected';
        const details = [`Total size · ${fmtBytes(total)}`];
        if (folder) details.unshift(`Folder on server · ${folder}`);
        $('selectedDetail').textContent = chosenFiles.length
            ? details.join(' · ')
            : 'Add files or a folder above';
        $('uploadBtn').disabled = !chosenFiles.length || Boolean(activeJob);
    }

    function clearSelection() {
        $('fileInput').value = '';
        $('folderInput').value = '';
        $('folderName').value = '';
        lastDetectedFolder = '';
        folderEdited = false;
        chosenFiles = [];
        selectionUpdate();
        setStatus($('uploadStatus'), '');
    }

    /* --- Progress UI --- */

    function resetSpeed(baselineBytes) {
        lastSample = { bytes: Number(baselineBytes) || 0, time: performance.now(), speed: 0 };
    }

    function showProgress() {
        $('progressPanel').hidden = false;
    }

    function hideProgress() {
        $('progressPanel').hidden = true;
        $('progressBar').style.width = '0%';
        $('progressPercent').textContent = '0%';
        $('progressSpeed').textContent = '0 B/s';
        $('progressBytes').textContent = '0 B / 0 B';
    }

    function updateProgress(status, activeNames) {
        const percent = Number(status.percent) || 0;
        const bytes = Math.max(Number(status.received_bytes) || 0, lastSample.bytes);
        const now = performance.now();

        if (bytes > lastSample.bytes && now > lastSample.time) {
            const instant = (bytes - lastSample.bytes) * 1000 / (now - lastSample.time);
            lastSample.speed = lastSample.speed
                ? lastSample.speed * 0.65 + instant * 0.35
                : instant;
        } else if (status.status !== 'uploading') {
            lastSample.speed = 0;
        }
        lastSample.bytes = bytes;
        lastSample.time = now;

        const statusChanged = status.status !== lastRenderedStatus;
        lastRenderedStatus = status.status;
        if (!statusChanged && now - lastDomUpdate < DOM_UPDATE_MS) return;
        lastDomUpdate = now;

        $('progressBar').style.width = percent + '%';
        $('progressPercent').textContent = percent + '%';
        $('progressSpeed').textContent = status.status === 'uploading'
            ? fmtSpeed(lastSample.speed)
            : '—';
        $('progressBytes').textContent = `${fmtBytes(bytes)} / ${fmtBytes(status.total_bytes)}`;

        const names = activeNames || [];
        const pending = status.files.filter(f =>
            (f.status === 'pending' || f.status === 'uploading') && f.received < f.size);
        if (names.length) {
            const label = names.length > 2
                ? `${names.slice(0, 2).join(', ')} +${names.length - 2}`
                : names.join(', ');
            $('progressFile').textContent = `${names.length} in parallel · ${label}`;
        } else if (pending.length) {
            const current = pending[0];
            $('progressFile').textContent = `${current.name} · ${current.index + 1}/${status.files.length}`;
        } else {
            $('progressFile').textContent = 'All files handled';
        }
        $('progressTitle').textContent = status.status === 'uploading'
            ? 'Uploading…'
            : status.status === 'cancelled'
                ? 'Upload cancelled'
                : status.status === 'completed'
                    ? 'Upload complete'
                    : 'Finalizing…';
    }

    /* --- Upload workers --- */

    function ensureWorker() {
        if (worker) return worker;
        try {
            worker = new Worker(FT_API.worker);
        } catch (e) {
            setStatus($('uploadStatus'), 'Background upload is unavailable: ' + e.message, 'error');
            return null;
        }
        worker.onmessage = event => handleWorkerMessage(event.data || {});
        worker.onerror = event => {
            setStatus($('uploadStatus'), 'Background upload error: ' + (event.message || 'unknown'), 'error');
        };
        worker.postMessage({ type: 'config', api: FT_API, timings: timingsEnabled() });
        return worker;
    }

    function showResumePrompt(message) {
        const names = message.names || [];
        const label = names.length
            ? (names.length > 3
                ? `${names.slice(0, 3).join(', ')} +${names.length - 3}`
                : names.join(', '))
            : 'selected files';
        $('resumeText').textContent =
            `Select ${message.indexes.length} file(s) again to continue: ${label}`;
        $('resumeBtn').textContent = 'Select files';
        $('resumePrompt').hidden = false;
        $('uploadBtn').disabled = true;
    }

    function hideResumePrompt() {
        $('resumePrompt').hidden = true;
    }

    function handleWorkerMessage(message) {
        if (message.type === 'progress') {
            updateProgress(message.status, message.activeNames);
        } else if (message.type === 'status') {
            setStatus($('uploadStatus'), message.message, message.kind || '');
        } else if (message.type === 'retry') {
            setStatus($('uploadStatus'), message.message, 'error');
        } else if (message.type === 'missing') {
            showResumePrompt(message);
            setStatus($('uploadStatus'),
                'The tab was restarted. Select the same files again to resume from the server.', 'error');
        } else if (message.type === 'sources_ok') {
            hideResumePrompt();
            if (activeJob) setStatus($('uploadStatus'), 'Uploading in the background. You can leave this page.', 'ok');
        } else if (message.type === 'finished') {
            finishJob(message.status);
        } else if (message.type === 'cancelled') {
            cancelComplete();
        } else if (message.type === 'expired') {
            sessionExpired();
        } else if (message.type === 'error') {
            setStatus($('uploadStatus'), 'Upload error: ' + message.message, 'error');
        }
    }

    function cleanupJobStorage(jobId) {
        if (!jobId) return Promise.resolve();
        return dbDeletePrefix(jobId + ':').catch(() => {});
    }

    async function finishJob(status, silentRestore) {
        const jobId = activeJob ? activeJob.id : (status && status.job_id);
        activeJob = null;
        if (worker) worker.postMessage({ type: 'stop' });
        await cleanupJobStorage(jobId);
        try {
            localStorage.removeItem(LS_JOB);
        } catch (_) {
            /* ignore */
        }

        hideProgress();
        hideResumePrompt();
        $('fileInput').value = '';
        $('folderInput').value = '';
        $('folderName').value = '';
        lastDetectedFolder = '';
        folderEdited = false;
        chosenFiles = [];
        selectionUpdate();

        const parts = [];
        if (status.uploaded && status.uploaded.length) {
            parts.push(`${status.uploaded.length} file(s) uploaded`);
        }
        if (status.skipped && status.skipped.length) {
            parts.push(`${status.skipped.length} skipped`);
        }
        if (status.errors && status.errors.length) {
            parts.push(`${status.errors.length} error(s): ` +
                status.errors.map(item => item.error).join('; '));
        }
        if (!parts.length) {
            parts.push(status.status === 'cancelled' ? 'Upload cancelled.' : 'Upload finished.');
        }

        if (!silentRestore || status.status === 'uploading') {
            setStatus($('uploadStatus'), parts.join(' · '),
                status.errors && status.errors.length ? 'error' : 'ok');
        }
        refreshHistory();
    }

    async function cancelComplete() {
        const jobId = activeJob ? activeJob.id : null;
        activeJob = null;
        hideProgress();
        hideResumePrompt();
        await cleanupJobStorage(jobId);
        try {
            localStorage.removeItem(LS_JOB);
        } catch (_) {
            /* ignore */
        }
        $('fileInput').value = '';
        $('folderInput').value = '';
        chosenFiles = [];
        selectionUpdate();
        $('uploadBtn').disabled = true;
        setStatus($('uploadStatus'), 'Upload cancelled.', 'error');
        refreshHistory();
    }

    async function cancelUpload() {
        if (!activeJob) return;
        const jobId = activeJob.id;
        if (worker) worker.postMessage({ type: 'stop' });
        setStatus($('uploadStatus'), 'Cancelling…');
        try {
            await api(jobUrl(FT_API.jobCancel, jobId), { method: 'POST' });
        } catch (_) {
            /* the job may already have finished */
        }
        await cancelComplete();
    }

    async function sessionExpired() {
        activeJob = null;
        if (worker) worker.postMessage({ type: 'stop' });
        try {
            localStorage.removeItem(LS_JOB);
        } catch (_) {
            /* ignore */
        }
        hideProgress();
        hideResumePrompt();
        setStatus($('uploadStatus'), 'Upload session expired on the server.', 'error');
    }

    function cacheSmallFiles(job) {
        chosenFiles.forEach((file, index) => {
            if (file.size > SOURCE_CACHE_LIMIT) return;
            dbPut(`${job.id}:${index}`, file).catch(() => {});
        });
    }

    async function startUpload() {
        if (!chosenFiles.length || activeJob) return;
        const parallel = Math.min(8, Math.max(1, Number($('parallel').value) || 3));
        $('uploadBtn').disabled = true;
        setStatus($('uploadStatus'), 'Starting upload…');

        const fromFolder = Boolean($('folderInput').files && $('folderInput').files.length);
        const folder = $('folderName').value.trim() || (fromFolder ? detectFolderName() : '');
        const files = chosenFiles.map(file => {
            let parts = String(file.webkitRelativePath || file.name)
                .replace(/\\/g, '/').split('/').filter(Boolean);
            if (folder && parts.length > 1 && parts[0].toLowerCase() === folder.toLowerCase()) {
                parts = parts.slice(1);
            }
            return {
                name: file.name,
                path: parts.join('/') || file.name,
                size: file.size,
            };
        });

        try {
            const start = await api(FT_API.uploadStart, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files: files, folder: folder, parallel: parallel }),
            });
            const job = {
                id: start.job_id,
                chunk_size: start.chunk_size,
                parallel: start.parallel || parallel,
                files: files,
            };
            activeJob = job;
            try {
                localStorage.setItem(LS_JOB, JSON.stringify(job));
            } catch (_) {
                /* resume info is best effort */
            }
            cacheSmallFiles(job);

            const backgroundWorker = ensureWorker();
            if (!backgroundWorker) {
                $('uploadBtn').disabled = !chosenFiles.length;
                return;
            }
            resetSpeed(0);
            showProgress();
            hideResumePrompt();
            setStatus($('uploadStatus'), 'Uploading in the background. You can leave this page.', 'ok');
            backgroundWorker.postMessage({
                type: 'start',
                job: job,
                files: chosenFiles.map((file, index) => ({ index: index, file: file })),
            });
        } catch (e) {
            setStatus($('uploadStatus'), 'Could not start upload: ' + e.message, 'error');
            $('uploadBtn').disabled = !chosenFiles.length;
        }
    }

    function needsSource(fileState) {
        return (fileState.status === 'pending' || fileState.status === 'uploading') &&
            Number(fileState.received) < Number(fileState.size);
    }

    async function restoreActiveJob() {
        const raw = localStorage.getItem('vm_ft_active_job');
        if (!raw) return;

        let job = null;
        try {
            job = JSON.parse(raw);
        } catch (_) {
            localStorage.removeItem(LS_JOB);
            return;
        }
        if (!job || !job.id || !job.chunk_size || !Array.isArray(job.files)) {
            localStorage.removeItem(LS_JOB);
            return;
        }

        try {
            const status = await api(jobUrl(FT_API.jobStatus, job.id));
            if (status.status !== 'uploading') {
                await finishJob(status, true);
                setStatus($('uploadStatus'),
                    status.status === 'cancelled' ? 'Upload was cancelled.'
                        : 'Upload finished while you were away.',
                    status.status === 'completed' ? 'ok' : '');
                return;
            }

            activeJob = job;
            resetSpeed(status.received_bytes);
            showProgress();
            updateProgress(status);
            setStatus($('uploadStatus'), 'Resuming upload in the background…');

            const sources = [];
            for (let i = 0; i < job.files.length; i++) {
                if (!status.files[i] || !needsSource(status.files[i])) continue;
                try {
                    const blob = await dbGet(`${job.id}:${i}`);
                    const file = namedBlob(blob, status.files[i]);
                    if (file) sources.push({ index: i, file: file });
                } catch (_) {
                    /* large files are not cached — the user can reselect them */
                }
            }

            const backgroundWorker = ensureWorker();
            if (!backgroundWorker) return;
            backgroundWorker.postMessage({
                type: 'start',
                job: job,
                initialState: status,
                files: sources,
            });
        } catch (e) {
            if (e.status === 404) {
                localStorage.removeItem(LS_JOB);
                setStatus($('uploadStatus'), 'Previous upload session is no longer available.', 'error');
            }
        }
    }

    function matchesFileMeta(file, meta) {
        if (file.name !== meta.name || file.size !== meta.size) return false;
        const relative = String(file.webkitRelativePath || file.name)
            .replace(/\\/g, '/').split('/').filter(Boolean);
        const parts = String(meta.path || meta.name)
            .replace(/\\/g, '/').split('/').filter(Boolean);
        if (parts.length <= 1) return true;
        if (relative.length < parts.length) return false;
        return parts.every((part, i) =>
            relative[relative.length - parts.length + i].toLowerCase() === part.toLowerCase());
    }

    function resumeWithSelectedFiles() {
        if (!activeJob || !worker) return;
        const selected = [...$('resumeInput').files];
        const used = new Set();
        const sources = [];
        activeJob.files.forEach((meta, index) => {
            const match = selected.find(file => !used.has(file) && matchesFileMeta(file, meta));
            if (match) {
                used.add(match);
                sources.push({ index: index, file: match });
            }
        });
        $('resumeInput').value = '';
        if (!sources.length) {
            setStatus($('uploadStatus'), 'None of the selected files matched this upload.', 'error');
            return;
        }
        setStatus($('uploadStatus'), `Attached ${sources.length} file(s), resuming from the server.`);
        worker.postMessage({ type: 'sources', files: sources });
    }

    /* --- History --- */

    async function refreshHistory() {
        const button = $('refreshBtn');
        button.disabled = true;
        $('historyStatus').textContent = 'Loading…';
        try {
            const items = await api(`${FT_API.history}?nocache=${Date.now()}`);
            const list = $('historyBody');
            list.replaceChildren();

            if (!items.length) {
                const empty = document.createElement('div');
                empty.className = 'ft-empty';
                empty.textContent = 'No files yet. Send something — it will appear here.';
                list.append(empty);
            } else {
                items.forEach(item => {
                    const row = document.createElement('div');
                    row.className = 'ft-history-item';

                    const badge = document.createElement('div');
                    badge.className = 'ft-file-badge';
                    badge.textContent = '▤';

                    const meta = document.createElement('div');
                    meta.className = 'ft-file-meta';
                    const name = document.createElement('div');
                    name.className = 'ft-file-name';
                    name.textContent = item.name;
                    const path = document.createElement('div');
                    path.className = 'ft-file-path';
                    path.textContent = item.path;
                    meta.append(name, path);

                    const size = document.createElement('div');
                    size.className = 'ft-file-size';
                    size.textContent = fmtBytes(item.size);

                    row.append(badge, meta, size);
                    list.append(row);
                });
            }
            $('historyStatus').textContent = `${items.length} file(s) · showing up to 100`;
        } catch (e) {
            $('historyStatus').textContent = 'Could not load history: ' + e.message;
            $('historyBody').replaceChildren();
        } finally {
            button.disabled = false;
        }
    }

    $('saveConfig').addEventListener('click', saveConfig);
    $('refreshBtn').addEventListener('click', refreshHistory);
    $('uploadBtn').addEventListener('click', startUpload);
    $('cancelBtn').addEventListener('click', cancelUpload);
    $('clearBtn').addEventListener('click', clearSelection);
    $('fileInput').addEventListener('change', selectionUpdate);
    $('folderInput').addEventListener('change', () => {
        folderEdited = false;
        selectionUpdate();
    });
    $('folderName').addEventListener('input', () => {
        folderEdited = true;
        selectionUpdate();
    });
    $('resumeBtn').addEventListener('click', () => $('resumeInput').click());
    $('resumeInput').addEventListener('change', resumeWithSelectedFiles);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && activeJob && worker) {
            worker.postMessage({ type: 'sync' });
        }
    });
    window.addEventListener('pageshow', () => {
        if (activeJob && worker) worker.postMessage({ type: 'sync' });
    });

    loadConfig();
    refreshHistory();
    restoreActiveJob();
})();
