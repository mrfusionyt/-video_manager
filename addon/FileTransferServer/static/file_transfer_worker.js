/* File Transfer upload workers.
 *
 * The page owns the UI; this worker owns the network loop. It keeps several
 * chunk requests in flight and survives main-thread throttling when a phone
 * puts the tab in the background.
 */
'use strict';

let FT_API = {};
let timings = false;
let run = null;
let tokenSeq = 0;
let pingTimer = null;
let lastProgressPost = 0;
let lastPostedStatus = '';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function post(type, payload) {
    self.postMessage(Object.assign({ type: type }, payload || {}));
}

function jobUrl(template, jobId) {
    return String(template || '').replace('__job__', encodeURIComponent(jobId));
}

function chunkCount(size, chunkSize) {
    return Math.ceil(Math.max(0, Number(size) || 0) / chunkSize);
}

function clampParallel(value) {
    const number = Math.round(Number(value) || 3);
    return Math.max(1, Math.min(8, number));
}

async function api(url, options) {
    const response = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
    let data = {};
    try {
        data = await response.json();
    } catch (_) {
        /* empty or non-JSON response */
    }
    if (!response.ok) {
        const error = new Error(data.error || data.detail || `${response.status} ${response.statusText}`);
        error.status = response.status;
        error.data = data;
        throw error;
    }
    return data;
}

async function sendChunk(jobId, fileIndex, chunkIndex, blob, signal) {
    const started = performance.now();
    let response;
    try {
        response = await fetch(jobUrl(FT_API.jobChunk, jobId), {
            method: 'POST',
            headers: {
                'X-File-Index': String(fileIndex),
                'X-Chunk-Index': String(chunkIndex),
            },
            body: blob,
            cache: 'no-store',
            signal: signal,
        });
    } catch (e) {
        e.aborted = Boolean(signal && signal.aborted);
        throw e;
    }
    const networkMs = performance.now() - started;
    let data = {};
    try {
        data = await response.json();
    } catch (_) {
        /* ignore */
    }
    if (timings) {
        console.log(`[FT worker] chunk ${fileIndex}:${chunkIndex} network=${Math.round(networkMs)}ms`);
    }
    if (!response.ok) {
        const error = new Error(data.error || `${response.status} ${response.statusText}`);
        error.status = response.status;
        throw error;
    }
    return data;
}

function applyChunkResult(state, fileState, result, sentBytes) {
    const received = Number(result.received);
    const chunks = Number(result.chunks_received);
    fileState.received = Number.isFinite(received) ? received : fileState.received + sentBytes;
    fileState.chunks_received = Number.isFinite(chunks) ? chunks : fileState.chunks_received + 1;
    if (Number.isFinite(Number(result.next_chunk))) fileState.next_chunk = Number(result.next_chunk);
    if (result.file_status) fileState.status = result.file_status;
    if (result.status) state.status = result.status;

    // Responses can arrive out of order. The server counter is authoritative
    // but never move the UI backwards with an older response.
    const total = Number(result.received_bytes);
    state.received_bytes = Number.isFinite(total)
        ? Math.max(Number(state.received_bytes) || 0, total)
        : (Number(state.received_bytes) || 0) + sentBytes;
    if (Number.isFinite(Number(result.percent))) {
        state.percent = Math.max(Number(state.percent) || 0, Number(result.percent));
    }
}

function isUploadable(fileState) {
    return fileState &&
        (fileState.status === 'pending' || fileState.status === 'uploading') &&
        Number(fileState.received) < Number(fileState.size);
}

function activeNames(current) {
    return [...current.active]
        .sort((a, b) => a - b)
        .map(index => current.state.files[index] && current.state.files[index].name)
        .filter(Boolean);
}

function reportProgress(current, force) {
    const now = performance.now();
    if (!force && current.state.status === lastPostedStatus && now - lastProgressPost < 120) return;
    lastProgressPost = now;
    lastPostedStatus = current.state.status;
    post('progress', {
        status: current.state,
        activeNames: activeNames(current),
    });
}

