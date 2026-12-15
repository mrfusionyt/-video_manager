/* ============================================================
   watch.js — JS страницы /watch/<id>
   ============================================================ */
(function () {
    'use strict';

    var CFG = window.WATCH_CONFIG || {};
    var FEED_IDS = CFG.feedIds || [];
    var CURRENT_PROFILE = CFG.currentProfile || 'female';
    var ALL_CATEGORIES = CFG.allCategories || [];

    var FEED_SORT = CFG.sort || 'date';
    var FEED_SEARCH = CFG.search || '';
    var FEED_FOLDER = CFG.folder || '';
    var FEED_CATEGORIES = CFG.selectedCategories || [];

    var currentVideoId = CFG.videoId;
    var currentFeedIndex = CFG.feedIndex || 0;
    var currentRating = CFG.initialRating || 0;
    var videoCategoryIds = CFG.videoCategoryIds || [];

    var ICONS = CFG.icons || {};
    var ICON_PLAY     = ICONS.play;
    var ICON_PAUSE    = ICONS.pause;
    var ICON_UNMUTE   = ICONS.unmute;
    var ICON_MUTE     = ICONS.mute;
    var ICON_LOOP_OFF = ICONS.loopOff;
    var ICON_LOOP_ON  = ICONS.loopOn;
    var ICON_PIC      = ICONS.pic;
    var ICON_PENCIL   = ICONS.pencil;
    var ICON_BIN      = ICONS.bin;
    var ICON_PLN      = ICONS.pln;
    var ICON_PLD      = ICONS.pld;

    var MOBILE_MQ = window.matchMedia('(max-width: 768px), (max-height: 500px)');
    var IS_MOBILE = MOBILE_MQ.matches;
    MOBILE_MQ.addEventListener('change', function (e) { IS_MOBILE = e.matches; });

    var HAS_HOVER = window.matchMedia('(hover: hover)').matches;

    var isNavigating = false;
    var isPlaying = true;
    var loopActive = false;
    var controlsTimeout = null;
    var isFullscreen = false;
    var isPlaylistSheetOpen = false;
    var isCategorySheetOpen = false;
    var isRatingPanelOpen = false;

    var video = null;

    var PLAYER_PREFS_KEY = 'vm_player_prefs_v1';
    var suppressVolumechangeFor = null;
    var suppressVolumechangeTimer = null;

    var playerState = (function () {
        var state = { volume: 1.0, muted: false, rate: 1.0, loop: false };
        try {
            var raw = localStorage.getItem(PLAYER_PREFS_KEY);
            if (raw) {
                var saved = JSON.parse(raw);
                if (saved && typeof saved === 'object') {
                    if (typeof saved.volume === 'number' && isFinite(saved.volume)) {
                        state.volume = Math.min(1, Math.max(0, saved.volume));
                    }
                    if (typeof saved.muted === 'boolean') state.muted = saved.muted;
                    if (typeof saved.rate === 'number' && isFinite(saved.rate) && saved.rate > 0) {
                        state.rate = saved.rate;
                    }
                    if (typeof saved.loop === 'boolean') state.loop = saved.loop;
                }
            }
        } catch (e) {}
        return state;
    })();

    function persistPlayerState() {
        try {
            localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify({
                volume: playerState.volume,
                muted: playerState.muted,
                rate: playerState.rate,
                loop: playerState.loop
            }));
        } catch (e) {}
    }

    function suppressNextVolumechange(el) {
        suppressVolumechangeFor = el;
        if (suppressVolumechangeTimer) clearTimeout(suppressVolumechangeTimer);
        suppressVolumechangeTimer = setTimeout(function () {
            suppressVolumechangeFor = null;
            suppressVolumechangeTimer = null;
        }, 1000);
    }

    function buildWatchQuery() {
        var parts = ['profile=' + encodeURIComponent(CURRENT_PROFILE)];
        if (FEED_SORT && FEED_SORT !== 'date') parts.push('sort=' + encodeURIComponent(FEED_SORT));
        if (FEED_SEARCH) parts.push('search=' + encodeURIComponent(FEED_SEARCH));
        if (FEED_FOLDER) parts.push('folder=' + encodeURIComponent(FEED_FOLDER));
        for (var i = 0; i < FEED_CATEGORIES.length; i++) {
            parts.push('category=' + encodeURIComponent(FEED_CATEGORIES[i]));
        }
        return parts.join('&');
    }

    var wrapper = document.getElementById('videoWrapper');
    var vpStrip = document.getElementById('vpStrip');

    var playBtn = document.getElementById('playBtn');
    var playIcon = document.getElementById('playIcon');
    var progressFill = document.getElementById('progressFill');
    var progressTrack = document.getElementById('progressTrack');
    var muteBtn = document.getElementById('muteBtn');
    var muteIcon = document.getElementById('muteIcon');
    var fullscreenBtn = document.getElementById('fullscreenBtn');
    var loopBtn = document.getElementById('loopBtn');
    var loopIcon = document.getElementById('loopIcon');
    var nextBtn = document.getElementById('nextBtn');

    var scrubTooltip = document.getElementById('scrubTooltip');
    var scrubVideo = document.getElementById('scrubVideo');
    var scrubTime = document.getElementById('scrubTime');

    var tapPlayIndicator = document.getElementById('tapPlayIndicator');
    var tapPlayIcon = document.getElementById('tapPlayIcon');
    var tapSeekBack = document.getElementById('tapSeekBack');
    var tapSeekForward = document.getElementById('tapSeekForward');
    var mobileScrubTooltip = document.getElementById('mobileScrubTooltip');
    var mobileScrubVideo = document.getElementById('mobileScrubVideo');
    var mobileScrubTime = document.getElementById('mobileScrubTime');

    var starBtn = document.getElementById('starBtn');
    var starIcon = document.getElementById('starIcon');
    var ratingPanel = document.getElementById('ratingPanel');
    var starsMini = ratingPanel ? ratingPanel.querySelectorAll('.star-mini') : [];

    var mobilePlaylistBtn = document.getElementById('mobilePlaylistBtn');
    var mobilePlaylistIcon = document.getElementById('mobilePlaylistIcon');
    var mobileCategoryBtn = document.getElementById('mobileCategoryBtn');

    var playlistSheet = document.getElementById('playlistSheet');
    var playlistSheetOverlay = document.getElementById('playlistSheetOverlay');
    var playlistSheetClose = document.getElementById('playlistSheetClose');

    var categorySheet = document.getElementById('categorySheet');
    var categorySheetOverlay = document.getElementById('categorySheetOverlay');
    var categorySheetClose = document.getElementById('categorySheetClose');
    var categorySaveBtn = document.getElementById('categorySaveBtn');

    /* =========================================================
       ПЛЕЙЛИСТЫ: бегущая строка
       ========================================================= */
    function setupPlaylistNameMarquee(nameSpan) {
        if (!nameSpan) return;
        var text = (nameSpan.dataset.pnText || nameSpan.textContent || '').trim();
        if (!text) return;
        nameSpan.dataset.pnText = text;
        nameSpan.classList.remove('marquee');
        nameSpan.style.removeProperty('--pn-duration');
        nameSpan.style.removeProperty('--pn-distance');
        nameSpan.textContent = text;

        requestAnimationFrame(function () {
            var containerW = nameSpan.clientWidth;
            var textW = nameSpan.scrollWidth;
            if (!containerW) return;
            if (textW <= containerW + 1) return;

            var gap = 40;
            var t1 = document.createElement('span');
            t1.className = 'pn-text'; t1.textContent = text;
            var t2 = document.createElement('span');
            t2.className = 'pn-text pn-dup';
            t2.setAttribute('aria-hidden', 'true');
            t2.textContent = text;
            var track = document.createElement('span');
            track.className = 'pn-track';
            track.appendChild(t1); track.appendChild(t2);

            nameSpan.textContent = '';
            nameSpan.appendChild(track);
            nameSpan.classList.add('marquee');

            var distance = textW + gap;
            var duration = Math.max(8, distance / 30);
            nameSpan.style.setProperty('--pn-distance', distance + 'px');
            nameSpan.style.setProperty('--pn-duration', duration.toFixed(2) + 's');
        });
    }

    /* =========================================================
       PERSISTENCE
       ========================================================= */
    var POS_KEY = 'vp_pos_';
    var MIN_SAVE_SECONDS = 3;
    var END_THRESHOLD = 5;

    function saveVideoPosition(id, time) {
        if (!id) return;
        var t = parseFloat(time);
        if (!isFinite(t) || t < MIN_SAVE_SECONDS) return;
        try { localStorage.setItem(POS_KEY + id, String(Math.floor(t))); } catch (e) {}
    }
    function loadVideoPosition(id) {
        if (!id) return 0;
        try {
            var v = localStorage.getItem(POS_KEY + id);
            var n = v ? parseFloat(v) : 0;
            return isFinite(n) && n > 0 ? n : 0;
        } catch (e) { return 0; }
    }
    function clearVideoPosition(id) {
        if (!id) return;
        try { localStorage.removeItem(POS_KEY + id); } catch (e) {}
    }
    function attachPersistence(videoEl, videoId) {
        if (!videoEl || !videoId) return;
        videoEl.addEventListener('loadedmetadata', function onMeta() {
            videoEl.removeEventListener('loadedmetadata', onMeta);
            var saved = loadVideoPosition(videoId);
            if (!saved) return;
            var dur = videoEl.duration;
            if (!dur || !isFinite(dur)) return;
            if (saved >= dur - END_THRESHOLD) return;
            try { videoEl.currentTime = saved; } catch (e) {}
        });
        var lastSaved = -1;
        videoEl.addEventListener('timeupdate', function () {
            if (videoEl.seeking) return;
            var t = videoEl.currentTime;
            if (Math.abs(t - lastSaved) >= 1) {
                lastSaved = t;
                saveVideoPosition(videoId, t);
            }
        });
        videoEl.addEventListener('pause', function () {
            if (videoEl.seeking) return;
            saveVideoPosition(videoId, videoEl.currentTime);
        });
        videoEl.addEventListener('ended', function () {
            clearVideoPosition(videoId);
        });
    }

    /* =========================================================
       КАРУСЕЛЬ
       ========================================================= */
    var slideMap = new Map();
    var FEED_DURATION = 300;
    var FEED_EASING = 'cubic-bezier(0.22, 0.61, 0.36, 1)';

    function createSlide(feedIndex) {
        var videoId = FEED_IDS[feedIndex];
        var slideEl = document.createElement('div');
        slideEl.className = 'vp-slide';
        slideEl.dataset.feedIndex = String(feedIndex);

        var videoEl = document.createElement('video');
        videoEl.className = 'vp-video';
        var isCurrent = feedIndex === currentFeedIndex;
        // Do not preload previous slide at all; preload next metadata lightly.
        if (isCurrent) videoEl.preload = 'auto';
        else if (feedIndex === currentFeedIndex + 1) videoEl.preload = 'metadata';
        else videoEl.preload = 'none';
        videoEl.setAttribute('playsinline', '');
        videoEl.setAttribute('webkit-playsinline', '');
        videoEl.playsInline = true;
        // Default muted for safety; actual state is applied by applyPlayerStateToVideo().
        videoEl.muted = true;
        videoEl.loop = false;
        // Keep the player surface black (no play-circle/poster stub) until a real frame is ready.
        videoEl.poster = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3Crect width='100%25' height='100%25' fill='%23000'/%3E%3C/svg%3E";
        videoEl.src = '/video/' + videoId;

        slideEl.appendChild(videoEl);

        var loading = document.createElement('div');
        loading.className = 'vp-loading';
        loading.setAttribute('aria-hidden', 'true');
        loading.innerHTML = ''
            + '<div class="vp-loading-card">'
            + '<div class="vp-loading-mark">!</div>'
            + '<div class="vp-loading-title">Video unavailable</div>'
            + '<div class="vp-loading-sub">Check the connection to your PC</div>'
            + '</div>';
        slideEl.appendChild(loading);

        var loadingTitle = loading.querySelector('.vp-loading-title');
        var loadingSub = loading.querySelector('.vp-loading-sub');
        var loadingMark = loading.querySelector('.vp-loading-mark');
        var setLoading = function (visible, failed) {
            // No buffering overlay: keep last frame visible while loading/seeking.
            // Only show overlay for actual load errors.
            var showError = Boolean(visible && failed);
            loading.classList.toggle('is-visible', showError);
            loading.classList.toggle('is-error', showError);
            if (showError) {
                if (loadingMark) loadingMark.textContent = '!';
                if (loadingTitle) loadingTitle.textContent = 'Video unavailable';
                if (loadingSub) loadingSub.textContent = 'Check the connection to your PC';
            }
        };
        var syncLoading = function (failed) {
            setLoading(Boolean(failed), Boolean(failed));
        };
        var failLoading = function () { syncLoading(true); };

        videoEl.addEventListener('error', failLoading);
        videoEl.addEventListener('loadeddata', function () { syncLoading(false); });
        videoEl.addEventListener('canplay', function () { syncLoading(false); });
        videoEl.addEventListener('playing', function () { syncLoading(false); });

        attachPersistence(videoEl, videoId);

        var entry = {
            slide: slideEl,
            video: videoEl,
            loading: loading,
            setLoading: setLoading,
            feedIndex: feedIndex,
            videoId: videoId
        };
        slideMap.set(feedIndex, entry);
        return entry;
    }

    function destroySlide(feedIndex) {
        var entry = slideMap.get(feedIndex);
        if (!entry) return;
        try {
            if (!entry.video.paused && !entry.video.seeking) {
                saveVideoPosition(entry.videoId, entry.video.currentTime);
            }
        } catch (e) {}
        try { entry.video.pause(); } catch (e) {}
        try { entry.video.removeAttribute('src'); entry.video.load(); } catch (e) {}
        if (entry.slide.parentNode) entry.slide.parentNode.removeChild(entry.slide);
        slideMap.delete(feedIndex);
    }

    function windowIndices() {
        var want = [];
        for (var d = -1; d <= 1; d++) {
            var i = currentFeedIndex + d;
            if (i >= 0 && i < FEED_IDS.length) want.push(i);
        }
        return want;
    }

    function rebuildWindow(resetPosition) {
        var want = windowIndices();
        var wantSet = new Set(want);

        var existingKeys = Array.from(slideMap.keys());
        for (var k = 0; k < existingKeys.length; k++) {
            if (!wantSet.has(existingKeys[k])) destroySlide(existingKeys[k]);
        }
        for (var j = 0; j < want.length; j++) {
            if (!slideMap.has(want[j])) createSlide(want[j]);
        }

        vpStrip.innerHTML = '';
        for (var m = 0; m < want.length; m++) {
            var entry = slideMap.get(want[m]);
            // Active slide gets full preload. Only the next slide gets light
            // metadata preload; previous is not preloaded to avoid 3-way
            // bandwidth contention on slower LAN/Wi-Fi.
            var isCurrent = entry.feedIndex === currentFeedIndex;
            var isNext = entry.feedIndex === currentFeedIndex + 1;
            entry.video.preload = isCurrent ? 'auto' : (isNext ? 'metadata' : 'none');
            vpStrip.appendChild(entry.slide);
        }

        if (resetPosition) {
            var currentPos = want.indexOf(currentFeedIndex);
            vpStrip.style.transition = 'none';
            vpStrip.style.transform = 'translate3d(0, ' + (-currentPos * 100) + '%, 0)';
            void vpStrip.offsetHeight;
        }
    }

    function warmNextSlide() {
        var next = slideMap.get(currentFeedIndex + 1);
        if (!next || !next.video) return;
        // Start buffering next only after current is comfortably playing.
        if (next.video.preload !== 'auto') next.video.preload = 'auto';
        try {
            // Nudge browser to actually fetch when preload was upgraded.
            if (next.video.networkState === HTMLMediaElement.NETWORK_IDLE && next.video.readyState < 2) {
                next.video.load();
            }
        } catch (e) {}
    }

    function applyPlayerStateToVideo(el) {
        if (!el) return;
        el.volume = playerState.volume;
        el.muted = playerState.muted;
        el.playbackRate = playerState.rate;
        el.loop = playerState.loop;
        if (isMirrored) el.style.transform = 'scaleX(-1)';
        else el.style.transform = '';
    }

    // When a video has no saved position (fresh open), force-decode the first frame
    // so the user sees actual video content instead of a black/stub frame on play.
    function primeInitialPreview(entry) {
        if (!entry || !entry.video) return Promise.resolve();
        var v = entry.video;
        var saved = loadVideoPosition(entry.videoId);
        if (saved && saved >= MIN_SAVE_SECONDS) return Promise.resolve();
        try {
            if (v.readyState >= 2 && v.currentTime > 0.01) return Promise.resolve();
        } catch (e) {}

        return new Promise(function (resolve) {
            var done = function () {
                v.removeEventListener('loadeddata', onReady);
                v.removeEventListener('error', onReady);
                resolve();
            };
            var onReady = function () {
                // Nudge decoder to produce a displayable frame at start.
                try {
                    if (Math.abs(v.currentTime) < 0.01) v.currentTime = 0.001;
                } catch (e) {}
                // Give the browser a tick to paint the frame.
                setTimeout(done, 60);
            };

            if (v.readyState >= 2) { onReady(); return; }
            v.addEventListener('loadeddata', onReady, { once: true });
            v.addEventListener('error', done, { once: true });
            // Safety timeout so we never block startup forever on a slow/broken source.
            setTimeout(done, 1500);
        });
    }

    function syncMuteUi(muted) {
        var isMuted = (typeof muted === 'boolean') ? muted : !!playerState.muted;
        if (muteIcon) {
            muteIcon.src = isMuted ? ICON_MUTE : ICON_UNMUTE;
            muteIcon.alt = isMuted ? 'Mute' : 'Unmute';
        }
    }

    function playWithAudioFallback(el) {
        if (!el) return Promise.resolve();
        applyPlayerStateToVideo(el);
        var p;
        try { p = el.play(); } catch (e) { p = null; }
        if (p && typeof p.then === 'function') {
            return p.catch(function () {
                // Autoplay with sound can be blocked by browser policy.
                // Mute only this playback attempt, keep user's preference.
                if (!el.muted && playerState.muted === false) {
                    el._vmMuteFallback = true;
                    el.muted = true;
                    syncMuteUi(true);
                    try {
                        var p2 = el.play();
                        if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
                        return p2;
                    } catch (e2) {}
                }
            });
        }
        return Promise.resolve();
    }

    function navigateToVideo(direction) {
        if (!IS_MOBILE) return;
        if (isNavigating) return;
        if (isPlaylistSheetOpen) closePlaylistSheet();
        if (isCategorySheetOpen) closeCategorySheet();
        closeRatingPanel();

        var nextIdx = currentFeedIndex + direction;
        if (nextIdx < 0) { showFeedToast('This is the first video'); return; }
        if (nextIdx >= FEED_IDS.length) { showFeedToast('This is the last video'); return; }
        if (!slideMap.has(nextIdx)) {
            rebuildWindow(true);
            if (!slideMap.has(nextIdx)) return;
        }

        isNavigating = true;
        var want = windowIndices();
        var targetPos = want.indexOf(nextIdx);
        var currentEntry = slideMap.get(currentFeedIndex);
        var targetEntry = slideMap.get(nextIdx);

        try {
            if (currentEntry && !currentEntry.video.paused && !currentEntry.video.seeking) {
                saveVideoPosition(currentEntry.videoId, currentEntry.video.currentTime);
            }
        } catch (e) {}

        // Persist the user's chosen audio/settings state before switching.
        // Source of truth is playerState (updated by user actions / volumechange).
        // Do not read muted from the outgoing element: it may be temporarily muted
        // by an autoplay-policy fallback and would wipe the user's "sound on" choice.
        if (currentEntry && currentEntry.video) {
            if (typeof currentEntry.video.volume === 'number') playerState.volume = currentEntry.video.volume;
            if (typeof currentEntry.video.playbackRate === 'number') playerState.rate = currentEntry.video.playbackRate;
            if (typeof currentEntry.video.loop === 'boolean') playerState.loop = currentEntry.video.loop;
        }
        persistPlayerState();

        // Apply saved state to the next slide, but don't block swipe on buffering.
        // Keep the last frame visible until the new video can render.
        applyPlayerStateToVideo(targetEntry.video);
        var hasFrame = false;
        try { hasFrame = targetEntry.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA; } catch (e) { hasFrame = false; }
        if (!hasFrame) {
            // Only reset position when there is no frame yet; if a frame exists,
            // keeping currentTime avoids a visible jump to black/0.
            try { if (targetEntry.video.currentTime > 0.05) targetEntry.video.currentTime = 0; } catch (e) {}
        }

        // Mute the outgoing slide to avoid double-audio during the transition.
        // Ignore this programmatic mute so it doesn't wipe the user's saved choice.
        try {
            if (!currentEntry.video.muted) suppressNextVolumechange(currentEntry.video);
            currentEntry.video.muted = true;
        } catch (e) {}

        // Start playback immediately (no ready-gate). Playback/buffering can continue
        // during/after the slide animation, while the last frame remains visible.
        playWithAudioFallback(targetEntry.video);

        requestAnimationFrame(function () {
            vpStrip.style.transition = 'transform ' + FEED_DURATION + 'ms ' + FEED_EASING;
            vpStrip.style.transform = 'translate3d(0, ' + (-targetPos * 100) + '%, 0)';

            var finalized = false;
            var finalize = function () {
                if (finalized) return;
                finalized = true;
                vpStrip.removeEventListener('transitionend', onEnd);
                finalizeNavigation(nextIdx);
            };
            var onEnd = function (e) {
                if (e.target !== vpStrip || e.propertyName !== 'transform') return;
                finalize();
            };
            vpStrip.addEventListener('transitionend', onEnd);
            setTimeout(finalize, FEED_DURATION + 80);
        });
    }

    function finalizeNavigation(nextIdx) {
        var oldEntry = slideMap.get(currentFeedIndex);
        if (oldEntry) {
            try { oldEntry.video.pause(); } catch (e) {}
            try { oldEntry.video.currentTime = 0; } catch (e) {}
        }
        currentFeedIndex = nextIdx;
        currentVideoId = FEED_IDS[nextIdx];
        rebuildWindow(true);

        var newEntry = slideMap.get(currentFeedIndex);
        if (newEntry) {
            video = newEntry.video;
            applyPlayerStateToVideo(video);
            // Playback was already started in navigateToVideo() (user gesture).
            // Avoid re-triggering play() outside the gesture, which can cause
            // autoplay-policy mute fallback and make sound "randomly" turn off.
            if (video.paused) {
                try {
                    var p = video.play();
                    if (p && typeof p.catch === 'function') p.catch(function () {});
                } catch (e) {}
            }
        }

        window.history.pushState(
            { videoId: currentVideoId, feedIndex: currentFeedIndex },
            '',
            '/watch/' + currentVideoId + '?' + buildWatchQuery()
        );

        // Scrub preview sources are loaded lazily on first scrub/hover to avoid
        // competing with the main video stream.

        fetch('/watch/' + currentVideoId + '?' + buildWatchQuery(), {
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        })
            .then(function (r) { return r.text(); })
            .then(function (html) {
                var doc = new DOMParser().parseFromString(html, 'text/html');
                var newTitleEl = doc.querySelector('#videoTitle');
                var oldTitleEl = document.getElementById('videoTitle');
                if (newTitleEl && oldTitleEl) oldTitleEl.innerHTML = newTitleEl.innerHTML;
                var newAddedEl = doc.querySelector('#videoAdded');
                var oldAddedEl = document.getElementById('videoAdded');
                if (newAddedEl && oldAddedEl) oldAddedEl.textContent = newAddedEl.textContent;
                var newRating = doc.querySelectorAll('#ratingStars .star.active').length;
                currentRating = newRating;
                updateStarIcon(); updateMiniStars(); updateBigStars();
                var newTags = doc.querySelector('.category-tags');
                var oldTags = document.querySelector('.category-tags');
                if (newTags && oldTags) oldTags.innerHTML = newTags.innerHTML;
                var newInfo = doc.querySelector('#videoInfoModal .modal-body');
                var oldInfo = document.querySelector('#videoInfoModal .modal-body');
                if (newInfo && oldInfo) oldInfo.innerHTML = newInfo.innerHTML;
            })
            .catch(function (err) { console.error('[feed] meta fetch error:', err); });

        refreshVideoInfo(currentVideoId);
        loadPlaylists(1);
        updateMobilePlaylistButtonState();

        playIcon.src = ICON_PAUSE;
        playIcon.alt = 'Pause';
        isPlaying = true;
        isNavigating = false;
    }

    /* =========================================================
       FULLSCREEN: только нативный Fullscreen API на wrapper div.
       Без fallback на video.webkitEnterFullscreen (он открывает
       нативный плеер и поворачивает видео в ландшафт).
       ========================================================= */
    function getFullscreenElement() {
        return document.fullscreenElement
            || document.webkitFullscreenElement
            || document.mozFullScreenElement
            || document.msFullscreenElement
            || null;
    }

    function updateFullscreenState() {
        var fsElement = getFullscreenElement();
        var inFs = !!fsElement;
        if (inFs !== isFullscreen) {
            isFullscreen = inFs;
            wrapper.classList.toggle('is-fullscreen', isFullscreen);
        }
    }

    function enterFullscreen() {
        var req = wrapper.requestFullscreen
            || wrapper.webkitRequestFullscreen
            || wrapper.mozRequestFullScreen
            || wrapper.msRequestFullscreen;
        if (!req) {
            console.warn('[watch] Fullscreen API not supported');
            return;
        }
        try {
            var p = req.call(wrapper);
            if (p && p.catch) {
                p.catch(function (err) {
                    console.warn('[watch] requestFullscreen failed:', err);
                });
            }
        } catch (err) {
            console.warn('[watch] requestFullscreen threw:', err);
        }
    }

    function exitFullscreen() {
        var exit = document.exitFullscreen
            || document.webkitExitFullscreen
            || document.mozCancelFullScreen
            || document.msExitFullscreen;
        if (!exit) return;
        if (!getFullscreenElement()) return;
        try {
            var p = exit.call(document);
            if (p && p.catch) {
                p.catch(function (err) {
                    console.warn('[watch] exitFullscreen failed:', err);
                });
            }
        } catch (err) {
            console.warn('[watch] exitFullscreen threw:', err);
        }
    }

    function toggleFullscreen() {
        if (getFullscreenElement()) exitFullscreen();
        else enterFullscreen();
    }

    /* =========================================================
       ЗЕРКАЛИРОВАНИЕ
       ========================================================= */
    var MIRROR_STORAGE_KEY = 'watch_mirror_enabled';
    var isMirrored = false;
    try { isMirrored = localStorage.getItem(MIRROR_STORAGE_KEY) === '1'; } catch (e) {}

    function applyMirrorState() {
        if (video) video.style.transform = isMirrored ? 'scaleX(-1)' : '';
        var btn = document.getElementById('mirrorBtn');
        if (btn) btn.classList.toggle('active', isMirrored);
        slideMap.forEach(function (entry) {
            entry.video.style.transform = isMirrored ? 'scaleX(-1)' : '';
        });
    }
    function toggleMirror() {
        isMirrored = !isMirrored;
        try { localStorage.setItem(MIRROR_STORAGE_KEY, isMirrored ? '1' : '0'); } catch (e) {}
        applyMirrorState();
    }
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('#mirrorBtn');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        toggleMirror();
    });

    /* =========================================================
       РЕЙТИНГ
       ========================================================= */
    function updateStarIcon() {
        if (!starIcon) return;
        starIcon.classList.toggle('inactive', !(currentRating > 0));
    }
    function updateMiniStars() {
        starsMini.forEach(function (s) {
            var val = parseInt(s.dataset.value, 10);
            s.classList.toggle('active', val <= currentRating);
        });
    }
    function updateBigStars() {
        document.querySelectorAll('#ratingStars .star').forEach(function (s) {
            var val = parseInt(s.dataset.value, 10);
            s.classList.toggle('active', val <= currentRating);
        });
    }
    function openRatingPanel() { if (!ratingPanel) return; isRatingPanelOpen = true; ratingPanel.classList.add('open'); }
    function closeRatingPanel() { if (!ratingPanel) return; isRatingPanelOpen = false; ratingPanel.classList.remove('open'); clearStarWave(starsMini); }
    function toggleRatingPanel() { if (isRatingPanelOpen) closeRatingPanel(); else openRatingPanel(); }

    function setRating(val) {
        fetch('/rate/' + currentVideoId, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rating: val })
        })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.success) {
                    currentRating = val;
                    updateStarIcon(); updateMiniStars(); updateBigStars();
                    setTimeout(closeRatingPanel, 300);
                }
            })
            .catch(function (err) { console.error('setRating', err); });
    }

    var STAR_WAVE_DELAY = 30;
    function clearStarWave(stars) {
        stars.forEach(function (s) {
            s.style.transitionDelay = '0ms';
            s.classList.remove('hover-active');
        });
    }
    function attachStarWave(stars) {
        if (!stars || !stars.length) return;
        stars.forEach(function (star, idx) {
            star.addEventListener('mouseenter', function () {
                stars.forEach(function (s, i) {
                    if (i <= idx) {
                        s.style.transitionDelay = (i * STAR_WAVE_DELAY) + 'ms';
                        s.classList.add('hover-active');
                    } else {
                        s.style.transitionDelay = '0ms';
                        s.classList.remove('hover-active');
                    }
                });
            });
        });
    }
    var bigStars = document.querySelectorAll('#ratingStars .star');
    attachStarWave(bigStars);
    var ratingStarsContainer = document.getElementById('ratingStars');
    if (ratingStarsContainer) {
        ratingStarsContainer.addEventListener('mouseleave', function () { clearStarWave(bigStars); });
    }
    attachStarWave(starsMini);
    if (ratingPanel) {
        ratingPanel.addEventListener('mouseleave', function () { clearStarWave(starsMini); });
    }
    if (starBtn) {
        starBtn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            toggleRatingPanel();
        });
    }
    starsMini.forEach(function (s) {
        s.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            setRating(parseInt(this.dataset.value, 10));
        });
    });
    document.addEventListener('click', function (e) {
        if (!isRatingPanelOpen) return;
        if (e.target.closest('#ratingPanel')) return;
        if (e.target.closest('#starBtn')) return;
        closeRatingPanel();
    });
    bigStars.forEach(function (star) {
        star.addEventListener('click', function () { setRating(parseInt(this.dataset.value, 10)); });
    });
    updateStarIcon();
    updateMiniStars();

    /* =========================================================
       КОНТРОЛЫ
       ========================================================= */
    function showControls() {
        wrapper.classList.add('show-controls');
        clearTimeout(controlsTimeout);
    }
    function hideControls() {
        clearTimeout(controlsTimeout);
        controlsTimeout = setTimeout(function () {
            if (video && video.paused) return;
            wrapper.classList.remove('show-controls');
        }, 3000);
    }
    function toggleControlsVisibility() {
        if (isPlaylistSheetOpen || isCategorySheetOpen) return;
        if (wrapper.classList.contains('show-controls')) {
            wrapper.classList.remove('show-controls');
            clearTimeout(controlsTimeout);
        } else {
            showControls();
            hideControls();
        }
    }

    function openPlaylistSheet() {
        if (isPlaylistSheetOpen || isCategorySheetOpen) return;
        isPlaylistSheetOpen = true;
        playlistSheet.classList.add('open');
        playlistSheetOverlay.classList.add('open');
        wrapper.classList.remove('show-controls');
        clearTimeout(controlsTimeout);
        closeRatingPanel();
        loadMobilePlaylistsForModal();
    }
    function closePlaylistSheet() {
        if (!isPlaylistSheetOpen) return;
        isPlaylistSheetOpen = false;
        playlistSheet.classList.remove('open');
        playlistSheetOverlay.classList.remove('open');
    }
    if (playlistSheetClose) {
        playlistSheetClose.addEventListener('click', function (e) { e.stopPropagation(); closePlaylistSheet(); });
    }
    if (playlistSheetOverlay) {
        playlistSheetOverlay.addEventListener('click', function () { closePlaylistSheet(); });
    }

    function openCategorySheet() {
        if (isPlaylistSheetOpen || isCategorySheetOpen) return;
        isCategorySheetOpen = true;
        categorySheet.classList.add('open');
        categorySheetOverlay.classList.add('open');
        wrapper.classList.remove('show-controls');
        clearTimeout(controlsTimeout);
        closeRatingPanel();
        loadCategoriesForModal();
    }
    function closeCategorySheet() {
        if (!isCategorySheetOpen) return;
        isCategorySheetOpen = false;
        categorySheet.classList.remove('open');
        categorySheetOverlay.classList.remove('open');
    }
    if (categorySheetClose) {
        categorySheetClose.addEventListener('click', function (e) { e.stopPropagation(); closeCategorySheet(); });
    }
    if (categorySheetOverlay) {
        categorySheetOverlay.addEventListener('click', function () { closeCategorySheet(); });
    }
    if (categorySaveBtn) categorySaveBtn.addEventListener('click', saveCategories);

    function loadCategoriesForModal() {
        var listEl = document.getElementById('watchCatSheetList');
        if (!listEl) return;
        if (!ALL_CATEGORIES || ALL_CATEGORIES.length === 0) {
            listEl.innerHTML = '<div class="mp-empty">No categories yet.<br>Add them in Settings.</div>';
            return;
        }
        listEl.innerHTML = '';
        ALL_CATEGORIES.forEach(function (cat) {
            var item = document.createElement('label');
            item.className = 'cat-item';
            var cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = cat.id;
            cb.checked = videoCategoryIds.indexOf(cat.id) !== -1;
            var txt = document.createElement('span');
            txt.textContent = cat.name;
            item.appendChild(cb);
            item.appendChild(txt);
            listEl.appendChild(item);
        });
    }

    function saveCategories() {
        var checked = [];
        document.querySelectorAll('#watchCatSheetList input[type="checkbox"]:checked').forEach(function (cb) {
            checked.push(parseInt(cb.value, 10));
        });
        categorySaveBtn.disabled = true;
        var origText = categorySaveBtn.textContent;
        categorySaveBtn.textContent = 'Saving...';
        fetch('/video/' + currentVideoId + '/set_categories', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category_ids: checked })
        })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.success) {
                    videoCategoryIds = checked.slice();
                    updateCategoryTags(checked);
                    closeCategorySheet();
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown'), 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('saveCategories', err); VMDialog.alert('Network error', 'Error', 'error'); })
            .finally(function () {
                categorySaveBtn.disabled = false;
                categorySaveBtn.textContent = origText;
            });
    }

    function updateCategoryTags(ids) {
        var container = document.getElementById('categoryTags');
        if (!container) return;
        if (!ids || ids.length === 0) {
            container.innerHTML = '<span class="badge bg-secondary">none</span>';
            return;
        }
        container.innerHTML = '';
        ids.forEach(function (id) {
            var cat = ALL_CATEGORIES.find(function (c) { return c.id === id; });
            if (cat) {
                var span = document.createElement('span');
                span.className = 'badge bg-primary';
                span.dataset.categoryId = id;
                span.textContent = cat.name;
                container.appendChild(span);
            }
        });
    }

    function refreshVideoInfo(videoId) {
        fetch('/video/' + videoId + '/info')
            .then(function (r) { return r.json(); })
            .then(function (info) {
                if (!info) return;
                if (Array.isArray(info.categories)) {
                    videoCategoryIds = info.categories.map(function (c) { return c.id; });
                }
                if (typeof info.rating === 'number') {
                    currentRating = info.rating;
                    updateStarIcon(); updateMiniStars(); updateBigStars();
                }
            })
            .catch(function (err) { console.error('refreshVideoInfo', err); });
    }

    function togglePlay() {
        if (!video) return;
        if (video.paused) {
            playWithAudioFallback(video);
            playIcon.src = ICON_PAUSE;
            playIcon.alt = 'Pause';
        } else {
            video.pause();
            playIcon.src = ICON_PLAY;
            playIcon.alt = 'Play';
        }
    }

    function updateProgress() {
        if (!video) return;
        if (video.duration && isFinite(video.duration)) {
            var pct = (video.currentTime / video.duration) * 100;
            progressFill.style.width = pct + '%';
        } else {
            progressFill.style.width = '0%';
        }
    }

    function toggleMute() {
        if (!video) return;
        video.muted = !video.muted;
        playerState.muted = video.muted;
        persistPlayerState();
        syncMuteUi();
    }

    function toggleLoop() {
        loopActive = !loopActive;
        playerState.loop = loopActive;
        if (video) video.loop = loopActive;
        loopIcon.src = loopActive ? ICON_LOOP_ON : ICON_LOOP_OFF;
        loopIcon.alt = loopActive ? 'Loop On' : 'Loop Off';
        persistPlayerState();
    }

    playBtn.addEventListener('click', togglePlay);

    function isCurrentVideoTarget(t) {
        return t && t.classList && t.classList.contains('vp-video')
            && slideMap.has(currentFeedIndex)
            && slideMap.get(currentFeedIndex).video === t;
    }

    vpStrip.addEventListener('play', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        isPlaying = true;
        playIcon.src = ICON_PAUSE;
        playIcon.alt = 'Pause';
        hideControls();
    }, true);
    vpStrip.addEventListener('playing', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        // Warm the next slide after current playback is stable.
        setTimeout(warmNextSlide, 1200);
    }, true);
    vpStrip.addEventListener('pause', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        isPlaying = false;
        playIcon.src = ICON_PLAY;
        playIcon.alt = 'Play';
        showControls();
        clearTimeout(controlsTimeout);
    }, true);
    vpStrip.addEventListener('timeupdate', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        updateProgress();
    }, true);
    vpStrip.addEventListener('loadedmetadata', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        updateProgress();
    }, true);
    vpStrip.addEventListener('volumechange', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        if (suppressVolumechangeFor === e.target) {
            suppressVolumechangeFor = null;
            if (suppressVolumechangeTimer) clearTimeout(suppressVolumechangeTimer);
            suppressVolumechangeTimer = null;
            // Programmatic transition mute: do not overwrite user's preference.
            syncMuteUi(playerState.muted);
            return;
        }
        if (e.target._vmMuteFallback) {
            e.target._vmMuteFallback = false;
            // Temporary autoplay-policy fallback: don't overwrite saved preference.
            if (playerState.muted === false) {
                syncMuteUi(true);
                return;
            }
        }
        playerState.volume = e.target.volume;
        playerState.muted = e.target.muted;
        persistPlayerState();
        syncMuteUi();
    }, true);
    vpStrip.addEventListener('ratechange', function (e) {
        if (!isCurrentVideoTarget(e.target)) return;
        playerState.rate = e.target.playbackRate;
        persistPlayerState();
    }, true);

    wrapper.addEventListener('click', function (e) {
        if (IS_MOBILE) return;
        var targetVideo = e.target.closest('.vp-video');
        if (!targetVideo) return;
        togglePlay();
    });
    wrapper.addEventListener('dblclick', function (e) {
        if (IS_MOBILE) return;
        var targetVideo = e.target.closest('.vp-video');
        if (!targetVideo) return;
        toggleFullscreen();
    });

    muteBtn.addEventListener('click', toggleMute);
    fullscreenBtn.addEventListener('click', toggleFullscreen);
    if (nextBtn) {
        nextBtn.addEventListener('click', function () {
            if (IS_MOBILE) navigateToVideo(1);
            else {
                var nextRec = document.querySelector('.recommendation-card-wrapper');
                if (nextRec) nextRec.click();
            }
        });
    }
    loopBtn.addEventListener('click', toggleLoop);

    document.addEventListener('keydown', function (e) {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        switch (e.key) {
            case ' ':
            case 'Space': e.preventDefault(); togglePlay(); break;
            case 'ArrowRight':
                e.preventDefault();
                if (video && video.duration) video.currentTime = Math.min(video.currentTime + 10, video.duration);
                break;
            case 'ArrowLeft':
                e.preventDefault();
                if (video) video.currentTime = Math.max(video.currentTime - 10, 0);
                break;
            case 'f': case 'F': e.preventDefault(); toggleFullscreen(); break;
            case 'm': case 'M': e.preventDefault(); toggleMute(); break;
            case 'l': case 'L': e.preventDefault(); toggleLoop(); break;
            case 'h': case 'H': e.preventDefault(); toggleMirror(); break;
            case 'ArrowDown':
                if (nextBtn && !IS_MOBILE) { e.preventDefault(); nextBtn.click(); }
                break;
            case 'Escape':
                if (isPlaylistSheetOpen) closePlaylistSheet();
                if (isCategorySheetOpen) closeCategorySheet();
                if (isRatingPanelOpen) closeRatingPanel();
                break;
        }
    });

    document.addEventListener('keydown', function (e) {
        if (!IS_MOBILE) return;
        if (!isFullscreen) return;
        if (isPlaylistSheetOpen || isCategorySheetOpen) return;
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        if (e.key === 'ArrowUp') { e.preventDefault(); navigateToVideo(-1); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); navigateToVideo(1); }
    });

    if (!IS_MOBILE) {
        wrapper.addEventListener('mousemove', function () {
            showControls();
            hideControls();
        });
        wrapper.addEventListener('mouseleave', function () {
            wrapper.classList.remove('show-controls');
            clearTimeout(controlsTimeout);
        });
    }

    /* =========================================================
       SCRUB: DESKTOP + MOBILE по таймлайну
       ========================================================= */
    function formatTime(t) {
        if (!isFinite(t) || t < 0) t = 0;
        var m = Math.floor(t / 60);
        var s = Math.floor(t % 60);
        return m + ':' + (s < 10 ? '0' : '') + s;
    }

    function updateScrubSrc(videoId) {
        if (!scrubVideo) return;
        var url = '/video/' + videoId;
        if (scrubVideo.src && scrubVideo.src.indexOf(url) !== -1) return;
        scrubVideo.src = url;
        // Preload scrub frame data so timeline hover/seek shows a real frame, not a stub.
        scrubVideo.preload = 'auto';
        try { scrubVideo.load(); } catch (e) {}
    }
    function updateMobileScrubSrc(videoId) {
        if (!mobileScrubVideo) return;
        var url = '/video/' + videoId;
        if (mobileScrubVideo.src && mobileScrubVideo.src.indexOf(url) !== -1) return;
        mobileScrubVideo.src = url;
        // Preload scrub frame data so timeline scrub shows a real frame, not a stub.
        mobileScrubVideo.preload = 'auto';
        try { mobileScrubVideo.load(); } catch (e) {}
    }

    var scrubSeeking = false;
    var scrubPending = null;
    function requestScrubFrame(time) {
        if (scrubSeeking) { scrubPending = time; return; }
        scrubSeeking = true;
        try { scrubVideo.currentTime = time; }
        catch (e) { scrubSeeking = false; }
    }
    if (scrubVideo) {
        scrubVideo.addEventListener('seeked', function () {
            scrubSeeking = false;
            if (scrubPending !== null) {
                var t = scrubPending;
                scrubPending = null;
                requestScrubFrame(t);
            }
        });
    }

    function positionScrubTooltip(clientX) {
        var rect = progressTrack.getBoundingClientRect();
        var pct = (clientX - rect.left) / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        var trackWidth = rect.width;
        var tipWidth = scrubTooltip.offsetWidth || 168;
        var leftPx = pct * trackWidth - tipWidth / 2;
        leftPx = Math.max(-8, Math.min(trackWidth - tipWidth + 8, leftPx));
        scrubTooltip.style.left = (leftPx + tipWidth / 2) + 'px';
        return pct;
    }

    function seekToPct(pct) {
        if (!video || !video.duration) return;
        var target = pct * video.duration;
        try { video.currentTime = target; } catch (e) {}
        saveVideoPosition(currentVideoId, target);
        updateProgress();
    }

    if (HAS_HOVER && !IS_MOBILE) {
        progressTrack.addEventListener('mouseenter', function () {
            if (!video || !video.duration) return;
            updateScrubSrc(currentVideoId);
            scrubTooltip.classList.add('visible');
        });
        progressTrack.addEventListener('mouseleave', function () {
            scrubTooltip.classList.remove('visible');
        });
        progressTrack.addEventListener('mousemove', function (e) {
            if (!video || !video.duration) return;
            var pct = positionScrubTooltip(e.clientX);
            var targetTime = pct * video.duration;
            scrubTime.textContent = formatTime(targetTime);
            requestScrubFrame(targetTime);
        });
    }

    var isScrubbing = false;
    progressTrack.addEventListener('mousedown', function (e) {
        if (!video || !video.duration) return;
        if (IS_MOBILE) return;
        e.preventDefault();
        isScrubbing = true;
        var rect = progressTrack.getBoundingClientRect();
        var pct = (e.clientX - rect.left) / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        seekToPct(pct);
    });
    document.addEventListener('mousemove', function (e) {
        if (!isScrubbing) return;
        if (!video || !video.duration) return;
        var rect = progressTrack.getBoundingClientRect();
        var pct = (e.clientX - rect.left) / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        seekToPct(pct);
    });
    document.addEventListener('mouseup', function () { isScrubbing = false; });
    progressTrack.addEventListener('click', function (e) {
        if (isScrubbing) return;
        if (IS_MOBILE) return;
        if (!video || !video.duration) return;
        var rect = progressTrack.getBoundingClientRect();
        var pct = (e.clientX - rect.left) / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        seekToPct(pct);
    });

    /* --- mobile touch drag на таймлайне --- */
    var mScrubActive = false;
    var mScrubWasPlaying = false;
    var mScrubSeeking = false;
    var mScrubPending = null;

    function mScrubRequestFrame(time) {
        if (!mobileScrubVideo) return;
        if (mobileScrubVideo.readyState < 1) {
            mScrubPending = time;
            return;
        }
        if (mScrubSeeking) { mScrubPending = time; return; }
        mScrubSeeking = true;
        try { mobileScrubVideo.currentTime = time; }
        catch (e) { mScrubSeeking = false; }
    }
    if (mobileScrubVideo) {
        mobileScrubVideo.addEventListener('seeked', function () {
            mScrubSeeking = false;
            if (mScrubPending !== null) {
                var t = mScrubPending;
                mScrubPending = null;
                mScrubRequestFrame(t);
            }
        });
        mobileScrubVideo.addEventListener('loadedmetadata', function () {
            if (mScrubPending !== null) {
                var t = mScrubPending;
                mScrubPending = null;
                mScrubRequestFrame(t);
            }
        });
    }

    function pctFromClientX(clientX) {
        var rect = progressTrack.getBoundingClientRect();
        var pct = (clientX - rect.left) / rect.width;
        return Math.max(0, Math.min(1, pct));
    }

    function applyMobileTimelineScrub(clientX) {
        if (!video || !video.duration) return;
        var pct = pctFromClientX(clientX);
        var targetTime = pct * video.duration;

        try { video.currentTime = targetTime; } catch (e) {}
        mScrubRequestFrame(targetTime);
        mobileScrubTime.textContent = formatTime(targetTime);

        progressFill.style.width = (pct * 100) + '%';
        saveVideoPosition(currentVideoId, targetTime);
    }

    function onTimelineTouchStart(e) {
        if (!IS_MOBILE) return;
        if (!video || !video.duration) return;
        if (e.touches.length !== 1) return;
        e.preventDefault();
        e.stopPropagation();

        mScrubActive = true;
        mScrubWasPlaying = !video.paused;
        if (!video.paused) video.pause();

        updateMobileScrubSrc(currentVideoId);
        mobileScrubTooltip.classList.add('visible');
        showControls();

        applyMobileTimelineScrub(e.touches[0].clientX);
    }
    function onTimelineTouchMove(e) {
        if (!mScrubActive) return;
        if (e.touches.length !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        applyMobileTimelineScrub(e.touches[0].clientX);
    }
    function onTimelineTouchEnd(e) {
        if (!mScrubActive) return;
        mScrubActive = false;
        e.preventDefault();
        e.stopPropagation();
        mobileScrubTooltip.classList.remove('visible');
        mScrubPending = null;
        if (mScrubWasPlaying && video) {
            video.play().catch(function () {});
        }
        mScrubWasPlaying = false;
    }

    progressTrack.addEventListener('touchstart', onTimelineTouchStart, { passive: false });
    progressTrack.addEventListener('touchmove', onTimelineTouchMove, { passive: false });
    progressTrack.addEventListener('touchend', onTimelineTouchEnd, { passive: false });
    progressTrack.addEventListener('touchcancel', onTimelineTouchEnd, { passive: false });

    var progressContainer = progressTrack.parentNode;
    if (progressContainer) {
        progressContainer.addEventListener('touchstart', function (e) {
            if (!IS_MOBILE) return;
            if (!video || !video.duration) return;
            if (mScrubActive) return;
            if (e.touches.length !== 1) return;
            e.preventDefault();
            e.stopPropagation();
            mScrubActive = true;
            mScrubWasPlaying = !video.paused;
            if (!video.paused) video.pause();
            updateMobileScrubSrc(currentVideoId);
            mobileScrubTooltip.classList.add('visible');
            showControls();
            applyMobileTimelineScrub(e.touches[0].clientX);
        }, { passive: false });
        progressContainer.addEventListener('touchmove', function (e) {
            if (!mScrubActive) return;
            if (e.touches.length !== 1) return;
            e.preventDefault();
            e.stopPropagation();
            applyMobileTimelineScrub(e.touches[0].clientX);
        }, { passive: false });
        progressContainer.addEventListener('touchend', onTimelineTouchEnd, { passive: false });
        progressContainer.addEventListener('touchcancel', onTimelineTouchEnd, { passive: false });
    }

    /* =========================================================
       МОБИЛЬНЫЕ ЖЕСТЫ по видео-области
       ========================================================= */
    var TAP_MAX_MOVE = 12;
    var DOUBLE_TAP_DELAY = 260;
    var SEEK_STEP = 10;
    var TAP_INDICATOR_MS = 550;
    var SCRUB_THRESHOLD_PX = 15;
    var SCRUB_ZONE_BOTTOM_RATIO = 0.5;

    var touchSession = null;
    var lastTapTime = 0;
    var lastTapZone = null;
    var singleTapTimer = null;
    var tapIndicatorTimer = null;
    var tapSeekTimers = {};

    var mobileScrubWasPlaying = false;
    var mobileScrubState = { seeking: false, pending: null };

    function mobileRequestScrubFrame(time) {
        if (!mobileScrubVideo) return;
        if (mobileScrubVideo.readyState < 1) {
            mobileScrubState.pending = time;
            return;
        }
        if (mobileScrubState.seeking) { mobileScrubState.pending = time; return; }
        mobileScrubState.seeking = true;
        try { mobileScrubVideo.currentTime = time; }
        catch (e) { mobileScrubState.seeking = false; }
    }
    if (mobileScrubVideo) {
        mobileScrubVideo.addEventListener('seeked', function () {
            mobileScrubState.seeking = false;
            if (mobileScrubState.pending !== null) {
                var t = mobileScrubState.pending;
                mobileScrubState.pending = null;
                mobileRequestScrubFrame(t);
            }
        });
        mobileScrubVideo.addEventListener('loadedmetadata', function () {
            if (mobileScrubState.pending !== null) {
                var t = mobileScrubState.pending;
                mobileScrubState.pending = null;
                mobileRequestScrubFrame(t);
            }
        });
    }

    function getTapZone(x, w) {
        if (x < w / 3) return 'left';
        if (x > w * 2 / 3) return 'right';
        return 'center';
    }
    function isInteractiveTarget(el) {
        if (!el || !el.closest) return false;
        return !!(
            el.closest('button') ||
            el.closest('input') ||
            el.closest('select') ||
            el.closest('a') ||
            el.closest('.rating-panel') ||
            el.closest('.playlist-sheet') ||
            el.closest('.progress-bar-track') ||
            el.closest('.progress-container') ||
            el.closest('.mobile-playlist-btn') ||
            el.closest('.mobile-category-btn') ||
            el.closest('.mobile-star-btn') ||
            el.closest('.custom-controls')
        );
    }

    function onTouchStart(e) {
        if (!IS_MOBILE) return;
        if (e.touches.length !== 1) { touchSession = null; return; }
        if (isPlaylistSheetOpen || isCategorySheetOpen) { touchSession = null; return; }
        if (isInteractiveTarget(e.target)) { touchSession = null; return; }

        var touch = e.touches[0];
        var rect = wrapper.getBoundingClientRect();
        var relX = touch.clientX - rect.left;
        var relY = touch.clientY - rect.top;

        touchSession = {
            startClientX: touch.clientX,
            startClientY: touch.clientY,
            startTime: Date.now(),
            w: rect.width,
            h: rect.height,
            zone: getTapZone(relX, rect.width),
            inScrubZone: relY > rect.height * SCRUB_ZONE_BOTTOM_RATIO,
            moved: false,
            scrubbing: false,
            ended: false
        };
    }

    function onTouchMove(e) {
        if (!touchSession || touchSession.ended) return;
        if (e.touches.length !== 1) { touchSession.ended = true; return; }

        var touch = e.touches[0];
        var dx = touch.clientX - touchSession.startClientX;
        var dy = touch.clientY - touchSession.startClientY;

        if (Math.abs(dx) > TAP_MAX_MOVE || Math.abs(dy) > TAP_MAX_MOVE) {
            touchSession.moved = true;
        }

        if (touchSession.inScrubZone &&
            !touchSession.scrubbing &&
            Math.abs(dx) > SCRUB_THRESHOLD_PX &&
            Math.abs(dx) > Math.abs(dy)) {
            touchSession.scrubbing = true;
            startMobileScrub();
        }

        if (touchSession.scrubbing) {
            updateMobileScrub(touch.clientX);
            if (e.cancelable) e.preventDefault();
            return;
        }
    }

    function onTouchEnd(e) {
        if (!touchSession) return;
        if (touchSession.ended) { touchSession = null; return; }

        if (touchSession.scrubbing) {
            endMobileScrub();
            touchSession = null;
            return;
        }
        if (touchSession.moved) {
            touchSession = null;
            return;
        }

        var zone = touchSession.zone;
        var now = Date.now();
        var dt = now - lastTapTime;
        touchSession = null;

        if (dt < DOUBLE_TAP_DELAY && zone === lastTapZone) {
            if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
            handleDoubleTap(zone);
            lastTapTime = 0;
            lastTapZone = null;
        } else {
            lastTapTime = now;
            lastTapZone = zone;
            if (singleTapTimer) clearTimeout(singleTapTimer);
            var capturedZone = zone;
            singleTapTimer = setTimeout(function () {
                singleTapTimer = null;
                handleSingleTap(capturedZone);
                lastTapTime = 0;
                lastTapZone = null;
            }, DOUBLE_TAP_DELAY);
        }
    }

    function handleSingleTap(zone) {
        if (!video) return;
        if (zone === 'center') {
            var wasPlaying = !video.paused;
            togglePlay();
            showTapPlayIndicator(wasPlaying);
            showControls();
            hideControls();
        } else {
            toggleControlsVisibility();
        }
    }
    function handleDoubleTap(zone) {
        if (!video) return;
        if (zone === 'left') {
            video.currentTime = Math.max(0, video.currentTime - SEEK_STEP);
            showSeekIndicator('back');
            showControls();
            hideControls();
        } else if (zone === 'right') {
            var dur = (video.duration && isFinite(video.duration)) ? video.duration : 0;
            var t2 = Math.min(dur ? dur - 0.05 : video.currentTime + SEEK_STEP,
                              video.currentTime + SEEK_STEP);
            video.currentTime = t2;
            showSeekIndicator('forward');
            showControls();
            hideControls();
        } else {
            var wasPlaying = !video.paused;
            togglePlay();
            showTapPlayIndicator(wasPlaying);
            showControls();
            hideControls();
        }
    }

    function showTapPlayIndicator(wasPlaying) {
        if (!tapPlayIndicator || !tapPlayIcon) return;
        tapPlayIcon.src = wasPlaying ? ICON_PAUSE : ICON_PLAY;
        tapPlayIndicator.classList.add('show');
        if (tapIndicatorTimer) clearTimeout(tapIndicatorTimer);
        tapIndicatorTimer = setTimeout(function () {
            tapPlayIndicator.classList.remove('show');
        }, TAP_INDICATOR_MS);
    }
    function showSeekIndicator(dir) {
        var el = dir === 'back' ? tapSeekBack : tapSeekForward;
        if (!el) return;
        el.classList.add('show');
        var key = dir === 'back' ? 'back' : 'forward';
        if (tapSeekTimers[key]) clearTimeout(tapSeekTimers[key]);
        tapSeekTimers[key] = setTimeout(function () {
            el.classList.remove('show');
        }, TAP_INDICATOR_MS);
    }

    function startMobileScrub() {
        if (!video || !video.duration) return;
        updateMobileScrubSrc(currentVideoId);
        mobileScrubTooltip.classList.add('visible');
        mobileScrubWasPlaying = !video.paused;
        if (!video.paused) video.pause();
        updateProgress();
    }
    function updateMobileScrub(clientX) {
        if (!video || !video.duration) return;
        var rect = wrapper.getBoundingClientRect();
        var relX = clientX - rect.left;
        var pct = relX / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        var targetTime = pct * video.duration;
        video.currentTime = targetTime;
        mobileRequestScrubFrame(targetTime);
        mobileScrubTime.textContent = formatTime(targetTime);
        updateProgress();
    }
    function endMobileScrub() {
        mobileScrubTooltip.classList.remove('visible');
        if (video && mobileScrubWasPlaying) {
            video.play().catch(function () {});
        }
        mobileScrubWasPlaying = false;
        mobileScrubState.pending = null;
    }

    wrapper.addEventListener('touchstart', onTouchStart, { passive: true });
    wrapper.addEventListener('touchmove', onTouchMove, { passive: false });
    wrapper.addEventListener('touchend', onTouchEnd, { passive: true });

    /* =========================================================
       FEED NAVIGATION — свайп по Y (в fullscreen)
       ========================================================= */
    var FEED_THRESHOLD = 70;
    var FEED_MAX_X = 70;
    var feedSwipeState = null;

    function feedTouchStart(e) {
        if (isPlaylistSheetOpen || isCategorySheetOpen) { feedSwipeState = null; return; }
        if (!IS_MOBILE) { feedSwipeState = null; return; }
        if (!isFullscreen) { feedSwipeState = null; return; }
        if (e.touches.length !== 1) { feedSwipeState = null; return; }
        if (isInteractiveTarget(e.target)) { feedSwipeState = null; return; }
        if (mScrubActive) { feedSwipeState = null; return; }

        feedSwipeState = {
            startY: e.touches[0].clientY,
            startX: e.touches[0].clientX,
            candidate: true
        };
    }
    function feedTouchMove(e) {
        if (!feedSwipeState) return;
        if (e.touches.length !== 1) { feedSwipeState.candidate = false; return; }
        var dy = e.touches[0].clientY - feedSwipeState.startY;
        var dx = e.touches[0].clientX - feedSwipeState.startX;
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 20) {
            feedSwipeState.candidate = false;
            return;
        }
        if (feedSwipeState.candidate && Math.abs(dy) > 10 && e.cancelable) {
            e.preventDefault();
        }
    }
    function feedTouchEnd(e) {
        if (isPlaylistSheetOpen || isCategorySheetOpen) { feedSwipeState = null; return; }
        if (!IS_MOBILE) { feedSwipeState = null; return; }
        if (!feedSwipeState || !feedSwipeState.candidate) { feedSwipeState = null; return; }
        if (!e.changedTouches || e.changedTouches.length === 0) { feedSwipeState = null; return; }
        var touch = e.changedTouches[0];
        var dy = touch.clientY - feedSwipeState.startY;
        var dx = touch.clientX - feedSwipeState.startX;
        feedSwipeState = null;
        if (Math.abs(dx) > FEED_MAX_X) return;
        if (dy < -FEED_THRESHOLD) navigateToVideo(1);
        else if (dy > FEED_THRESHOLD) navigateToVideo(-1);
    }

    wrapper.addEventListener('touchstart', feedTouchStart, { passive: true });
    wrapper.addEventListener('touchmove', feedTouchMove, { passive: false });
    wrapper.addEventListener('touchend', feedTouchEnd, { passive: true });

    var wheelLocked = false;
    wrapper.addEventListener('wheel', function (e) {
        if (isPlaylistSheetOpen || isCategorySheetOpen) return;
        if (!IS_MOBILE) return;
        if (!isFullscreen) return;
        if (wheelLocked) return;
        if (Math.abs(e.deltaY) < 30) return;
        wheelLocked = true;
        setTimeout(function () { wheelLocked = false; }, 700);
        if (e.deltaY > 0) navigateToVideo(1);
        else navigateToVideo(-1);
    }, { passive: true });

    /* =========================================================
       TOAST / HINT
       ========================================================= */
    var toastEl = null;
    var toastTimer = null;
    function showFeedToast(text) {
        if (!IS_MOBILE) return;
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.className = 'feed-toast';
            wrapper.appendChild(toastEl);
        }
        toastEl.textContent = text;
        toastEl.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 1500);
    }
    function showFeedHint() {
        if (!IS_MOBILE) return;
        if (FEED_IDS.length <= 1) return;
        var hint = document.createElement('div');
        hint.className = 'feed-hint';
        hint.innerHTML = '<div class="arrow">▲</div><div>Swipe up for next</div>';
        wrapper.appendChild(hint);
        setTimeout(function () { hint.classList.add('show'); }, 80);
        setTimeout(function () {
            hint.classList.remove('show');
            setTimeout(function () { hint.remove(); }, 500);
        }, 2800);
    }

    /* =========================================================
       FULLSCREEN CHANGE
       ========================================================= */
    function onFullscreenChange() {
        var wasFullscreen = isFullscreen;
        updateFullscreenState();
        if (isFullscreen && !wasFullscreen) {
            wrapper.classList.remove('show-controls');
            clearTimeout(controlsTimeout);
            setTimeout(function () {
                if (isFullscreen) { showControls(); hideControls(); }
            }, 200);
            if (IS_MOBILE && FEED_IDS.length > 1 && !isPlaylistSheetOpen && !isCategorySheetOpen) {
                setTimeout(showFeedHint, 600);
            }
        } else if (!isFullscreen && wasFullscreen) {
            if (isPlaylistSheetOpen) closePlaylistSheet();
            if (isCategorySheetOpen) closeCategorySheet();
            closeRatingPanel();
            wrapper.classList.remove('show-controls');
            clearTimeout(controlsTimeout);
        }
        applyMirrorState();
    }

    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('mozfullscreenchange', onFullscreenChange);
    document.addEventListener('MSFullscreenChange', onFullscreenChange);
    updateFullscreenState();

    /* =========================================================
       POPSTATE / UNLOAD
       ========================================================= */
    window.addEventListener('popstate', function (e) {
        if (getFullscreenElement()) exitFullscreen();
        var state = e.state;
        if (state && state.videoId !== undefined) {
            var newId = state.videoId;
            if (newId === currentVideoId) return;
            var newIdx = state.feedIndex;
            if (typeof newIdx === 'number' && newIdx >= 0 && newIdx < FEED_IDS.length) {
                if (isPlaylistSheetOpen) closePlaylistSheet();
                if (isCategorySheetOpen) closeCategorySheet();
                closeRatingPanel();

                var old = slideMap.get(currentFeedIndex);
                if (old) {
                    try {
                        if (!old.video.paused && !old.video.seeking) {
                            saveVideoPosition(old.videoId, old.video.currentTime);
                        }
                        old.video.pause();
                    } catch (err) {}
                }
                currentFeedIndex = newIdx;
                currentVideoId = newId;
                rebuildWindow(true);
                var entry = slideMap.get(currentFeedIndex);
                if (entry) {
                    video = entry.video;
                    applyPlayerStateToVideo(video);
                    video.play().catch(function () {});
                }
                updateScrubSrc(currentVideoId);
                updateMobileScrubSrc(currentVideoId);
                updateMobilePlaylistButtonState();
                refreshVideoInfo(currentVideoId);
            } else {
                window.location.reload();
            }
        } else {
            window.location.reload();
        }
    });

    window.addEventListener('beforeunload', function () {
        if (video && currentVideoId) {
            try {
                if (!video.paused && !video.seeking) {
                    saveVideoPosition(currentVideoId, video.currentTime);
                }
            } catch (e) {}
        }
    });
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) return;
        if (video && currentVideoId) {
            try {
                if (!video.paused && !video.seeking) {
                    saveVideoPosition(currentVideoId, video.currentTime);
                }
            } catch (e) {}
        }
    });

    /* =========================================================
       PLAYLISTS
       ========================================================= */
    var mobilePlaylistData = {};

    function updateMobilePlaylistButtonState() {
        if (!mobilePlaylistBtn) return;
        fetch('/playlists?page=1&limit=1000&video_id=' + currentVideoId + '&profile=' + CURRENT_PROFILE)
            .then(function (r) { return r.json(); })
            .then(function (data) {
                var anyIn = (data.playlists || []).some(function (p) { return p.video_in_playlist; });
                if (mobilePlaylistIcon) mobilePlaylistIcon.src = anyIn ? ICON_PLD : ICON_PLN;
            })
            .catch(function (err) { console.error('updateMobilePlaylistButtonState', err); });
    }

    function loadMobilePlaylistsForModal() {
        var listEl = document.getElementById('mobilePlaylistList');
        listEl.innerHTML = '<div class="mp-empty">Loading...</div>';
        fetch('/playlists?page=1&limit=1000&video_id=' + currentVideoId + '&profile=' + CURRENT_PROFILE)
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (data) {
                mobilePlaylistData = {};
                listEl.innerHTML = '';
                if (!data.playlists || data.playlists.length === 0) {
                    listEl.innerHTML = '<div class="mp-empty">No playlists yet.<br>Create one above.</div>';
                    return;
                }
                data.playlists.forEach(function (pl) {
                    mobilePlaylistData[pl.id] = pl.video_in_playlist;
                    var item = document.createElement('div');
                    item.className = 'mp-item' + (pl.video_in_playlist ? ' in-playlist' : '');
                    item.dataset.playlistId = pl.id;

                    var info = document.createElement('div');
                    info.className = 'mp-info';
                    var name = document.createElement('div');
                    name.className = 'mp-name';
                    name.textContent = pl.name;
                    var count = document.createElement('div');
                    count.className = 'mp-count';
                    count.textContent = (pl.video_count || 0) + ' videos';
                    info.appendChild(name); info.appendChild(count);

                    var toggle = document.createElement('button');
                    toggle.type = 'button'; toggle.className = 'mp-toggle';
                    toggle.textContent = pl.video_in_playlist ? '✓' : '+';
                    toggle.addEventListener('click', function (e) {
                        e.stopPropagation();
                        toggleVideoInPlaylistMobile(pl.id, !mobilePlaylistData[pl.id]);
                    });

                    var del = document.createElement('button');
                    del.type = 'button'; del.className = 'mp-delete'; del.title = 'Delete playlist';
                    var delImg = document.createElement('img');
                    delImg.src = ICON_BIN; delImg.alt = 'Delete';
                    del.appendChild(delImg);
                    del.addEventListener('click', function (e) {
                        e.stopPropagation();
                        deletePlaylistMobile(pl.id, pl.name);
                    });

                    item.appendChild(info); item.appendChild(toggle); item.appendChild(del);
                    listEl.appendChild(item);
                });
            })
            .catch(function (err) {
                console.error('loadMobilePlaylistsForModal', err);
                listEl.innerHTML = '<div class="mp-empty">Error loading playlists</div>';
            });
    }

    function toggleVideoInPlaylistMobile(playlistId, add) {
        var url = '/playlist/' + playlistId + (add ? '/add' : '/remove');
        fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ video_id: currentVideoId })
        })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.success) {
                    var item = document.querySelector('.mp-item[data-playlist-id="' + playlistId + '"]');
                    if (item) {
                        item.classList.toggle('in-playlist', add);
                        var toggle = item.querySelector('.mp-toggle');
                        if (toggle) toggle.textContent = add ? '✓' : '+';
                    }
                    mobilePlaylistData[playlistId] = add;
                    updateMobilePlaylistButtonState();
                    loadPlaylists(1);
                    loadPlaylistDropdown();
                }
            })
            .catch(function (err) { console.error('toggleVideoInPlaylistMobile', err); });
    }

    function createPlaylistMobile() {
        var input = document.getElementById('mobilePlaylistNameInput');
        var name = input.value.trim();
        if (!name) return;
        fetch('/playlist/create?profile=' + CURRENT_PROFILE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name })
        })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.success) {
                    input.value = '';
                    return fetch('/playlist/' + data.playlist_id + '/add', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ video_id: currentVideoId })
                    })
                        .then(function () {
                            loadMobilePlaylistsForModal();
                            updateMobilePlaylistButtonState();
                            loadPlaylists(1);
                            loadPlaylistDropdown();
                        });
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown'), 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('createPlaylistMobile', err); });
    }

    function deletePlaylistMobile(playlistId, name) {
        VMDialog.confirm('Delete playlist "' + name + '"?', 'Confirm', 'warning').then(function (ok) {
            if (!ok) return;
            fetch('/playlist/' + playlistId + '/delete', { method: 'POST' })
                .then(function () {
                    loadMobilePlaylistsForModal();
                    updateMobilePlaylistButtonState();
                    loadPlaylists(1);
                    loadPlaylistDropdown();
                })
                .catch(function (err) { console.error('deletePlaylistMobile', err); });
        });
    }

    if (mobilePlaylistBtn) {
        mobilePlaylistBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            showControls(); hideControls();
            openPlaylistSheet();
        });
        var createBtn = document.getElementById('mobilePlaylistCreateBtn');
        if (createBtn) createBtn.addEventListener('click', createPlaylistMobile);
        var nameInput = document.getElementById('mobilePlaylistNameInput');
        if (nameInput) {
            nameInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') createPlaylistMobile();
            });
        }
        updateMobilePlaylistButtonState();
    }

    if (mobileCategoryBtn) {
        mobileCategoryBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            showControls(); hideControls();
            openCategorySheet();
        });
    }

    var carouselContainer = document.getElementById('playlistCarousel');
    var carouselPrevBtn = document.getElementById('carouselPrev');
    var carouselNextBtn = document.getElementById('carouselNext');
    var debugInfo = document.getElementById('debugInfo');
    var playlistPage = 1;
    var isLoading = false;

    function showLoading() {
        carouselContainer.innerHTML = '<div class="text-muted text-center" style="width:100%; padding: 20px 0;">Loading...</div>';
        debugInfo.classList.remove('show');
    }
    function showError(message) {
        carouselContainer.innerHTML = '<div class="text-danger text-center" style="width:100%; padding: 20px 0;">⚠️ ' + message + '</div>';
        debugInfo.textContent = '❌ ' + message;
        debugInfo.classList.add('show');
    }
    function showEmpty() {
        carouselContainer.innerHTML = '<div class="text-muted text-center" style="width:100%; padding: 20px 0;">No playlists yet</div>';
        debugInfo.classList.remove('show');
    }

    function loadPlaylists(page) {
        if (isLoading) return;
        isLoading = true;
        if (page === 1) showLoading();
        var url = '/playlists?page=' + page + '&video_id=' + currentVideoId + '&profile=' + CURRENT_PROFILE;
        fetch(url)
            .then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.json();
            })
            .then(function (data) {
                isLoading = false;
                if (page === 1) carouselContainer.innerHTML = '';
                if (!data.playlists || data.playlists.length === 0) {
                    if (page === 1) showEmpty();
                    return;
                }
                data.playlists.forEach(function (pl) {
                    var card = document.createElement('div');
                    card.className = 'playlist-card';
                    card.dataset.playlistId = pl.id;
                    card.addEventListener('click', function (e) {
                        if (e.target.closest('button')) return;
                        window.location.href = '/playlist/' + pl.id + '?profile=' + CURRENT_PROFILE;
                    });

                    var coverDiv = document.createElement('div');
                    coverDiv.className = 'playlist-cover';
                    if (pl.cover_video) {
                        var coverVideo = pl.cover_video;
                        var ext = coverVideo.filename.split('.').pop().toLowerCase();
                        if (['mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm', 'm4v'].indexOf(ext) !== -1) {
                            var vid = document.createElement('video');
                            vid.muted = true; vid.playsInline = true; vid.preload = 'metadata';
                            var src = document.createElement('source');
                            src.src = '/video/' + coverVideo.id;
                            src.type = 'video/mp4';
                            vid.appendChild(src);
                            coverDiv.appendChild(vid);
                        } else {
                            var img = document.createElement('img');
                            img.src = '/video/' + coverVideo.id;
                            img.alt = coverVideo.filename;
                            coverDiv.appendChild(img);
                        }
                    } else {
                        var placeholder = document.createElement('div');
                        placeholder.className = 'placeholder';
                        placeholder.textContent = '📁';
                        coverDiv.appendChild(placeholder);
                    }
                    card.appendChild(coverDiv);

                    var infoDiv = document.createElement('div');
                    infoDiv.className = 'playlist-info';
                    var nameSpan = document.createElement('span');
                    nameSpan.className = 'playlist-name';
                    nameSpan.textContent = pl.name;
                    nameSpan.title = pl.name;
                    infoDiv.appendChild(nameSpan);

                    var actionsDiv = document.createElement('div');
                    actionsDiv.className = 'playlist-actions';

                    var coverBtn = document.createElement('button');
                    coverBtn.className = 'btn-cover'; coverBtn.title = 'Set cover';
                    var coverImg = document.createElement('img');
                    coverImg.src = ICON_PIC; coverImg.alt = 'Set cover';
                    coverBtn.appendChild(coverImg);
                    coverBtn.addEventListener('click', function (e) { e.stopPropagation(); openCoverModal(pl.id); });
                    actionsDiv.appendChild(coverBtn);

                    var renameBtn = document.createElement('button');
                    renameBtn.className = 'btn-rename'; renameBtn.title = 'Rename playlist';
                    var renameImg = document.createElement('img');
                    renameImg.src = ICON_PENCIL; renameImg.alt = 'Rename';
                    renameBtn.appendChild(renameImg);
                    renameBtn.addEventListener('click', function (e) { e.stopPropagation(); openRenameModal(pl.id, pl.name); });
                    actionsDiv.appendChild(renameBtn);

                    var delBtn = document.createElement('button');
                    delBtn.className = 'btn-delete'; delBtn.title = 'Delete playlist';
                    var delImg = document.createElement('img');
                    delImg.src = ICON_BIN; delImg.alt = 'Delete';
                    delBtn.appendChild(delImg);
                    delBtn.addEventListener('click', function (e) {
                        e.stopPropagation();
                        document.getElementById('deletePlaylistId').value = pl.id;
                        document.getElementById('deletePlaylistMessage').textContent = 'Are you sure you want to delete the playlist "' + pl.name + '"? This action cannot be undone.';
                        new bootstrap.Modal(document.getElementById('confirmDeleteModal')).show();
                    });
                    actionsDiv.appendChild(delBtn);

                    infoDiv.appendChild(actionsDiv);
                    card.appendChild(infoDiv);
                    carouselContainer.appendChild(card);

                    setupPlaylistNameMarquee(nameSpan);
                });
                loadPlaylistDropdown();
                setTimeout(updateNavButtons, 100);
            })
            .catch(function (err) {
                isLoading = false;
                console.error('Failed to load playlists:', err);
                if (page === 1) showError('Error: ' + err.message);
            });
    }

    function getCardWidth() {
        var card = carouselContainer.querySelector('.playlist-card');
        if (!card) return 200;
        return card.offsetWidth + 16;
    }
    function getVisibleCount() {
        var card = carouselContainer.querySelector('.playlist-card');
        if (!card) return 10;
        var containerWidth = carouselContainer.clientWidth;
        var cardWidth = card.offsetWidth + 16;
        return Math.floor(containerWidth / cardWidth);
    }
    function scrollCarousel(direction) {
        var container = carouselContainer;
        var cardWidth = getCardWidth();
        var visible = getVisibleCount();
        var scrollAmount = cardWidth * Math.max(1, visible);
        var currentScroll = container.scrollLeft;
        var targetScroll;
        if (direction === 'next') {
            targetScroll = Math.min(currentScroll + scrollAmount, container.scrollWidth - container.clientWidth);
        } else {
            targetScroll = Math.max(currentScroll - scrollAmount, 0);
        }
        container.scrollTo({ left: targetScroll, behavior: 'smooth' });
    }
    carouselPrevBtn.addEventListener('click', function () { scrollCarousel('prev'); });
    carouselNextBtn.addEventListener('click', function () { scrollCarousel('next'); });

    function updateNavButtons() {
        var container = carouselContainer;
        if (!container) return;
        var maxScroll = container.scrollWidth - container.clientWidth;
        if (maxScroll <= 0) {
            carouselPrevBtn.disabled = true;
            carouselNextBtn.disabled = true;
            carouselPrevBtn.style.opacity = '0.35';
            carouselNextBtn.style.opacity = '0.35';
            return;
        }
        var atStart = container.scrollLeft <= 1;
        var atEnd = container.scrollLeft >= maxScroll - 1;
        carouselPrevBtn.disabled = atStart;
        carouselNextBtn.disabled = atEnd;
        carouselPrevBtn.style.opacity = atStart ? '0.35' : '1';
        carouselNextBtn.style.opacity = atEnd ? '0.35' : '1';
    }
    carouselContainer.addEventListener('scroll', updateNavButtons);
    window.addEventListener('resize', updateNavButtons);

    var currentPlaylistIdForCover = null;
    var selectedCoverVideoId = null;

    function openCoverModal(playlistId) {
        currentPlaylistIdForCover = playlistId;
        selectedCoverVideoId = null;
        document.getElementById('selectPlaylistCoverBtn').disabled = true;
        var modal = new bootstrap.Modal(document.getElementById('playlistCoverModal'));
        var grid = document.getElementById('playlistCoverGrid');
        grid.innerHTML = '<div class="text-muted" style="grid-column:1/-1; padding:20px;">Loading videos...</div>';
        modal.show();
        fetch('/playlist/' + playlistId + '/videos')
            .then(function (res) { return res.json(); })
            .then(function (data) {
                if (data.videos.length === 0) {
                    grid.innerHTML = '<div class="text-muted" style="grid-column:1/-1; padding:20px;">No videos in this playlist.</div>';
                    return;
                }
                grid.innerHTML = '';
                data.videos.forEach(function (v) {
                    var item = document.createElement('div');
                    item.className = 'cover-item';
                    item.dataset.videoId = v.id;
                    var ext = v.filename.split('.').pop().toLowerCase();
                    if (['mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm', 'm4v'].indexOf(ext) !== -1) {
                        var vid = document.createElement('video');
                        vid.muted = true; vid.playsInline = true; vid.preload = 'metadata';
                        var src = document.createElement('source');
                        src.src = '/video/' + v.id; src.type = 'video/mp4';
                        vid.appendChild(src);
                        item.appendChild(vid);
                    } else {
                        var img = document.createElement('img');
                        img.src = '/video/' + v.id;
                        img.alt = v.filename;
                        item.appendChild(img);
                    }
                    var check = document.createElement('div');
                    check.className = 'check-mark';
                    check.textContent = '✓';
                    item.appendChild(check);
                    item.addEventListener('click', function () {
                        document.querySelectorAll('.cover-item').forEach(function (el) { el.classList.remove('active'); });
                        this.classList.add('active');
                        selectedCoverVideoId = v.id;
                        document.getElementById('selectPlaylistCoverBtn').disabled = false;
                    });
                    grid.appendChild(item);
                });
            })
            .catch(function (err) {
                grid.innerHTML = '<div class="text-danger" style="grid-column:1/-1; padding:20px;">Error loading videos.</div>';
                console.error(err);
            });
    }

    document.getElementById('selectPlaylistCoverBtn').addEventListener('click', function () {
        if (!selectedCoverVideoId || !currentPlaylistIdForCover) return;
        fetch('/playlist/' + currentPlaylistIdForCover + '/set_cover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ video_id: selectedCoverVideoId })
        })
            .then(function (res) { return res.json(); })
            .then(function (data) {
                if (data.success) {
                    var modal = bootstrap.Modal.getInstance(document.getElementById('playlistCoverModal'));
                    modal.hide();
                    playlistPage = 1;
                    loadPlaylists(1);
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown error'), 'Error', 'error');
                }
            })
            .catch(function (err) { VMDialog.alert('Error: ' + err, 'Error', 'error'); });
    });

    function confirmDeletePlaylist() {
        var playlistId = parseInt(document.getElementById('deletePlaylistId').value, 10);
        if (!playlistId) return;
        fetch('/playlist/' + playlistId + '/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        })
            .then(function (response) { return response.json(); })
            .then(function (data) {
                if (data.success) {
                    var modal = bootstrap.Modal.getInstance(document.getElementById('confirmDeleteModal'));
                    modal.hide();
                    playlistPage = 1;
                    loadPlaylists(1);
                    updateMobilePlaylistButtonState();
                } else {
                    VMDialog.alert('Error deleting playlist', 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('Error:', err); });
    }
    document.getElementById('confirmDeleteBtn').addEventListener('click', confirmDeletePlaylist);

    var dropdownMenu = document.getElementById('playlistDropdownMenu');

    function loadPlaylistDropdown() {
        fetch('/playlists?page=1&limit=100&video_id=' + currentVideoId + '&profile=' + CURRENT_PROFILE)
            .then(function (response) { return response.json(); })
            .then(function (data) {
                dropdownMenu.innerHTML = '';
                var addNew = document.createElement('li');
                var addNewLink = document.createElement('a');
                addNewLink.className = 'dropdown-item';
                addNewLink.href = '#';
                addNewLink.dataset.action = 'add-new';
                addNewLink.innerHTML = 'Add new <span class="add-btn">+</span>';
                addNewLink.addEventListener('click', function (e) {
                    e.preventDefault();
                    new bootstrap.Modal(document.getElementById('createPlaylistModal')).show();
                });
                addNew.appendChild(addNewLink);
                dropdownMenu.appendChild(addNew);
                if (data.playlists && data.playlists.length > 0) {
                    var divider = document.createElement('li');
                    divider.className = 'dropdown-divider';
                    dropdownMenu.appendChild(divider);
                    data.playlists.forEach(function (pl) {
                        var li = document.createElement('li');
                        var a = document.createElement('a');
                        a.className = 'dropdown-item';
                        a.href = '#';
                        a.dataset.playlistId = pl.id;
                        a.innerHTML = pl.name + ' <span class="add-btn">+</span>';
                        a.addEventListener('click', function (e) {
                            e.preventDefault();
                            addVideoToPlaylist(parseInt(this.dataset.playlistId, 10), currentVideoId);
                        });
                        li.appendChild(a);
                        dropdownMenu.appendChild(li);
                    });
                }
            })
            .catch(function (err) { console.error('Error loading dropdown:', err); });
    }

    function addVideoToPlaylist(playlistId, videoId) {
        fetch('/playlist/' + playlistId + '/add', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ video_id: videoId })
        })
            .then(function (response) { return response.json(); })
            .then(function (data) {
                if (data.success) {
                    playlistPage = 1;
                    loadPlaylists(1);
                    updateMobilePlaylistButtonState();
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown error'), 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('Error:', err); });
    }

    document.getElementById('savePlaylistBtn').addEventListener('click', function () {
        var nameInput = document.getElementById('playlistNameInput');
        var name = nameInput.value.trim();
        if (!name) { VMDialog.alert('Please enter a name', 'Notice', 'info'); return; }
        fetch('/playlist/create?profile=' + CURRENT_PROFILE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name })
        })
            .then(function (response) { return response.json(); })
            .then(function (data) {
                if (data.success) {
                    var modal = bootstrap.Modal.getInstance(document.getElementById('createPlaylistModal'));
                    modal.hide();
                    nameInput.value = '';
                    addVideoToPlaylist(data.playlist_id, currentVideoId);
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown error'), 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('Error:', err); });
    });

    document.getElementById('createPlaylistModal').addEventListener('shown.bs.modal', function () {
        document.getElementById('playlistNameInput').focus();
    });

    function openRenameModal(playlistId, currentName) {
        document.getElementById('renamePlaylistId').value = playlistId;
        document.getElementById('renamePlaylistInput').value = currentName;
        new bootstrap.Modal(document.getElementById('renamePlaylistModal')).show();
    }

    document.getElementById('renamePlaylistBtn').addEventListener('click', function () {
        var playlistId = parseInt(document.getElementById('renamePlaylistId').value, 10);
        var newName = document.getElementById('renamePlaylistInput').value.trim();
        if (!newName) { VMDialog.alert('Please enter a name', 'Notice', 'info'); return; }
        fetch('/playlist/' + playlistId + '/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: newName })
        })
            .then(function (response) { return response.json(); })
            .then(function (data) {
                if (data.success) {
                    var modal = bootstrap.Modal.getInstance(document.getElementById('renamePlaylistModal'));
                    modal.hide();
                    playlistPage = 1;
                    loadPlaylists(1);
                } else {
                    VMDialog.alert('Error: ' + (data.error || 'Unknown error'), 'Error', 'error');
                }
            })
            .catch(function (err) { console.error('Error:', err); });
    });

    /* =========================================================
       INIT
       ========================================================= */
    window.history.replaceState(
        { videoId: currentVideoId, feedIndex: currentFeedIndex },
        '',
        window.location.href
    );

    rebuildWindow(true);
    var initialEntry = slideMap.get(currentFeedIndex);
    if (initialEntry) {
        video = initialEntry.video;
        applyPlayerStateToVideo(video);
        // Preload/decode the first frame on launch so the player shows a real preview
        // instead of a browser play-stub/poster placeholder.
        primeInitialPreview(initialEntry);
    }
    syncMuteUi();
    loopActive = !!playerState.loop;
    if (loopIcon) {
        loopIcon.src = loopActive ? ICON_LOOP_ON : ICON_LOOP_OFF;
        loopIcon.alt = loopActive ? 'Loop On' : 'Loop Off';
    }

    applyMirrorState();
    loadPlaylists(1);

    if (IS_MOBILE) {
        setTimeout(function () {
            showControls();
            hideControls();
        }, 350);
    }

    /* =========================================================
       HOVER-ПРЕВЬЮ ДЛЯ РЕКОМЕНДАЦИЙ
       ========================================================= */
    (function () {
        var SEGMENTS = 3;
        var SHOW_DURATION = 2;
        var previewIntervals = new Map();

        function resetPreviewVideo(v) {
            if (previewIntervals.has(v)) {
                clearInterval(previewIntervals.get(v));
                previewIntervals.delete(v);
            }
            v.currentTime = 0;
            v.pause();
        }
        function startPreviewOnHover(v) {
            if (!v.duration || isNaN(v.duration) || v.duration === Infinity) {
                v.addEventListener('loadedmetadata', function onMeta() {
                    v.removeEventListener('loadedmetadata', onMeta);
                    startPreviewOnHover(v);
                }, { once: true });
                return;
            }
            var duration = v.duration;
            if (duration < 0.5) { v.loop = true; v.play().catch(function () {}); return; }
            var segmentDuration = duration / SEGMENTS;
            var startPoints = [];
            for (var i = 0; i < SEGMENTS; i++) startPoints.push(i * segmentDuration);
            var currentSegment = 0;
            function switchToNextSegment() {
                currentSegment = (currentSegment + 1) % SEGMENTS;
                var newTime = startPoints[currentSegment];
                if (newTime >= duration) newTime = duration - 0.1;
                v.currentTime = newTime;
                if (v.paused) v.play().catch(function () {});
            }
            v.currentTime = startPoints[0];
            v.play().catch(function () {});
            var intervalId = setInterval(switchToNextSegment, SHOW_DURATION * 1000);
            previewIntervals.set(v, intervalId);
        }

        document.querySelectorAll('.recommendation-card-wrapper').forEach(function (wrapperEl) {
            var v = wrapperEl.querySelector('video');
            if (!v) return;
            wrapperEl.addEventListener('mouseenter', function () {
                if (previewIntervals.has(v)) {
                    clearInterval(previewIntervals.get(v));
                    previewIntervals.delete(v);
                }
                startPreviewOnHover(v);
            });
            wrapperEl.addEventListener('mouseleave', function () {
                resetPreviewVideo(v);
            });
        });
        document.querySelectorAll('.recommendation-card-wrapper video').forEach(function (v) {
            if (v.readyState >= 1) { v.currentTime = 0; v.pause(); }
            else v.addEventListener('loadedmetadata', function () { v.currentTime = 0; v.pause(); });
        });
    })();

})();