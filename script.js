document.addEventListener('DOMContentLoaded', () => {
    const imageGrid = document.getElementById('image-grid');
    if (!imageGrid) return; // not on the gallery page

    const images = window.PORTRA_IMAGES || [];

    // ─── Elements ────────────────────────────────────────────────────
    const filterButtons = document.querySelectorAll('.filter-btn');
    const sortToggle = document.getElementById('sort-toggle');
    const sortArrow = document.getElementById('sort-arrow');
    const preloadToggle = document.getElementById('preload-toggle');
    const preloadState = document.getElementById('preload-state');
    const emptyState = document.getElementById('empty-state');

    const modal = document.getElementById('modal');
    const modalImage = document.getElementById('modal-image');
    const modalStage = document.querySelector('.modal-stage');
    const modalClose = document.querySelector('.modal-close');
    const modalPrev = document.querySelector('.modal-nav-prev');
    const modalNext = document.querySelector('.modal-nav-next');
    const spinner = document.getElementById('spinner');

    // ─── Cloudinary URLs ─────────────────────────────────────────────
    const CLOUDINARY_BASE = 'https://res.cloudinary.com/dyy8mqxwi/image/upload/';
    const THUMB_TRANSFORM = 'w_800,q_auto,f_auto';
    const PREVIEW_TRANSFORM = 'c_limit,w_2600,q_auto:best,f_auto';

    // ─── State ───────────────────────────────────────────────────────
    let currentFilter = 'all';
    let isReversed = true; // default Z→A like the original
    let currentList = []; // cached current sorted list
    let modalIndex = -1;
    let currentModalFilename = '';
    let displaySourceFilename = '';
    let displayLoader = null;
    let displayLoadTimer = null;
    let isZoomed = false;
    let galleryScrollY = 0;
    let viewportFrame = 0;

    // ─── Prefetch state ──────────────────────────────────────────────
    const PREFETCH_CACHE_CAP = 60;       // max distinct URLs we've kicked off
    const NEAR_DEPTH = 4;                // ±4 on open / casual nav
    const RUN_DEPTH = 8;                 // forward depth once a direction is "confident"
    const CONFIDENT_AFTER = 2;           // 2 same-direction moves in a row
    const prefetched = new Set();        // filenames we've already triggered
    const navHistory = [];               // recent directions, e.g. ['next', 'next']
    let preloadEnabled = localStorage.getItem('portra:preload') !== 'off'; // default on

    // ─── Debug HUD state (only active when enabled) ─────────────────
    // We prefetch via <img>/Image() so requests use the same Accept/header
    // behavior as real image loads.
    // Image() doesn't expose Content-Length, so we sample a handful of files
    // with HEAD-style fetches up front and use the running average as the
    // per-entry estimate in the cache-size readout.
    let avgBytes = 900_000;              // initial guess (~w_2600 preview)
    const sampledSizes = [];             // running samples to refine avgBytes
    const debugStats = {
        hits: 0,          // modal images that were already prefetched
        misses: 0,        // modal images that hadn't been prefetched
        evicted: 0,       // entries dropped due to cache cap
        lastAction: '—'   // human-readable status of last open/nav
    };

    function cloudinaryUrl(transform, filename) {
        return `${CLOUDINARY_BASE}${transform}/${filename}`;
    }

    function thumbSrc(filename) {
        return cloudinaryUrl(THUMB_TRANSFORM, filename);
    }

    function modalSrc(filename) {
        return `${CLOUDINARY_BASE}${filename}`;
    }

    function previewSrc(filename) {
        return cloudinaryUrl(PREVIEW_TRANSFORM, filename);
    }

    function zoomSrc(filename) {
        return modalSrc(filename);
    }

    function sampleAverageSize(filename) {
        if (sampledSizes.length >= 5) return; // don't keep sampling forever
        fetch(previewSrc(filename), { method: 'HEAD', credentials: 'omit' })
            .then(r => {
                const len = parseInt(r.headers.get('content-length') || '0', 10);
                if (len > 0) {
                    sampledSizes.push(len);
                    avgBytes = sampledSizes.reduce((a, b) => a + b, 0) / sampledSizes.length;
                    renderDebug();
                }
            })
            .catch(() => {});
    }

    // ─── Image data ──────────────────────────────────────────────────

    // ─── Helpers ─────────────────────────────────────────────────────
    function captionFor(filename) {
        return filename.replace(/\.[^.]+$/, '');
    }

    function getSorted(list) {
        const sorted = [...list];
        if (isReversed) {
            sorted.sort((a, b) => b.filename.localeCompare(a.filename));
        }
        return sorted;
    }

    function applyFilters() {
        return images.filter(img =>
            currentFilter === 'all' || img.categories.includes(currentFilter)
        );
    }

    // ─── Render ──────────────────────────────────────────────────────
    function render() {
        currentList = getSorted(applyFilters());
        imageGrid.innerHTML = '';
        emptyState.hidden = currentList.length !== 0;

        const frag = document.createDocumentFragment();
        currentList.forEach((imgData, index) => {
            const item = document.createElement('div');
            item.className = 'grid-item';
            item.dataset.index = String(index);

            const wrap = document.createElement('div');
            wrap.className = 'grid-item-image';

            const img = document.createElement('img');
            img.src = thumbSrc(imgData.filename);
            img.alt = captionFor(imgData.filename);
            img.loading = 'lazy';
            img.decoding = 'async';
            img.addEventListener('load', () => img.classList.add('loaded'), { once: true });

            wrap.appendChild(img);
            item.appendChild(wrap);
            item.addEventListener('click', () => openModal(index));
            // Warm the cache before the click lands: when the user hovers or
            // taps a tile, kick off high-priority fetches for that image and
            // its immediate neighbors. By the time the modal opens, the main
            // image and its ±1 are usually already in flight or cached.
            const warm = () => warmupAroundIndex(index);
            item.addEventListener('mouseenter', warm);
            item.addEventListener('touchstart', warm, { passive: true });
            frag.appendChild(item);
        });

        imageGrid.appendChild(frag);
    }

    // ─── Prefetch ────────────────────────────────────────────────────
    function prefetch(filename, priority = 'auto') {
        if (!preloadEnabled) return;
        if (!filename || prefetched.has(filename)) return;
        if (prefetched.size >= PREFETCH_CACHE_CAP) {
            const oldest = prefetched.values().next().value;
            prefetched.delete(oldest);
            debugStats.evicted++;
        }
        prefetched.add(filename);

        // Use Image() so Cloudinary sees a real image request. fetch() in
        // CORS mode sends Accept: */*, which can create a separate cache entry.
        const img = new Image();
        if (priority !== 'auto' && 'fetchPriority' in img) {
            img.fetchPriority = priority;
        }
        img.src = previewSrc(filename);

        // Opportunistically refine the byte-size estimate via cheap HEAD pings
        // on the first few prefetches. The HUD shows estimated cache usage.
        if (sampledSizes.length < 5) sampleAverageSize(filename);
    }

    function prefetchAround(index, back, forward) {
        if (currentList.length === 0) return;
        for (let i = 1; i <= back; i++) {
            const idx = (index - i + currentList.length) % currentList.length;
            prefetch(currentList[idx]?.filename, 'low');
        }
        for (let i = 1; i <= forward; i++) {
            const idx = (index + i) % currentList.length;
            prefetch(currentList[idx]?.filename, 'low');
        }
    }

    // Pre-click warmup: triggered on hover / touchstart over a grid tile.
    // Prioritize the target image while warming its immediate neighbors.
    function warmupAroundIndex(index) {
        if (currentList.length === 0) return;
        prefetch(currentList[index]?.filename, 'high');
        const next = (index + 1) % currentList.length;
        const prev = (index - 1 + currentList.length) % currentList.length;
        prefetch(currentList[next]?.filename, 'low');
        prefetch(currentList[prev]?.filename, 'low');
    }

    function syncHashToCurrent() {
        const data = currentList[modalIndex];
        if (!data) return;
        const newHash = '#' + encodeURIComponent(data.filename);
        if (location.hash !== newHash) {
            history.replaceState(null, '', location.pathname + newHash);
        }
    }

    // ─── Modal ───────────────────────────────────────────────────────
    function openModal(index) {
        if (!modal.classList.contains('show')) {
            galleryScrollY = window.scrollY;
            document.body.style.setProperty('--gallery-scroll-top', `-${galleryScrollY}px`);
            document.body.classList.add('viewer-open');
        }
        modalIndex = index;
        navHistory.length = 0; // reset direction confidence on fresh open
        showModalImage();
        modal.classList.add('show');
        modal.setAttribute('aria-hidden', 'false');
        syncViewerViewport();
        scheduleViewportSync();
        syncHashToCurrent();
        prefetchAround(modalIndex, NEAR_DEPTH, NEAR_DEPTH);
    }

    function syncViewerViewport() {
        if (!modal.classList.contains('show')) return;
        const viewport = window.visualViewport;
        modal.style.setProperty('--viewer-top', `${viewport?.offsetTop || 0}px`);
        modal.style.setProperty('--viewer-left', `${viewport?.offsetLeft || 0}px`);
        modal.style.setProperty('--viewer-width', `${viewport?.width || window.innerWidth}px`);
        modal.style.setProperty('--viewer-height', `${viewport?.height || window.innerHeight}px`);
        clampZoomPosition();
        applyZoom();
    }

    function scheduleViewportSync() {
        if (!modal.classList.contains('show') || viewportFrame) return;
        viewportFrame = requestAnimationFrame(() => {
            viewportFrame = 0;
            syncViewerViewport();
        });
    }

    window.addEventListener('resize', scheduleViewportSync);
    window.visualViewport?.addEventListener('resize', scheduleViewportSync);
    window.visualViewport?.addEventListener('scroll', scheduleViewportSync);

    function showModalImage() {
        const data = currentList[modalIndex];
        if (!data) return;
        if (prefetched.has(data.filename)) debugStats.hits++;
        else debugStats.misses++;
        renderDebug();
        resetZoom();
        cancelDisplayLoad();
        currentModalFilename = data.filename;

        spinner.hidden = true;
        modalImage.onload = () => {
            // Let the preview paint before starting the much larger original.
            displayLoadTimer = setTimeout(() => loadDisplaySource(data.filename), 150);
        };
        modalImage.onerror = () => loadDisplaySource(data.filename, 'high');
        modalImage.removeAttribute('sizes');
        modalImage.removeAttribute('srcset');
        modalImage.src = previewSrc(data.filename);
        modalImage.alt = captionFor(data.filename);
        modalImage.style.opacity = '1';
    }

    function cancelDisplayLoad() {
        clearTimeout(displayLoadTimer);
        displayLoadTimer = null;
        if (displayLoader) {
            displayLoader.onload = null;
            displayLoader.onerror = null;
            displayLoader.removeAttribute('src');
        }
        displayLoader = null;
        displaySourceFilename = '';
    }

    function loadDisplaySource(filename, priority = 'low') {
        if (!filename || currentModalFilename !== filename) return;
        clearTimeout(displayLoadTimer);
        if (displaySourceFilename === filename) {
            if (priority === 'high' && displayLoader) displayLoader.fetchPriority = 'high';
            return;
        }
        displaySourceFilename = filename;

        const sharp = new Image();
        const fullSource = modalSrc(filename);
        displayLoader = sharp;
        sharp.decoding = 'async';
        if ('fetchPriority' in sharp) {
            sharp.fetchPriority = priority;
        }
        sharp.onload = async () => {
            try {
                await sharp.decode();
            } catch {
                if (displayLoader === sharp) {
                    displaySourceFilename = '';
                    displayLoader = null;
                }
                return;
            }
            if (currentModalFilename !== filename || displayLoader !== sharp) return;
            if (modalImage.src === zoomSrc(filename) || modalImage.currentSrc === zoomSrc(filename)) return;

            modalImage.onload = null;
            modalImage.onerror = null;
            modalImage.removeAttribute('sizes');
            modalImage.removeAttribute('srcset');
            modalImage.src = fullSource;
        };
        sharp.onerror = () => {
            if (displayLoader !== sharp) return;
            displaySourceFilename = '';
            displayLoader = null;
        };
        sharp.src = fullSource;
    }

    function closeModal() {
        currentModalFilename = '';
        cancelDisplayLoad();
        modalImage.onload = null;
        modalImage.onerror = null;
        modal.classList.remove('show');
        modal.setAttribute('aria-hidden', 'true');
        cancelAnimationFrame(viewportFrame);
        viewportFrame = 0;
        document.body.classList.remove('viewer-open');
        document.body.style.removeProperty('--gallery-scroll-top');
        window.scrollTo(0, galleryScrollY);
        resetZoom();
        if (location.hash) {
            history.replaceState(null, '', location.pathname);
        }
    }

    function navigate(dir) {
        if (currentList.length === 0) return;
        if (dir === 'next') {
            modalIndex = (modalIndex + 1) % currentList.length;
        } else {
            modalIndex = (modalIndex - 1 + currentList.length) % currentList.length;
        }
        showModalImage();
        syncHashToCurrent();

        navHistory.push(dir);
        if (navHistory.length > CONFIDENT_AFTER) navHistory.shift();
        const confident = navHistory.length >= CONFIDENT_AFTER
            && navHistory.every(d => d === dir);
        if (confident) {
            const fwd = dir === 'next' ? RUN_DEPTH : NEAR_DEPTH;
            const back = dir === 'prev' ? RUN_DEPTH : NEAR_DEPTH;
            prefetchAround(modalIndex, back, fwd);
            debugStats.lastAction = `${dir} (confident, ±${back}/${fwd})`;
        } else {
            prefetchAround(modalIndex, NEAR_DEPTH, NEAR_DEPTH);
            debugStats.lastAction = `${dir} (casual, ±${NEAR_DEPTH})`;
        }
        renderDebug();
    }

    // ─── Event listeners ─────────────────────────────────────────────
    filterButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            filterButtons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentFilter = btn.dataset.filter;
            render();
        });
    });

    if (sortToggle) {
        sortToggle.addEventListener('click', () => {
            isReversed = !isReversed;
            sortArrow.textContent = isReversed ? '↓' : '↑';
            render();
        });
    }

    function applyPreloadState() {
        if (!preloadToggle) return;
        preloadToggle.classList.toggle('active', preloadEnabled);
        preloadToggle.setAttribute('aria-pressed', preloadEnabled ? 'true' : 'false');
        if (preloadState) preloadState.innerHTML = '&nbsp;' + (preloadEnabled ? 'on' : 'off');
    }
    if (preloadToggle) {
        applyPreloadState();
        preloadToggle.addEventListener('click', () => {
            preloadEnabled = !preloadEnabled;
            localStorage.setItem('portra:preload', preloadEnabled ? 'on' : 'off');
            applyPreloadState();
            if (preloadEnabled) {
                // Catch up on the current modal context if the user just turned it on
                if (modal.classList.contains('show') && modalIndex >= 0) {
                    prefetchAround(modalIndex, NEAR_DEPTH, NEAR_DEPTH);
                }
            }
        });
    }

    modalClose.addEventListener('click', closeModal);
    modalPrev.addEventListener('click', (e) => { e.stopPropagation(); navigate('prev'); });
    modalNext.addEventListener('click', (e) => { e.stopPropagation(); navigate('next'); });

    modal.addEventListener('click', (e) => {
        if (Date.now() < suppressClickUntil) return;
        if (e.target === modal || e.target.classList.contains('modal-stage')) {
            closeModal();
        }
    });

    // ─── Modal zoom ──────────────────────────────────────────────────
    const MIN_ZOOM = 1;
    const MAX_ZOOM = 4;
    const DOUBLE_TAP_ZOOM = 2.25;
    const zoom = { scale: 1, x: 0, y: 0 };
    let panStart = null;
    let pinchStart = null;
    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let suppressClickUntil = 0;
    let suppressSwipeUntil = 0;
    let imageTouch = null;

    function clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    }

    function distance(a, b) {
        return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }

    function midpoint(a, b) {
        return {
            x: (a.clientX + b.clientX) / 2,
            y: (a.clientY + b.clientY) / 2
        };
    }

    function baseImageGeometry() {
        // Measure the untransformed stage so an in-progress animation cannot
        // change the coordinate system used by the next touch event.
        const rect = modalStage.getBoundingClientRect();
        const fit = modalImage.naturalWidth && modalImage.naturalHeight
            ? Math.min(rect.width / modalImage.naturalWidth,
                rect.height / modalImage.naturalHeight)
            : 0;
        return {
            width: modalImage.naturalWidth * fit,
            height: modalImage.naturalHeight * fit,
            centerX: rect.left + rect.width / 2,
            centerY: rect.top + rect.height / 2
        };
    }

    function isOnPhoto(x, y) {
        const rect = modalImage.getBoundingClientRect();
        if (!modalImage.naturalWidth || !modalImage.naturalHeight) return false;
        const fit = Math.min(rect.width / modalImage.naturalWidth, rect.height / modalImage.naturalHeight);
        return Math.abs(x - rect.left - rect.width / 2) <= modalImage.naturalWidth * fit / 2
            && Math.abs(y - rect.top - rect.height / 2) <= modalImage.naturalHeight * fit / 2;
    }

    function clampZoomPosition(base = baseImageGeometry()) {
        const stageRect = modalStage.getBoundingClientRect();
        const maxX = Math.max(0, (base.width * zoom.scale - stageRect.width) / 2);
        const maxY = Math.max(0, (base.height * zoom.scale - stageRect.height) / 2);
        zoom.x = clamp(zoom.x, -maxX, maxX);
        zoom.y = clamp(zoom.y, -maxY, maxY);
        if (zoom.scale <= MIN_ZOOM + 0.001) {
            zoom.scale = MIN_ZOOM;
            zoom.x = 0;
            zoom.y = 0;
        }
        isZoomed = zoom.scale > MIN_ZOOM + 0.01;
    }

    function applyZoom({ animate = false } = {}) {
        modalImage.style.transition = animate
            ? 'opacity 0.25s ease, transform 0.22s ease'
            : 'opacity 0.25s ease';
        modalImage.style.transform = isZoomed
            ? `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`
            : 'none';
        modalImage.style.cursor = isZoomed ? 'zoom-out' : 'zoom-in';
        modal.classList.toggle('is-zoomed', isZoomed);
    }

    function resetZoom({ animate = false } = {}) {
        zoom.scale = MIN_ZOOM;
        zoom.x = 0;
        zoom.y = 0;
        isZoomed = false;
        panStart = null;
        pinchStart = null;
        imageTouch = null;
        lastTapTime = 0;
        applyZoom({ animate });
    }

    function zoomTo(nextScale, focalX, focalY, { animate = false } = {}) {
        const oldScale = zoom.scale;
        const base = baseImageGeometry();
        const scale = clamp(nextScale, MIN_ZOOM, MAX_ZOOM);
        if (scale <= MIN_ZOOM + 0.01) {
            resetZoom({ animate });
            return;
        }

        ensureZoomSource();
        const imageX = (focalX - base.centerX - zoom.x) / oldScale;
        const imageY = (focalY - base.centerY - zoom.y) / oldScale;
        zoom.scale = scale;
        zoom.x = focalX - base.centerX - imageX * scale;
        zoom.y = focalY - base.centerY - imageY * scale;
        clampZoomPosition(base);
        applyZoom({ animate });
    }

    function ensureZoomSource() {
        const data = currentList[modalIndex];
        if (data) loadDisplaySource(data.filename, 'high');
    }

    function doubleTapScale() {
        const base = baseImageGeometry();
        if (!base.width || !base.height) return DOUBLE_TAP_ZOOM;
        const stageRect = modalStage.getBoundingClientRect();
        return clamp(Math.max(DOUBLE_TAP_ZOOM,
            stageRect.width / base.width, stageRect.height / base.height), MIN_ZOOM, MAX_ZOOM);
    }

    function panBy(deltaX, deltaY) {
        zoom.x += deltaX;
        zoom.y += deltaY;
        clampZoomPosition();
        applyZoom();
    }

    modalImage.addEventListener('click', (event) => {
        event.stopPropagation();
        if (Date.now() < suppressClickUntil) return;
        if (!isOnPhoto(event.clientX, event.clientY)) {
            closeModal();
            return;
        }
        if (isZoomed) {
            resetZoom({ animate: true });
        } else {
            zoomTo(doubleTapScale(), event.clientX, event.clientY, { animate: true });
        }
    });

    modalStage.addEventListener('touchstart', (event) => {
        if (event.touches.length === 1) {
            const touch = event.touches[0];
            imageTouch = {
                x: touch.clientX, y: touch.clientY, time: Date.now(),
                inside: isOnPhoto(touch.clientX, touch.clientY), moved: false
            };
        }
        if (event.touches.length === 2) {
            const base = baseImageGeometry();
            if (!base.width || !base.height) return;
            const center = midpoint(event.touches[0], event.touches[1]);
            event.preventDefault();
            imageTouch ||= { x: center.x, y: center.y, time: Date.now() };
            imageTouch.inside = true;
            imageTouch.moved = true;
            pinchStart = {
                distance: Math.max(1, distance(event.touches[0], event.touches[1])),
                scale: zoom.scale,
                imageX: (center.x - base.centerX - zoom.x) / (base.width * zoom.scale),
                imageY: (center.y - base.centerY - zoom.y) / (base.height * zoom.scale)
            };
            panStart = null;
            lastTapTime = 0;
            suppressClickUntil = Date.now() + 500;
            suppressSwipeUntil = Date.now() + 500;
            return;
        }

        if (!imageTouch?.inside && !isZoomed) return;
        if (event.touches.length === 1 && isZoomed) {
            const touch = event.touches[0];
            panStart = { x: touch.clientX, y: touch.clientY };
            suppressClickUntil = Date.now() + 250;
        }
    }, { passive: false });

    modalStage.addEventListener('touchmove', (event) => {
        if (imageTouch && event.touches.length) {
            const touch = event.touches[0];
            if (Math.hypot(touch.clientX - imageTouch.x, touch.clientY - imageTouch.y) > 12) {
                imageTouch.moved = true;
                lastTapTime = 0;
            }
        }
        if (!imageTouch?.inside && !isZoomed) return;
        if (event.touches.length === 2 && pinchStart) {
            event.preventDefault();
            const center = midpoint(event.touches[0], event.touches[1]);
            const ratio = distance(event.touches[0], event.touches[1]) / pinchStart.distance;
            const base = baseImageGeometry();
            zoom.scale = clamp(pinchStart.scale * ratio, MIN_ZOOM, MAX_ZOOM);
            zoom.x = center.x - base.centerX - pinchStart.imageX * base.width * zoom.scale;
            zoom.y = center.y - base.centerY - pinchStart.imageY * base.height * zoom.scale;
            if (zoom.scale > MIN_ZOOM + 0.01) ensureZoomSource();
            clampZoomPosition(base);
            applyZoom();
            suppressClickUntil = Date.now() + 500;
            suppressSwipeUntil = Date.now() + 500;
            return;
        }

        if (event.touches.length === 1 && isZoomed && panStart) {
            event.preventDefault();
            const touch = event.touches[0];
            panBy(touch.clientX - panStart.x, touch.clientY - panStart.y);
            panStart = { x: touch.clientX, y: touch.clientY };
            suppressClickUntil = Date.now() + 350;
            suppressSwipeUntil = Date.now() + 350;
        }
    }, { passive: false });

    modalStage.addEventListener('touchend', (event) => {
        if (!imageTouch) return;
        const endedTouch = event.changedTouches[0];
        const isTap = !imageTouch.moved && event.touches.length === 0
            && Date.now() - imageTouch.time < 350 && endedTouch
            && Math.hypot(endedTouch.clientX - imageTouch.x, endedTouch.clientY - imageTouch.y) < 12;
        if (!imageTouch.inside && isTap) {
            if (event.touches.length === 0) imageTouch = null;
            event.preventDefault();
            closeModal();
            suppressClickUntil = Date.now() + 500;
            return;
        }
        if (event.touches.length < 2) {
            pinchStart = null;
        }
        if (event.touches.length === 1 && isZoomed) {
            const touch = event.touches[0];
            panStart = { x: touch.clientX, y: touch.clientY };
        } else {
            panStart = null;
        }

        if (event.touches.length === 0) {
            imageTouch = null;
            suppressClickUntil = Date.now() + 350;
        }
        if (isTap && event.changedTouches.length === 1) {
            event.preventDefault();
            const touch = event.changedTouches[0];
            const now = Date.now();
            suppressClickUntil = now + 350;
            const closeToLastTap = Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 35;
            if (now - lastTapTime < 280 && closeToLastTap) {
                event.preventDefault();
                if (isZoomed) {
                    resetZoom({ animate: true });
                } else {
                    zoomTo(doubleTapScale(), touch.clientX, touch.clientY, { animate: true });
                }
                suppressClickUntil = now + 500;
                suppressSwipeUntil = now + 350;
                lastTapTime = 0;
            } else {
                lastTapTime = now;
                lastTapX = touch.clientX;
                lastTapY = touch.clientY;
            }
        }
    }, { passive: false });

    modalStage.addEventListener('touchcancel', () => {
        imageTouch = null;
        panStart = null;
        pinchStart = null;
        lastTapTime = 0;
        suppressClickUntil = Date.now() + 500;
        suppressSwipeUntil = Date.now() + 500;
    });

    // ─── Keyboard ─────────────────────────────────────────────────────
    document.addEventListener('keydown', (e) => {
        if (!modal.classList.contains('show')) return;
        if (e.key === 'Escape') closeModal();
        if (e.key === 'ArrowRight') navigate('next');
        if (e.key === 'ArrowLeft') navigate('prev');
    });

    // Keep Safari's page zoom from competing with the photo gesture.
    modal.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
    modal.addEventListener('gesturechange', (e) => e.preventDefault(), { passive: false });

    // ─── Swipe to navigate (when not zoomed) ─────────────────────────
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeStartTime = 0;
    modal.addEventListener('touchstart', (e) => {
        swipeStartTime = 0;
        if (Date.now() < suppressSwipeUntil || isZoomed || e.touches.length > 1) return;
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
        swipeStartTime = Date.now();
    }, { passive: true });

    modal.addEventListener('touchend', (e) => {
        if (!swipeStartTime || Date.now() < suppressSwipeUntil || isZoomed || e.touches.length) return;
        const dx = e.changedTouches[0].clientX - swipeStartX;
        const dy = e.changedTouches[0].clientY - swipeStartY;
        const dt = Date.now() - swipeStartTime;
        swipeStartTime = 0;
        if (dt < 600 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
            navigate(dx < 0 ? 'next' : 'prev');
            suppressClickUntil = Date.now() + 500;
        }
    }, { passive: true });

    // ─── Debug HUD ───────────────────────────────────────────────────
    let debugEl = null;
    function isDebugOn() {
        return debugEl !== null;
    }
    function installDebug() {
        if (debugEl) return;
        debugEl = document.createElement('div');
        debugEl.id = 'prefetch-debug';
        debugEl.style.cssText = [
            'position:fixed','bottom:12px','right:12px','z-index:9999',
            'font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace',
            'background:rgba(0,0,0,0.82)','color:#fff','padding:10px 12px',
            'border-radius:6px','pointer-events:none','white-space:pre',
            'max-width:280px'
        ].join(';');
        document.body.appendChild(debugEl);
        renderDebug();
    }
    function uninstallDebug() {
        if (!debugEl) return;
        debugEl.remove();
        debugEl = null;
    }
    function formatBytes(n) {
        if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
        return n + ' B';
    }

    function renderDebug() {
        if (!debugEl) return;
        const total = debugStats.hits + debugStats.misses;
        const hitRate = total ? Math.round((debugStats.hits / total) * 100) : 0;
        const last = navHistory.length ? navHistory.join('→') : '—';
        const confident = navHistory.length >= CONFIDENT_AFTER
            && navHistory.every(d => d === navHistory[0]);
        const recent = Array.from(prefetched).slice(-6).map(s => s.replace(/\.[^.]+$/, ''));
        const estBytes = Math.round(prefetched.size * avgBytes);
        const sampledNote = sampledSizes.length
            ? `~${formatBytes(Math.round(avgBytes))}/img (${sampledSizes.length} sample${sampledSizes.length > 1 ? 's' : ''})`
            : `~${formatBytes(Math.round(avgBytes))}/img (estimate)`;
        debugEl.textContent = [
            `prefetch  ${prefetched.size}/${PREFETCH_CACHE_CAP}  evicted ${debugStats.evicted}`,
            `cache     ~${formatBytes(estBytes)}  (${sampledNote})`,
            `hit rate  ${debugStats.hits}/${total}  (${hitRate}%)`,
            `direction ${last}${confident ? '  ✓confident' : ''}`,
            `last      ${debugStats.lastAction}`,
            `preload   ${preloadEnabled ? 'on' : 'off'}`,
            `recent    ${recent.join(', ')}`
        ].join('\n');
    }
    function maybeEnableDebug() {
        const params = new URLSearchParams(location.search);
        if (params.has('debug') && params.get('debug') !== '0') installDebug();
    }
    document.addEventListener('keydown', (e) => {
        // Shift+? (i.e. '?') toggles HUD
        if (e.key === '?') {
            if (isDebugOn()) uninstallDebug(); else installDebug();
        }
    });
    maybeEnableDebug();

    // ─── Initial render ──────────────────────────────────────────────
    render();
    openModalFromHash();

    function openModalFromHash() {
        if (!location.hash) return;
        const target = decodeURIComponent(location.hash.slice(1));
        const idx = currentList.findIndex(img => img.filename === target);
        if (idx !== -1) openModal(idx);
    }
});