function reportMissing(current) {
    const indexes = [...current.missing].sort((a, b) => a - b);
    const signature = indexes.join(',');
    if (signature === current.missingSignature) return;
    current.missingSignature = signature;
    post('missing', {
        indexes: indexes,
        names: indexes.map(index => current.state.files[index] && current.state.files[index].name).filter(Boolean),
    });
}

function reconcile(current, status) {
    current.state = status;
    const chunkSize = Number(status.chunk_size) || current.chunkSize;
    current.chunkSize = chunkSize;

    status.files.forEach((fileState, index) => {
        const serverNext = Number(fileState.next_chunk === undefined
            ? fileState.chunks_received
            : fileState.next_chunk) || 0;
        let localNext = current.nextChunk[index] || 0;

        if (serverNext > localNext) {
            localNext = serverNext;
        } else {
            // A chunk failed or the tab was frozen: put the gap back into the
            // retry queue. Chunks already in flight are skipped to avoid
            // sending the same bytes twice from this worker.
            for (let i = serverNext; i < localNext; i++) {
                if (!current.inFlight.has(`${index}:${i}`)) current.retry[index].add(i);
            }
        }
        current.nextChunk[index] = localNext;

        if (!isUploadable(fileState)) {
            current.retry[index].clear();
            current.missing.delete(index);
        }
        for (const retryIndex of [...current.retry[index]]) {
            if (retryIndex < serverNext) current.retry[index].delete(retryIndex);
        }
    });
}

function takeTask(current) {
    for (let index = 0; index < current.retry.length; index++) {
        const queued = current.retry[index];
        const chunkIndex = queued.values().next().value;
        if (chunkIndex === undefined) continue;
        queued.delete(chunkIndex);
        if (!current.inFlight.has(`${index}:${chunkIndex}`)) {
            return { index: index, chunk: chunkIndex };
        }
    }

    for (let index = 0; index < current.state.files.length; index++) {
        const fileState = current.state.files[index];
        if (!isUploadable(fileState)) continue;
        const total = chunkCount(fileState.size, current.chunkSize);
        while (current.nextChunk[index] < total &&
               current.inFlight.has(`${index}:${current.nextChunk[index]}`)) {
            current.nextChunk[index]++;
        }
        if (current.nextChunk[index] >= total) continue;
        return { index: index, chunk: current.nextChunk[index]++ };
    }
    return null;
}

async function syncStatus(current) {
    if (!run || run !== current) return;
    if (current.syncPromise) return current.syncPromise;
    current.syncPromise = (async () => {
        const status = await api(jobUrl(FT_API.jobStatus, current.job.id));
        if (!run || run !== current) return;
        reconcile(current, status);
        reportProgress(current, true);
        if (status.status !== 'uploading') {
            post('finished', { status: status });
            stopRun();
        }
    })().catch(async e => {
        if (e.status === 404) {
            post('expired', {});
            stopRun();
        }
    }).finally(() => {
        current.syncPromise = null;
    });
    return current.syncPromise;
}

function stopRun() {
    if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
    }
    if (run) {
        run.token++;
        run.abort.abort();
        run = null;
    }
}

async function workerLoop(current, workerId) {
    const token = current.token;
    while (run === current && token === current.token && !current.abort.signal.aborted) {
        const task = takeTask(current);
        if (!task) {
            await delay(120);
            continue;
        }

        const key = `${task.index}:${task.chunk}`;
        const fileState = current.state.files[task.index];
        current.inFlight.add(key);
        current.active.add(task.index);

        const source = current.sources.get(task.index);
        const from = task.chunk * current.chunkSize;
        const to = Math.min(from + current.chunkSize, Number(fileState.size) || 0);
        if (!source || source.name !== fileState.name || source.size !== fileState.size || from >= to) {
            current.inFlight.delete(key);
            current.active.delete(task.index);
            current.retry[task.index].add(task.chunk);
            current.missing.add(task.index);
            reportMissing(current);
            await delay(180);
            continue;
        }

        try {
            const result = await sendChunk(
                current.job.id, task.index, task.chunk,
                source.slice(from, to), current.abort.signal,
            );
            applyChunkResult(current.state, fileState, result, to - from);
            if (Number(result.next_chunk) > current.nextChunk[task.index]) {
                current.nextChunk[task.index] = Number(result.next_chunk);
            }
            const hadMissing = current.missing.size > 0;
            if (current.missing.delete(task.index)) reportMissing(current);
            if (hadMissing && current.missing.size === 0) post('sources_ok', {});
            reportProgress(current);
            if (current.state.status !== 'uploading') {
                await syncStatus(current);
                return;
            }
        } catch (e) {
            if (e.aborted || run !== current) return;
            if (e.status === 404) {
                post('expired', {});
                stopRun();
                return;
            }
            if (e.status === 409) await syncStatus(current);
            current.retry[task.index].add(task.chunk);
            post('retry', { message: `Retrying ${fileState.name}: ${e.message}` });
            await delay(800);
        } finally {
            current.inFlight.delete(key);
            current.active.delete(task.index);
            if (run === current) reportProgress(current);
        }
    }
}

