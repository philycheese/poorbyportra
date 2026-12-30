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
    const adjacentSlides = [-1, 1].map(direction => {
        const element = document.createElement('div');
        element.className = 'modal-adjacent';
        element.dataset.direction = direction < 0 ? 'prev' : 'next';
        element.setAttribute('aria-hidden', 'true');
        element.hidden = true;
        const image = document.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        element.appendChild(image);
        modalStage.appendChild(element);
        return { direction, element, image, filename: '', generation: 0, promoted: false };
    });

    // ─── Cloudinary URLs ─────────────────────────────────────────────
    const CLOUDINARY_BASE = 'https://res.cloudinary.com/dyy8mqxwi/image/upload/';
    const THUMB_TRANSFORM = 'w_800,q_auto,f_auto';

    // ─── State ───────────────────────────────────────────────────────
    let currentFilter = 'all';
    let isReversed = true; // default Z→A like the original
    let currentList = []; // cached current sorted list
    let modalIndex = -1;
    let currentModalFilename = '';
    let displaySourceFilename = '';
    let displayLoader = null;
    let nearbyLoadTimer = null;
    let previewGeneration = 0;
    let isZoomed = false;
    let galleryScrollY = 0;
    let viewportFrame = 0;

    // ─── Prefetch state ──────────────────────────────────────────────
    const PREFETCH_CACHE_CAP = 12;
    const NEAR_DEPTH = 1;
    const RUN_DEPTH = 2;
    const CONFIDENT_AFTER = 2;           // 2 same-direction moves in a row
    const prefetched = new Set();        // filenames we've already triggered
    const previewCache = new Map();
    const thumbnails = new Map();
    const navHistory = [];               // recent directions, e.g. ['next', 'next']
    let preloadEnabled = localStorage.getItem('portra:preload') !== 'off'; // default on

    // ─── Debug HUD state (only active when enabled) ─────────────────
    // We prefetch via <img>/Image() so requests use the same Accept/header
    // behavior as real image loads.
    // Image() doesn't expose Content-Length, so we sample a handful of files
    // with HEAD-style fetches up front and use the running average as the
    // per-entry estimate in the cache-size readout.
    let avgBytes = 300_000;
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
        const pixelRatio = window.devicePixelRatio || 1;
        const fittedWidth = Math.min(window.innerWidth, window.innerHeight * 1.5) * pixelRatio;
        const width = fittedWidth <= 1600 ? 1600 : fittedWidth <= 2400 ? 2400 : 3200;
        return cloudinaryUrl(`c_limit,w_${width},q_auto:good,f_auto`, filename);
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
        thumbnails.clear();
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
            thumbnails.set(imgData.filename, img);

            wrap.appendChild(img);
            item.appendChild(wrap);
            item.addEventListener('click', () => openModal(index));
            if (window.matchMedia('(hover: hover)').matches) {
                item.addEventListener('mouseenter', () => prefetch(imgData.filename, 'high'));
            }
            frag.appendChild(item);
        });

        imageGrid.appendChild(frag);
    }

    // ─── Prefetch ────────────────────────────────────────────────────
    function previewLoader(filename, priority = 'low') {
        const src = previewSrc(filename);
        let loader = previewCache.get(src);
        if (loader) {
            if (priority === 'high') loader.fetchPriority = 'high';
            return loader;
        }
        loader = new Image();
        loader.decoding = 'async';
        loader.fetchPriority = priority;
        loader.addEventListener('error', () => {
            if (previewCache.get(src) === loader) previewCache.delete(src);
            prefetched.delete(filename);
        }, { once: true });
        previewCache.set(src, loader);
        while (previewCache.size > PREFETCH_CACHE_CAP) {
            const [oldSrc, oldLoader] = previewCache.entries().next().value;
            previewCache.delete(oldSrc);
            if (!oldLoader.complete) oldLoader.removeAttribute('src');
        }
        loader.src = src;
        return loader;
    }

    function cancelPendingPreviews(keepFilename = '') {
        for (const [src, loader] of previewCache) {
            if (!loader.complete && !src.endsWith('/' + keepFilename)) {
                loader.removeAttribute('src');
                previewCache.delete(src);
                prefetched.delete(src.slice(src.lastIndexOf('/') + 1));
            }
        }
    }

    function prefetch(filename, priority = 'auto') {
        if (!preloadEnabled) return;
        if (!filename) return;
        if (prefetched.size >= PREFETCH_CACHE_CAP) {
            const oldest = prefetched.values().next().value;
            prefetched.delete(oldest);
            debugStats.evicted++;
        }
        prefetched.add(filename);

        previewLoader(filename, priority);
        if (isDebugOn() && sampledSizes.length < 5) sampleAverageSize(filename);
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

    function scheduleNearbyPreviews() {
        clearTimeout(nearbyLoadTimer);
        if (!preloadEnabled) return;
        nearbyLoadTimer = setTimeout(() => {
            if (!modal.classList.contains('show')) return;
            const confident = navHistory.length >= CONFIDENT_AFTER
                && navHistory.every(dir => dir === navHistory[0]);
            const direction = confident ? navHistory[0] : '';
            prefetchAround(modalIndex, direction === 'prev' ? RUN_DEPTH : NEAR_DEPTH,
                direction === 'next' ? RUN_DEPTH : NEAR_DEPTH);
        }, 200);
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
    }

    function syncViewerViewport() {
        if (!modal.classList.contains('show')) return;
        if (slideAnimation) finishSlideAnimation();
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

    function showModalImage(sourceHint = '') {
        const data = currentList[modalIndex];
        if (!data) return;
        if (prefetched.has(data.filename)) debugStats.hits++;
        else debugStats.misses++;
        renderDebug();
        resetZoom();
        cancelDisplayLoad();
        clearTimeout(nearbyLoadTimer);
        const generation = ++previewGeneration;
        currentModalFilename = data.filename;
        cancelPendingPreviews(data.filename);

        spinner.hidden = true;
        modalImage.onload = null;
        modalImage.onerror = null;
        modalImage.removeAttribute('sizes');
        modalImage.removeAttribute('srcset');
        const loader = previewLoader(data.filename, 'high');
        const thumbnail = thumbnails.get(data.filename);
        const showPreview = () => {
            if (previewGeneration !== generation || currentModalFilename !== data.filename) return;
            if (modalImage.src !== zoomSrc(data.filename)) modalImage.src = loader.src;
            scheduleNearbyPreviews();
        };
        if (loader.complete && loader.naturalWidth) {
            showPreview();
        } else {
            modalImage.src = sourceHint || (thumbnail?.complete && thumbnail.naturalWidth ? thumbnail.currentSrc : loader.src);
            loader.addEventListener('load', showPreview, { once: true });
            loader.addEventListener('error', () => {
                if (previewGeneration === generation) loadDisplaySource(data.filename, 'high');
            }, { once: true });
        }
        modalImage.alt = captionFor(data.filename);
        modalImage.style.opacity = '1';
    }

    function cancelDisplayLoad() {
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
        cancelSlideAnimation();
        currentModalFilename = '';
        previewGeneration++;
        clearTimeout(nearbyLoadTimer);
        cancelPendingPreviews();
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

    function navigate(dir, sourceHint = '') {
        cancelSlideAnimation();
        if (currentList.length === 0) return;
        if (dir === 'next') {
            modalIndex = (modalIndex + 1) % currentList.length;
        } else {
            modalIndex = (modalIndex - 1 + currentList.length) % currentList.length;
        }
        showModalImage(sourceHint);
        syncHashToCurrent();

        navHistory.push(dir);
        if (navHistory.length > CONFIDENT_AFTER) navHistory.shift();
        const confident = navHistory.length >= CONFIDENT_AFTER
            && navHistory.every(d => d === dir);
        if (confident) {
            const fwd = dir === 'next' ? RUN_DEPTH : NEAR_DEPTH;
            const back = dir === 'prev' ? RUN_DEPTH : NEAR_DEPTH;
            debugStats.lastAction = `${dir} (confident, ±${back}/${fwd})`;
        } else {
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
            if (preloadEnabled && modal.classList.contains('show')) {
                scheduleNearbyPreviews();
            } else if (!preloadEnabled) {
                clearTimeout(nearbyLoadTimer);
                cancelPendingPreviews(currentModalFilename);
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
    let imageTouch = null;
    const swipeOffset = { x: 0, y: 0 };
    let slideAnimation = null;
    let slideAnimationFrame = 0;
    let gestureFrame = 0;
    const SLIDE_SPRING_RATE = 12;

    function queueZoom() {
        if (gestureFrame) return;
        gestureFrame = requestAnimationFrame(() => {
            gestureFrame = 0;
            applyZoom();
        });
    }

    function recordTouchVelocity(touch) {
        if (!imageTouch) return;
        const now = performance.now();
        imageTouch.samples.push({ x: touch.clientX, y: touch.clientY, time: now });
        while (imageTouch.samples.length > 2 && now - imageTouch.samples[0].time > 80) {
            imageTouch.samples.shift();
        }
        const first = imageTouch.samples[0];
        const elapsed = Math.max(8, now - first.time);
        imageTouch.velocityX = clamp((touch.clientX - first.x) / elapsed, -3, 3);
        imageTouch.velocityY = clamp((touch.clientY - first.y) / elapsed, -3, 3);
        imageTouch.lastX = touch.clientX;
        imageTouch.lastY = touch.clientY;
        imageTouch.lastTime = Date.now();
    }

    function slideDistance() {
        return modalStage.clientWidth + 16;
    }

    function hideAdjacentSlides() {
        for (const slide of adjacentSlides) {
            slide.generation++;
            slide.filename = '';
            slide.promoted = false;
            slide.element.hidden = true;
            slide.element.removeAttribute('data-filename');
            slide.image.removeAttribute('src');
        }
    }

    function renderAdjacentSlides(transition) {
        if (currentList.length < 2) return;
        if (!swipeOffset.x && !slideAnimation) {
            for (const slide of adjacentSlides) {
                if (!slide.element.hidden) {
                    slide.element.style.transition = transition;
                    slide.element.style.transform = `translateX(${slide.direction * slideDistance()}px)`;
                }
            }
            return;
        }
        for (const slide of adjacentSlides) {
            const index = (modalIndex + slide.direction + currentList.length) % currentList.length;
            const filename = currentList[index].filename;
            if (slide.filename !== filename) {
                slide.filename = filename;
                slide.element.dataset.filename = filename;
                slide.generation++;
                const cached = previewCache.get(previewSrc(filename));
                const thumbnail = thumbnails.get(filename);
                slide.image.fetchPriority = 'low';
                slide.image.src = cached?.complete && cached.naturalWidth ? cached.src
                    : thumbnail?.complete && thumbnail.naturalWidth ? thumbnail.currentSrc : thumbSrc(filename);
            }
            slide.element.hidden = false;
            slide.element.style.transition = transition;
            slide.element.style.transform = `translateX(${slide.direction * slideDistance() + swipeOffset.x}px)`;
            const incoming = Math.sign(swipeOffset.x) === -slide.direction;
            if (incoming && !slide.promoted) {
                slide.promoted = true;
                const generation = slide.generation;
                const loader = previewLoader(filename, 'high');
                const upgrade = () => {
                    if (slide.generation === generation && slide.filename === filename && loader.naturalWidth) {
                        slide.image.src = loader.src;
                    }
                };
                if (loader.complete && loader.naturalWidth) upgrade();
                else loader.addEventListener('load', upgrade, { once: true });
            }
        }
    }

    function cancelSlideAnimation() {
        cancelAnimationFrame(slideAnimationFrame);
        slideAnimationFrame = 0;
        slideAnimation = null;
    }

    function interruptSlideAnimation() {
        if (!slideAnimation) return 0;
        const animation = slideAnimation;
        const position = swipeOffset.x;
        if (isZoomed) {
            finishSlideAnimation();
            return 0;
        }
        if (animation.direction) {
            const target = animation.target;
            finishSlideAnimation();
            swipeOffset.x = position - target;
        } else {
            cancelSlideAnimation();
            swipeOffset.x = position;
        }
        applyZoom();
        return swipeOffset.x;
    }

    function finishSlideAnimation() {
        const animation = slideAnimation;
        if (!animation) return;
        cancelSlideAnimation();
        if (animation.direction && modal.classList.contains('show')) {
            const incoming = adjacentSlides.find(slide => slide.direction === (animation.direction === 'next' ? 1 : -1));
            const sourceHint = incoming?.image.complete && incoming.image.naturalWidth
                ? incoming.image.currentSrc || incoming.image.src : '';
            navigate(animation.direction, sourceHint);
        } else {
            clearSwipe();
        }
    }

    function advanceSlideAnimation(now) {
        const animation = slideAnimation;
        if (!animation) return;
        const elapsed = Math.max(0, (now - animation.startTime) / 1000);
        const displacement = animation.from - animation.target;
        const springVelocity = animation.velocity + SLIDE_SPRING_RATE * displacement;
        const decay = Math.exp(-SLIDE_SPRING_RATE * elapsed);
        const position = animation.target + (displacement + springVelocity * elapsed) * decay;
        const velocity = (animation.velocity - SLIDE_SPRING_RATE * springVelocity * elapsed) * decay;
        swipeOffset.x = clamp(position, -slideDistance(), slideDistance());
        applyZoom();
        if ((Math.abs(position - animation.target) < 0.4 && Math.abs(velocity) < 8) || elapsed > 1) {
            swipeOffset.x = animation.target;
            finishSlideAnimation();
        } else {
            slideAnimationFrame = requestAnimationFrame(advanceSlideAnimation);
        }
    }

    function settleSwipe(direction = '', releaseVelocity = 0) {
        cancelSlideAnimation();
        if (currentList.length < 2) {
            clearSwipe({ animate: true, settle: false });
            return;
        }
        const target = direction ? (direction === 'next' ? -1 : 1) * slideDistance() : 0;
        const remaining = target - swipeOffset.x;
        let velocity = clamp(releaseVelocity * 1000, -1800, 1800);
        if (Math.sign(velocity) === Math.sign(remaining)) {
            velocity = Math.sign(velocity) * Math.min(Math.abs(velocity), Math.abs(remaining) * SLIDE_SPRING_RATE);
        }
        // A critically damped spring carries finger velocity into a soft stop.
        slideAnimation = { direction, from: swipeOffset.x, target, velocity, startTime: performance.now() };
        modal.classList.add('is-dragging');
        applyZoom();
        if (Math.abs(remaining) < 0.4 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            swipeOffset.x = target;
            finishSlideAnimation();
        } else {
            slideAnimationFrame = requestAnimationFrame(advanceSlideAnimation);
        }
    }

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
        cancelAnimationFrame(gestureFrame);
        gestureFrame = 0;
        const transition = animate ? 'transform 0.22s cubic-bezier(0.22, 0.61, 0.36, 1)' : 'none';
        modalImage.style.transition = animate
            ? `opacity 0.25s ease, ${transition}`
            : 'opacity 0.25s ease';
        modalImage.style.transform = isZoomed || swipeOffset.x || swipeOffset.y
            ? `translate(${zoom.x + swipeOffset.x}px, ${zoom.y + swipeOffset.y}px) scale(${zoom.scale})`
            : 'none';
        modalImage.style.cursor = isZoomed ? 'zoom-out' : 'zoom-in';
        modal.classList.toggle('is-zoomed', isZoomed);
        renderAdjacentSlides(transition);
    }

    function clearSwipe({ animate = false, settle = true } = {}) {
        if (animate && settle && swipeOffset.x && !swipeOffset.y) {
            settleSwipe();
            return;
        }
        cancelSlideAnimation();
        swipeOffset.x = 0;
        swipeOffset.y = 0;
        hideAdjacentSlides();
        modal.classList.remove('is-dragging');
        modal.style.removeProperty('background-color');
        applyZoom({ animate });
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
        clearSwipe({ animate });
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
        queueZoom();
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
        const carriedOffset = interruptSlideAnimation();
        if (event.touches.length === 1) {
            const touch = event.touches[0];
            if (!carriedOffset) clearSwipe();
            else modal.classList.add('is-dragging');
            imageTouch = {
                x: touch.clientX, y: touch.clientY, time: Date.now(),
                inside: isOnPhoto(touch.clientX, touch.clientY), moved: Boolean(carriedOffset),
                axis: carriedOffset ? 'x' : '', hadPinch: false, edgeDx: 0, startSwipeX: carriedOffset,
                lastX: touch.clientX, lastY: touch.clientY, lastTime: Date.now(),
                velocityX: 0, velocityY: 0,
                samples: [{ x: touch.clientX, y: touch.clientY, time: performance.now() }]
            };
        }
        if (event.touches.length === 2) {
            const base = baseImageGeometry();
            if (!base.width || !base.height) return;
            const center = midpoint(event.touches[0], event.touches[1]);
            event.preventDefault();
            imageTouch ||= {
                x: center.x, y: center.y, time: Date.now(), startSwipeX: 0,
                samples: [{ x: center.x, y: center.y, time: performance.now() }]
            };
            imageTouch.inside = true;
            imageTouch.moved = true;
            imageTouch.hadPinch = true;
            clearSwipe();
            pinchStart = {
                distance: Math.max(1, distance(event.touches[0], event.touches[1])),
                scale: zoom.scale,
                imageX: (center.x - base.centerX - zoom.x) / (base.width * zoom.scale),
                imageY: (center.y - base.centerY - zoom.y) / (base.height * zoom.scale)
            };
            panStart = null;
            lastTapTime = 0;
            suppressClickUntil = Date.now() + 500;
            return;
        }

        if (event.touches.length === 1 && isZoomed) {
            const touch = event.touches[0];
            panStart = { x: touch.clientX, y: touch.clientY };
            suppressClickUntil = Date.now() + 250;
        }
    }, { passive: false });

    modalStage.addEventListener('touchmove', (event) => {
        if (!imageTouch) return;
        if (imageTouch && event.touches.length) {
            const touch = event.touches[0];
            if (Math.hypot(touch.clientX - imageTouch.x, touch.clientY - imageTouch.y) > 12) {
                imageTouch.moved = true;
                lastTapTime = 0;
            }
        }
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
            queueZoom();
            suppressClickUntil = Date.now() + 500;
            return;
        }

        if (event.touches.length === 1) {
            const touch = event.touches[0];
            const now = Date.now();
            recordTouchVelocity(touch);
            const dx = touch.clientX - imageTouch.x;
            const dy = touch.clientY - imageTouch.y;
            if (isZoomed && panStart) {
                event.preventDefault();
                const previousX = zoom.x;
                let stepX = touch.clientX - panStart.x;
                if (imageTouch.edgeDx && Math.sign(stepX) !== Math.sign(imageTouch.edgeDx)) {
                    const unwind = Math.sign(stepX) * Math.min(Math.abs(stepX), Math.abs(imageTouch.edgeDx));
                    imageTouch.edgeDx += unwind;
                    stepX -= unwind;
                }
                panBy(stepX, touch.clientY - panStart.y);
                panStart = { x: touch.clientX, y: touch.clientY };
                if (!imageTouch.hadPinch && Math.abs(dx) > Math.abs(dy) * 1.15) {
                    imageTouch.edgeDx += stepX - (zoom.x - previousX);
                    imageTouch.axis = 'edge-x';
                    swipeOffset.x = clamp(imageTouch.edgeDx * 0.35, -slideDistance(), slideDistance());
                    queueZoom();
                }
                suppressClickUntil = now + 350;
                return;
            }
            if (imageTouch.hadPinch || !imageTouch.moved) return;
            event.preventDefault();
            if (!imageTouch.axis) imageTouch.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
            if (imageTouch.axis === 'x') {
                swipeOffset.x = clamp(imageTouch.startSwipeX + dx, -slideDistance(), slideDistance());
            } else {
                swipeOffset.y = dy;
                const progress = Math.min(1, Math.abs(dy) / Math.max(1, modalStage.clientHeight * 0.5));
                modal.style.backgroundColor = `rgba(255, 255, 255, ${1 - progress * 0.8})`;
            }
            modal.classList.add('is-dragging');
            queueZoom();
            suppressClickUntil = now + 350;
        }
    }, { passive: false });

    modalStage.addEventListener('touchend', (event) => {
        if (!imageTouch) return;
        const endedTouch = event.changedTouches[0];
        if (endedTouch && !event.touches.length
            && (endedTouch.clientX !== imageTouch.lastX || endedTouch.clientY !== imageTouch.lastY)) {
            recordTouchVelocity(endedTouch);
        }
        if (!event.touches.length && endedTouch && !imageTouch.moved && !imageTouch.hadPinch && !isZoomed) {
            const dx = endedTouch.clientX - imageTouch.x;
            const dy = endedTouch.clientY - imageTouch.y;
            if (Math.hypot(dx, dy) > 12) {
                imageTouch.moved = true;
                imageTouch.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
                const elapsed = Math.max(1, Date.now() - imageTouch.time);
                imageTouch.velocityX = clamp(dx / elapsed, -3, 3);
                imageTouch.velocityY = clamp(dy / elapsed, -3, 3);
                imageTouch.lastTime = Date.now();
            }
        }
        if (event.touches.length === 0 && imageTouch.moved) {
            const gesture = imageTouch;
            imageTouch = null;
            panStart = null;
            pinchStart = null;
            lastTapTime = 0;
            suppressClickUntil = Date.now() + 350;
            event.preventDefault();
            if (!gesture.hadPinch && endedTouch) {
                const dx = gesture.axis === 'edge-x' ? gesture.edgeDx
                    : gesture.startSwipeX + endedTouch.clientX - gesture.x;
                const dy = endedTouch.clientY - gesture.y;
                const recent = Date.now() - gesture.lastTime < 120;
                const horizontal = gesture.axis === 'x' || gesture.axis === 'edge-x';
                const distance = horizontal ? Math.abs(dx) : Math.abs(dy);
                const velocity = (horizontal ? gesture.velocityX : gesture.velocityY)
                    * Math.exp(-Math.max(0, Date.now() - gesture.lastTime) / 60);
                const displacement = horizontal ? dx : dy;
                const limit = horizontal ? Math.min(60, modalStage.clientWidth * 0.15)
                    : Math.min(90, modalStage.clientHeight * 0.15);
                let committed = distance >= limit || (distance >= 24 && recent
                    && Math.abs(velocity) >= 0.35 && Math.sign(velocity) === Math.sign(displacement));
                let pageDisplacement = dx;
                if (horizontal) {
                    const travel = Math.abs(endedTouch.clientX - gesture.x);
                    if (gesture.startSwipeX && travel < 16) committed = false;
                    else if (recent && Math.abs(velocity) >= 0.35 && travel >= 16) {
                        const projected = dx + velocity * 180;
                        committed = Math.abs(projected) >= Math.min(90, modalStage.clientWidth * 0.24)
                            && (Math.sign(projected) === Math.sign(dx) || Boolean(gesture.startSwipeX));
                        pageDisplacement = projected;
                    }
                }
                if (gesture.axis && committed) {
                    if (horizontal) settleSwipe(pageDisplacement < 0 ? 'next' : 'prev',
                        gesture.axis === 'edge-x' ? velocity * 0.35 : velocity);
                    else closeModal();
                    return;
                }
            }
            if (gesture.axis === 'x' || gesture.axis === 'edge-x') {
                settleSwipe('', gesture.velocityX * Math.exp(-Math.max(0, Date.now() - gesture.lastTime) / 60));
            } else {
                clearSwipe({ animate: true });
            }
            return;
        }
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
        clearSwipe({ animate: true });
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