async function startRun(message) {
    stopRun();
    const job = message.job || {};
    let status = message.initialState || null;
    if (!status) {
        try {
            status = await api(jobUrl(FT_API.jobStatus, job.id));
        } catch (e) {
            if (e.status === 404) {
                post('expired', {});
            } else {
                post('error', { message: e.message });
            }
            return;
        }
    }
    if (status.status !== 'uploading') {
        post('finished', { status: status });
        return;
    }

    const current = {
        token: ++tokenSeq,
        job: job,
        state: status,
        chunkSize: Number(status.chunk_size) || job.chunk_size || 8 * 1024 * 1024,
        sources: new Map(),
        nextChunk: [],
        retry: [],
        inFlight: new Set(),
        active: new Set(),
        missing: new Set(),
        missingSignature: null,
        abort: new AbortController(),
        syncPromise: null,
    };
    (message.files || []).forEach(item => {
        if (item && Number.isInteger(Number(item.index)) && item.file) {
            current.sources.set(Number(item.index), item.file);
        }
    });
    status.files.forEach((fileState, index) => {
        current.nextChunk[index] = Number(fileState.next_chunk === undefined
            ? fileState.chunks_received
            : fileState.next_chunk) || 0;
        current.retry[index] = new Set();
    });
    reconcile(current, status);
    run = current;

    pingTimer = setInterval(async () => {
        if (run !== current || current.state.status !== 'uploading') return;
        try {
            await api(jobUrl(FT_API.jobPing, job.id), { method: 'POST' });
        } catch (_) {
            /* a missed ping must never cancel the transfer */
        }
    }, 20000);

    reportProgress(current, true);
    reportMissing(current);
    const parallel = clampParallel(job.parallel || status.parallel || 3);
    for (let i = 0; i < parallel; i++) {
        workerLoop(current, i).catch(e => post('error', { message: e.message }));
    }
}

function addSources(message) {
    if (!run) return;
    (message.files || []).forEach(item => {
        if (!item || !item.file) return;
        const index = Number(item.index);
        const fileState = run.state.files[index];
        if (fileState && item.file.name === fileState.name && item.file.size === fileState.size) {
            run.sources.set(index, item.file);
            run.missing.delete(index);
        }
    });
    reportMissing(run);
    if (run.missing.size === 0) post('sources_ok', {});
}

async function cancelRun() {
    if (!run) return;
    const current = run;
    stopRun();
    try {
        await api(jobUrl(FT_API.jobCancel, current.job.id), { method: 'POST' });
    } catch (_) {
        /* the job may already be gone */
    }
    post('cancelled', {});
}

self.onmessage = async event => {
    const message = event.data || {};
    try {
        if (message.type === 'config') {
            FT_API = message.api || {};
            timings = Boolean(message.timings);
        } else if (message.type === 'start') {
            await startRun(message);
        } else if (message.type === 'sources') {
            addSources(message);
        } else if (message.type === 'sync') {
            if (run) await syncStatus(run);
        } else if (message.type === 'cancel') {
            await cancelRun();
        } else if (message.type === 'stop') {
            stopRun();
        }
    } catch (e) {
        post('error', { message: e.message || String(e) });
    }
};
