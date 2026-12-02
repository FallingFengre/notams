// ==========================================================================
// NOTAMS · Right Inspector Drawer, Consensus Window Timeline & Notice List
// ==========================================================================

var activeInspectorTab = 'live';
var liveSearchQuery = '';
var isInspectorOpen = true;

function syncBottomRightClearance() {
    if (window.innerWidth <= 768) {
        document.body.classList.remove('dock-lift-br');
        return;
    }
    const dock = document.getElementById('commandDock');
    const br = document.querySelector('#allmap .leaflet-bottom.leaflet-right');
    if (!dock || !br) return;

    const dockRect = dock.getBoundingClientRect();
    const brRect = br.getBoundingClientRect();
    const rootStyle = getComputedStyle(document.documentElement);
    const drawerW = parseFloat(rootStyle.getPropertyValue('--drawer-width')) || 406;
    const hudGap = parseFloat(rootStyle.getPropertyValue('--hud-gap')) || 12;
    const shiftX = document.body.classList.contains('drawer-open') ? drawerW + hudGap : 0;
    const brRight = window.innerWidth - 10 - shiftX;
    const brLeft = brRight - brRect.width;

    document.body.classList.toggle('dock-lift-br', brLeft < dockRect.right + 10);
}

function syncDrawerLayoutState() {
    const drawer = document.getElementById('inspectorDrawer');
    const expandBtn = document.getElementById('inspectorExpandBtn');
    if (!drawer) return;

    isInspectorOpen = drawer.classList.contains('open');
    document.body.classList.toggle('drawer-open', isInspectorOpen);
    if (expandBtn) {
        expandBtn.style.display = isInspectorOpen ? 'none' : 'inline-flex';
    }
    syncBottomRightClearance();
    if (window.GlobeView) {
        window.GlobeView.requestRender();
    }
}

function toggleInspectorDrawer(forceState) {
    const drawer = document.getElementById('inspectorDrawer');
    if (!drawer) return;

    const nextOpen = typeof forceState === 'boolean' ? forceState : !drawer.classList.contains('open');
    drawer.classList.toggle('open', nextOpen);
    if (nextOpen && window.innerWidth <= 768) {
        document.documentElement.style.setProperty('--mobile-sheet-height', '46vh');
    }
    syncDrawerLayoutState();
}

// Keep legacy alias for compatibility
function toggleSidebar() {
    toggleInspectorDrawer();
}

function switchInspectorTab(tabName) {
    if (!['live', 'archive', 'manual'].includes(tabName)) return;
    activeInspectorTab = tabName;

    document.querySelectorAll('.seg-tab[data-tab]').forEach(btn => {
        const active = btn.dataset.tab === tabName;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    const panels = {
        live: document.getElementById('tabPanelLive'),
        archive: document.getElementById('tabPanelArchive'),
        manual: document.getElementById('tabPanelManual'),
    };
    Object.entries(panels).forEach(([k, el]) => {
        if (!el) return;
        el.style.display = k === tabName ? 'flex' : 'none';
        el.classList.toggle('active', k === tabName);
    });

    const drawer = document.getElementById('inspectorDrawer');
    if (drawer && !drawer.classList.contains('open')) {
        toggleInspectorDrawer(true);
    }
}

// Mobile Bottom-Sheet Touch & Pointer Drag Controller (<= 768px)
// Supports dragging header/handle to resize or dismiss, AND swiping up from bottom edge / expand button to open.
(function initMobileBottomSheetDrag() {
    const handle = document.getElementById('inspectorDragHandle');
    const drawer = document.getElementById('inspectorDrawer');
    const header = drawer?.querySelector('.inspector-header');
    const expandBtn = document.getElementById('inspectorExpandBtn');
    if (!handle || !drawer) return;

    let dragging = false;
    let dragMode = 'resize'; // 'resize' | 'pull-open'
    let startX = 0;
    let startY = 0;
    let startHeight = 0;
    let hasActivatedPull = false;
    let suppressExpandClick = false;

    function isMobile() {
        return window.innerWidth <= 768;
    }

    function clientXY(e) {
        if (e.touches && e.touches.length) {
            return { x: e.touches[0].clientX, y: e.touches[0].clientY };
        }
        return { x: e.clientX, y: e.clientY };
    }

    function startResizeDrag(e) {
        if (!isMobile() || !drawer.classList.contains('open')) return;
        const pt = clientXY(e);
        dragging = true;
        dragMode = 'resize';
        startX = pt.x;
        startY = pt.y;
        startHeight = drawer.getBoundingClientRect().height;
        hasActivatedPull = false;
        if (e.currentTarget === handle) {
            hasActivatedPull = true;
            drawer.style.transition = 'none';
            document.body.style.userSelect = 'none';
        }
    }

    function startBottomPull(e) {
        if (!isMobile() || drawer.classList.contains('open')) return;
        if (e.touches && e.touches.length > 1) return;
        const pt = clientXY(e);
        const onExpand = expandBtn && expandBtn.contains(e.target);
        const nearBottom = window.innerHeight - pt.y <= 72;
        if (!onExpand && !nearBottom) return;
        if (!onExpand && e.target.closest?.('input, textarea, select, .dock-popover, #measureHudPanel, #logPanel')) {
            return;
        }
        dragging = true;
        dragMode = 'pull-open';
        startX = pt.x;
        startY = pt.y;
        startHeight = 0;
        hasActivatedPull = false;
    }

    function onMove(e) {
        if (!dragging || !isMobile()) return;
        const pt = clientXY(e);
        const dx = pt.x - startX;
        const dy = pt.y - startY;

        if (dragMode === 'pull-open') {
            if (!hasActivatedPull) {
                if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
                    dragging = false;
                    return;
                }
                if (dy < -12 && Math.abs(dy) > Math.abs(dx)) {
                    hasActivatedPull = true;
                    suppressExpandClick = true;
                    drawer.style.transition = 'none';
                    drawer.classList.add('open');
                    document.body.classList.add('drawer-open');
                    if (expandBtn) expandBtn.style.display = 'none';
                    document.body.style.userSelect = 'none';
                } else {
                    return;
                }
            }
            if (e.cancelable) e.preventDefault();
            const maxH = Math.round(window.innerHeight * 0.86);
            const rawH = Math.max(84, Math.min(maxH, window.innerHeight - pt.y));
            document.documentElement.style.setProperty('--mobile-sheet-height', `${rawH}px`);
            return;
        }

        // Resize drag when open
        if (!hasActivatedPull) {
            if (Math.abs(dy) < 8) return;
            if (Math.abs(dx) > Math.abs(dy)) {
                dragging = false;
                return;
            }
            hasActivatedPull = true;
            drawer.style.transition = 'none';
            document.body.style.userSelect = 'none';
        }
        if (e.cancelable) e.preventDefault();
        const rawH = startHeight - dy;
        const maxH = Math.round(window.innerHeight * 0.86);
        const clamped = Math.max(84, Math.min(maxH, rawH));
        document.documentElement.style.setProperty('--mobile-sheet-height', `${clamped}px`);
    }

    function onEnd() {
        if (!dragging) return;
        const wasPull = dragMode === 'pull-open';
        const didMove = hasActivatedPull;
        dragging = false;
        hasActivatedPull = false;
        drawer.style.transition = '';
        document.body.style.userSelect = '';

        if (!didMove) return;

        const finalH = drawer.getBoundingClientRect().height;
        if (wasPull) {
            if (finalH < 120) {
                toggleInspectorDrawer(false);
            } else {
                const minOpenH = Math.round(window.innerHeight * 0.44);
                if (finalH < minOpenH) {
                    document.documentElement.style.setProperty('--mobile-sheet-height', '46vh');
                }
                syncDrawerLayoutState();
            }
            setTimeout(() => { suppressExpandClick = false; }, 120);
            return;
        }

        if (finalH <= 115) {
            toggleInspectorDrawer(false);
            setTimeout(() => {
                document.documentElement.style.setProperty('--mobile-sheet-height', '46vh');
            }, 280);
        }
    }

    handle.addEventListener('mousedown', startResizeDrag);
    handle.addEventListener('touchstart', startResizeDrag, { passive: true });
    if (header) {
        header.addEventListener('touchstart', startResizeDrag, { passive: true });
    }
    if (expandBtn) {
        expandBtn.addEventListener('click', e => {
            if (suppressExpandClick) {
                e.stopImmediatePropagation();
                e.preventDefault();
            }
        }, true);
    }

    document.addEventListener('touchstart', startBottomPull, { passive: true });
    document.addEventListener('mousedown', startBottomPull);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);

    window.addEventListener('resize', () => {
        if (!isMobile()) {
            document.documentElement.style.removeProperty('--mobile-sheet-height');
        }
    });
})();

// ==========================================================================
// Launch Window Cluster Builder & Multi-Lane Launch Window Timeline
// ==========================================================================

function formatWindowTitle(zones, groupIndex = 1) {
    return `航警组${groupIndex} · ${zones.length}个航警`;
}

function formatZoneTimeLine(windows, rawTimeStr) {
    if (windows && windows.length > 0) {
        const st = AeroGeo.evaluateWindowState(windows);
        const primary = st.activeOrNextWin || windows[0];
        const alt = windows.length > 1 ? ` (+${windows.length - 1} 备用)` : '';
        return `${primary.bjtCompact}${alt}`;
    }
    if (rawTimeStr && rawTimeStr !== 'null' && rawTimeStr !== 'undefined') {
        return rawTimeStr;
    }
    return '未标注生效时间';
}

function buildLiveClusters() {
    if (!dict || !dict.NUM || dict.NUM === 0) return [];

    const codeToIdx = {};
    dict.CODE.forEach((c, idx) => {
        codeToIdx[c] = idx;
    });

    let rawClassify = dict.CLASSIFY || {};
    if (Object.keys(rawClassify).length === 0) {
        rawClassify = {};
        dict.CODE.forEach((c, idx) => {
            rawClassify[`c${idx + 1}`] = [c];
        });
    }

    const nowMs = Date.now();
    const q = liveSearchQuery.trim().toLowerCase();
    const clusters = [];

    for (const [clusterId, codes] of Object.entries(rawClassify)) {
        const allZones = [];
        for (const code of codes) {
            const idx = codeToIdx[code];
            if (idx === undefined) continue;

            const rawMsg = dict.RAWMESSAGE?.[idx] || '';
            const source = dict.SOURCE?.[idx] || 'DAIP';
            const timeStr = dict.TIME?.[idx] || '';
            const poly = polygonAuto[idx];
            const meta = poly?._hudMeta || null;
            const fir = meta?.fir || AeroGeo.extractFir(rawMsg, code);
            const windows = AeroGeo.parseUtcWindows(timeStr);

            allZones.push({
                idx,
                code,
                source,
                fir,
                timeStr,
                rawMsg,
                windows,
                visible: visibleState[idx] !== false,
            });
        }

        if (allZones.length === 0) continue;

        const groupWin = AeroGeo.computeGroupWindow(allZones, nowMs);
        const color = normalizeHex6(groupColors[clusterId] || currentColorPool[0]);

        clusters.push({
            clusterId,
            color,
            allZones,
            zones: allZones,
            coreStartMs: groupWin.coreStartMs,
            coreEndMs: groupWin.coreEndMs,
            envelopeStartMs: groupWin.envelopeStartMs,
            envelopeEndMs: groupWin.envelopeEndMs,
            hasCoarseEnvelope: groupWin.hasCoarseEnvelope,
            summaryText: groupWin.summaryText,
            winState: groupWin.winState,
            altCount: groupWin.altCount,
            anyVisible: allZones.some(z => z.visible),
        });
    }

    clusters.sort((a, b) => {
        if (a.winState.sortRank !== b.winState.sortRank) {
            return a.winState.sortRank - b.winState.sortRank;
        }
        return a.winState.sortTimeMs - b.winState.sortTimeMs;
    });

    const result = [];
    clusters.forEach((cl, idx) => {
        const groupIndex = idx + 1;
        const groupLabel = `航警组${groupIndex}`;
        const matchedZones = q
            ? cl.allZones.filter(z => `${groupLabel} ${z.code} ${z.fir} ${z.source} ${z.rawMsg}`.toLowerCase().includes(q))
            : cl.allZones;
        if (matchedZones.length === 0) return;

        const groupWin = matchedZones.length === cl.allZones.length
            ? null
            : AeroGeo.computeGroupWindow(matchedZones, nowMs);

        result.push({
            clusterId: cl.clusterId,
            groupIndex,
            headline: formatWindowTitle(matchedZones, groupIndex),
            color: cl.color,
            zones: matchedZones,
            coreStartMs: groupWin ? groupWin.coreStartMs : cl.coreStartMs,
            coreEndMs: groupWin ? groupWin.coreEndMs : cl.coreEndMs,
            envelopeStartMs: groupWin ? groupWin.envelopeStartMs : cl.envelopeStartMs,
            envelopeEndMs: groupWin ? groupWin.envelopeEndMs : cl.envelopeEndMs,
            hasCoarseEnvelope: groupWin ? groupWin.hasCoarseEnvelope : cl.hasCoarseEnvelope,
            summaryText: groupWin ? groupWin.summaryText : cl.summaryText,
            winState: groupWin ? groupWin.winState : cl.winState,
            altCount: groupWin ? groupWin.altCount : cl.altCount,
            anyVisible: matchedZones.some(z => z.visible),
        });
    });

    return result;
}

function renderMiniTimeline(clusters) {
    const wrap = document.getElementById('miniTimelineWrap');
    const nowBar = document.getElementById('miniTimelineNowBar');
    const track = document.getElementById('miniTimelineTrack');
    const axis = document.getElementById('miniTimelineAxis');
    const rangeLabel = document.getElementById('miniTimelineRangeLabel');
    if (!wrap || !track) return;

    const bars = [];
    clusters.forEach(cl => {
        if (cl.coreStartMs > 0 && cl.coreEndMs >= cl.coreStartMs) {
            bars.push({
                clusterId: cl.clusterId,
                headline: cl.headline,
                color: cl.color,
                coreStartMs: cl.coreStartMs,
                coreEndMs: Math.max(cl.coreEndMs, cl.coreStartMs + 30 * 60 * 1000),
                envelopeStartMs: cl.envelopeStartMs || cl.coreStartMs,
                envelopeEndMs: Math.max(cl.envelopeEndMs || cl.coreEndMs, cl.coreStartMs + 30 * 60 * 1000),
                hasCoarseEnvelope: cl.hasCoarseEnvelope,
                summaryText: cl.summaryText,
            });
        }
    });

    if (bars.length === 0) {
        wrap.style.display = 'none';
        return;
    }

    wrap.style.display = 'block';
    const nowMs = Date.now();
    // Anchor viewport around the core launch windows (so a single coarse 10-day placeholder
    // does not crush every precise 1-hour launch window into an invisible pixel).
    let minMs = Math.min(...bars.map(b => b.coreStartMs));
    let maxMs = Math.max(...bars.map(b => b.coreEndMs));

    if (Math.abs(nowMs - minMs) <= 7 * 86400 * 1000 || Math.abs(nowMs - maxMs) <= 7 * 86400 * 1000) {
        minMs = Math.min(minMs, nowMs - 2 * 3600 * 1000);
        maxMs = Math.max(maxMs, nowMs + 2 * 3600 * 1000);
    }

    const pad = Math.max(3 * 3600 * 1000, (maxMs - minMs) * 0.08);
    const spanStart = minMs - pad;
    const spanEnd = maxMs + pad;
    const totalSpan = Math.max(1, spanEnd - spanStart);

    function fmtAxisShort(ms) {
        const d = new Date(ms + 8 * 3600 * 1000);
        return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
    }

    function fmtRange(ms) {
        const d = new Date(ms + 8 * 3600 * 1000);
        return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${String(d.getUTCHours()).padStart(2, '0')}:00`;
    }

    if (rangeLabel) {
        rangeLabel.textContent = `${fmtRange(spanStart)} ~ ${fmtRange(spanEnd)} (UTC+8)`;
    }

    // Assign non-overlapping horizontal lanes based on core window intervals
    const sortedBars = bars.slice().sort((a, b) => a.coreStartMs - b.coreStartMs);
    const laneEnds = [];
    const minVisualMs = totalSpan * 0.04;
    sortedBars.forEach(b => {
        const visualEnd = Math.max(b.coreEndMs, b.coreStartMs + minVisualMs);
        let lane = laneEnds.findIndex(endMs => endMs <= b.coreStartMs);
        if (lane === -1) {
            lane = laneEnds.length;
            laneEnds.push(visualEnd);
        } else {
            laneEnds[lane] = visualEnd;
        }
        b.lane = lane;
    });

    const laneCount = Math.max(1, laneEnds.length);
    const laneH = 14;
    const trackH = laneCount * laneH + 6;
    track.style.height = `${trackH}px`;

    // Compute UTC+8 day-boundary ticks (local 00:00)
    const offsetMs = 8 * 3600 * 1000;
    const firstMidnightUtc = Math.ceil((spanStart + offsetMs) / 86400000) * 86400000 - offsetMs;
    const dayTicks = [];
    for (let t = firstMidnightUtc; t < spanEnd; t += 86400000) {
        dayTicks.push(t);
    }
    const maxLabels = 5;
    const labelStep = Math.max(1, Math.ceil(dayTicks.length / maxLabels));

    let trackHtml = '';
    let axisHtml = '';
    dayTicks.forEach((t, idx) => {
        const pct = ((t - spanStart) / totalSpan) * 100;
        if (pct <= 1 || pct >= 99) return;
        trackHtml += `<div class="timeline-day-grid" style="left:${pct.toFixed(2)}%;"></div>`;
        if (idx % labelStep === 0 && pct >= 6 && pct <= 94) {
            axisHtml += `<span class="timeline-tick-label" style="left:${pct.toFixed(2)}%;">${fmtAxisShort(t)}</span>`;
        }
    });

    // Render coarse outer span (faint thin band) + core launch window (solid bar) per lane
    sortedBars.forEach(b => {
        const topPx = 3 + b.lane * laneH;
        const tooltip = `${b.headline} · ${b.summaryText}`;

        if (b.hasCoarseEnvelope) {
            const envStart = Math.max(spanStart, b.envelopeStartMs);
            const envEnd = Math.min(spanEnd, b.envelopeEndMs);
            if (envEnd > envStart) {
                const envLeft = Math.max(0, Math.min(99, ((envStart - spanStart) / totalSpan) * 100));
                const envWidth = Math.max(1.5, Math.min(100 - envLeft, ((envEnd - envStart) / totalSpan) * 100));
                trackHtml += `<div class="timeline-env" style="top:${topPx + 4}px; left:${envLeft.toFixed(2)}%; width:${envWidth.toFixed(2)}%; background:${b.color};"></div>`;
            }
        }

        const leftPct = Math.max(0, Math.min(97.5, ((b.coreStartMs - spanStart) / totalSpan) * 100));
        const widthPct = Math.max(2.4, Math.min(100 - leftPct, ((b.coreEndMs - b.coreStartMs) / totalSpan) * 100));
        trackHtml += `<div class="timeline-seg" data-cluster-id="${b.clusterId}"
            style="top:${topPx + 1}px; left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%; background:${b.color};"
            title="${escapeHtmlSafe(tooltip)}"></div>`;
    });

    // Render non-red crisp NOW indicator: pointer sits ABOVE the track, neutral hairline inside
    if (nowMs >= spanStart && nowMs <= spanEnd) {
        const nowPct = ((nowMs - spanStart) / totalSpan) * 100;
        const clampedLabelPct = Math.max(7, Math.min(93, nowPct));
        const bjtNow = new Date(nowMs + offsetMs);
        const nowTip = `当前 ${String(bjtNow.getUTCHours()).padStart(2, '0')}:${String(bjtNow.getUTCMinutes()).padStart(2, '0')} UTC+8`;
        trackHtml += `<div class="timeline-now-line" style="left:${nowPct.toFixed(2)}%;"></div>`;
        if (nowBar) {
            nowBar.style.display = 'block';
            nowBar.innerHTML = `
                <span class="timeline-now-tag" style="left:${clampedLabelPct.toFixed(2)}%;" title="${nowTip}">当前</span>
                <span class="timeline-now-caret" style="left:${nowPct.toFixed(2)}%;" aria-hidden="true"></span>
            `;
        }
    } else if (nowBar) {
        nowBar.style.display = 'none';
        nowBar.innerHTML = '';
    }

    track.innerHTML = trackHtml;
    if (axis) {
        axis.innerHTML = axisHtml;
        axis.style.display = axisHtml ? 'block' : 'none';
    }

    track.querySelectorAll('.timeline-seg').forEach(seg => {
        const cid = seg.dataset.clusterId;
        seg.addEventListener('mouseenter', () => hoverHighlightCluster(cid));
        seg.addEventListener('mouseleave', () => hoverUnhighlightCluster(cid));
        seg.addEventListener('click', () => {
            flyToCluster(cid);
            const card = document.querySelector(`.cluster-card[data-cluster-id="${cid}"]`);
            if (card) {
                card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                card.classList.add('is-linked-hover');
                setTimeout(() => card.classList.remove('is-linked-hover'), 900);
            }
        });
    });
}

function renderZoneActionSvg(kind, active = true) {
    if (kind === 'copy') {
        return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    }
    if (kind === 'eye') {
        return active
            ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`
            : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
    }
    if (kind === 'trash') {
        return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`;
    }
    return '';
}

function updateSidebar() {
    const container = document.getElementById('notamList');
    const liveBadge = document.getElementById('badgeLiveCount');
    const totalLive = dict ? dict.NUM || 0 : 0;

    if (liveBadge) liveBadge.textContent = String(totalLive);
    if (typeof updateStatSummary === 'function') updateStatSummary();
    if (!container) return;

    if (!dict || totalLive === 0) {
        renderMiniTimeline([]);
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-title">${isSyncingLive ? '正在同步航警...' : '当前暂无航警'}</div>
            </div>
        `;
        return;
    }

    const clusters = buildLiveClusters();
    renderMiniTimeline(clusters);

    if (clusters.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-title">无匹配的航警</div>
            </div>
        `;
        return;
    }

    let html = '';
    clusters.forEach(cl => {
        const altTag = cl.altCount > 0 ? `<span class="alt-win-tag mono-num">+${cl.altCount} 备用</span>` : '';

        let rowsHtml = '';
        cl.zones.forEach(z => {
            const srcMeta = getSourceMeta(z.source);
            const firBadge = z.fir
                ? `<span class="fir-tag mono-num">${escapeHtmlSafe(z.fir)}</span>`
                : '';
            const zoneTime = formatZoneTimeLine(z.windows, z.timeStr);

            rowsHtml += `
                <div class="zone-row ${z.visible ? '' : 'is-hidden'}" data-live-idx="${z.idx}"
                    onmouseenter="hoverHighlightNotam(${z.idx}, false)"
                    onmouseleave="hoverUnhighlightNotam(${z.idx})"
                    onclick="locateToNotam(${z.idx}, true)">
                    <div class="zone-main">
                        <div class="zone-top-line">
                            <span class="zone-title-left">
                                <span class="zone-code mono-num">${escapeHtmlSafe(z.code)}</span>
                                ${firBadge}
                            </span>
                            <span class="zone-badges">
                                <span class="src-pill ${srcMeta.pillClass}">${srcMeta.label}</span>
                            </span>
                        </div>
                        <div class="zone-metrics-line mono-num">${escapeHtmlSafe(zoneTime)}</div>
                    </div>
                    <div class="zone-actions">
                        <button type="button" class="row-icon-btn" title="复制原始报文" onclick="event.stopPropagation(); copyRaw(${z.idx})">
                            ${renderZoneActionSvg('copy')}
                        </button>
                        <button type="button" class="row-icon-btn" title="${z.visible ? '隐藏该落区' : '显示该落区'}" onclick="event.stopPropagation(); toggleVisibility(${z.idx})">
                            ${renderZoneActionSvg('eye', z.visible)}
                        </button>
                    </div>
                </div>
            `;
        });

        html += `
            <article class="cluster-card" data-cluster-id="${cl.clusterId}" style="--cluster-color:${cl.color};"
                onmouseenter="hoverHighlightCluster('${cl.clusterId}')"
                onmouseleave="hoverUnhighlightCluster('${cl.clusterId}')">
                <div class="cluster-header" onclick="flyToCluster('${cl.clusterId}')">
                    <div class="cluster-title-wrap">
                        <label class="color-dot-picker" title="调整该组颜色" onclick="event.stopPropagation();">
                            <input type="color" value="${cl.color}"
                                onchange="event.stopPropagation(); changeClusterColor('${cl.clusterId}', this.value)" />
                        </label>
                        <span class="cluster-title">${escapeHtmlSafe(cl.headline)}</span>
                    </div>
                    <div class="cluster-head-right">
                        <span class="win-badge mono-num js-live-countdown ${cl.winState.badgeClass}" data-start-ms="${cl.coreStartMs}" data-end-ms="${cl.coreEndMs}">
                            ${escapeHtmlSafe(cl.winState.badgeText)}
                        </span>
                        <button type="button" class="row-icon-btn" title="${cl.anyVisible ? '整组隐藏' : '整组显示'}" onclick="event.stopPropagation(); toggleClusterVisibility('${cl.clusterId}')">
                            ${renderZoneActionSvg('eye', cl.anyVisible)}
                        </button>
                    </div>
                </div>
                <div class="cluster-window-bar">
                    <span class="cluster-time-text mono-num">${escapeHtmlSafe(cl.summaryText)}</span>
                    ${altTag}
                </div>
                <div class="zone-matrix">${rowsHtml}</div>
            </article>
        `;
    });

    container.innerHTML = html;
}

// ==========================================================================
// Cluster & Single-Zone Interactive Actions
// ==========================================================================

function flyToCluster(clusterId) {
    if (!dict || !dict.CLASSIFY || !dict.CLASSIFY[clusterId]) return;
    const codes = dict.CLASSIFY[clusterId];
    const polys = [];
    dict.CODE.forEach((c, idx) => {
        if (codes.includes(c) && polygonAuto[idx]) {
            if (visibleState[idx] === false) {
                visibleState[idx] = true;
                polygonAuto[idx].addTo(map);
            }
            polys.push(polygonAuto[idx]);
        }
    });
    if (polys.length > 0) {
        updateSidebar();
        locateZoneGroup(polys);
    }
}

function toggleClusterVisibility(clusterId) {
    if (!dict || !dict.CLASSIFY || !dict.CLASSIFY[clusterId]) return;
    const codes = dict.CLASSIFY[clusterId];
    const indices = [];
    dict.CODE.forEach((c, idx) => {
        if (codes.includes(c)) indices.push(idx);
    });
    const anyVisible = indices.some(i => visibleState[i] !== false);
    const nextState = !anyVisible;

    indices.forEach(i => {
        visibleState[i] = nextState;
        const poly = polygonAuto[i];
        if (poly) {
            if (nextState) poly.addTo(map);
            else if (map.hasLayer(poly)) map.removeLayer(poly);
        }
    });
    updateSidebar();
}

function changeClusterColor(clusterId, newColor) {
    const clean = normalizeHex6(newColor);
    customGroupColors[clusterId] = clean;
    groupColors[clusterId] = clean;
    redrawAllNotams();
    updateSidebar();
}

function changeGroupColor(code, newColor) {
    const cid = findClusterKeyForCode(code);
    if (cid) changeClusterColor(cid, newColor);
}

function copyRaw(idx) {
    const raw = dict?.RAWMESSAGE?.[idx] || dict?.COORDINATES?.[idx] || '';
    handleCopy(raw, '原始航警报文');
}

function toggleVisibility(idx) {
    visibleState[idx] = visibleState[idx] === false;
    const poly = polygonAuto[idx];
    if (poly) {
        if (visibleState[idx]) poly.addTo(map);
        else if (map.hasLayer(poly)) map.removeLayer(poly);
    }
    updateSidebar();
}

function locateToNotam(index, openPopup = false) {
    if (!dict || index >= dict.NUM) return;
    const poly = polygonAuto[index];
    if (!poly) return;
    if (visibleState[index] === false) {
        visibleState[index] = true;
        poly.addTo(map);
        updateSidebar();
    }
    if (window.GlobeView && window.GlobeView.isActive()) {
        window.GlobeView.focusPolygon(poly, openPopup);
        return;
    }
    map.flyToBounds(poly.getBounds(), getHudFitOptions(7));
    if (openPopup) {
        setTimeout(() => {
            if (map.hasLayer(poly)) poly.openPopup();
        }, 680);
    }
}

function showAllAutoNotams() {
    if (!dict || !dict.NUM) return;
    for (let i = 0; i < dict.NUM; i++) {
        visibleState[i] = true;
        if (polygonAuto[i] && !map.hasLayer(polygonAuto[i])) polygonAuto[i].addTo(map);
    }
    updateSidebar();
}

function hideAllAutoNotams() {
    if (!dict || !dict.NUM) return;
    for (let i = 0; i < dict.NUM; i++) {
        visibleState[i] = false;
        if (polygonAuto[i] && map.hasLayer(polygonAuto[i])) map.removeLayer(polygonAuto[i]);
    }
    updateSidebar();
}

function setTimelineCollapsed(collapsed) {
    const wrap = document.getElementById('miniTimelineWrap');
    const btn = document.getElementById('btnToggleTimeline');
    if (!wrap) return;
    wrap.classList.toggle('is-collapsed', Boolean(collapsed));
    if (btn) {
        btn.setAttribute('aria-expanded', String(!collapsed));
    }
}

// Wire Inspector Header, Tabs & Search Controls
document.addEventListener('DOMContentLoaded', () => {
    syncDrawerLayoutState();

    let lastTimelineMobile = window.innerWidth <= 768;
    setTimelineCollapsed(lastTimelineMobile);

    document.getElementById('btnToggleTimeline')?.addEventListener('click', () => {
        const wrap = document.getElementById('miniTimelineWrap');
        if (!wrap) return;
        setTimelineCollapsed(!wrap.classList.contains('is-collapsed'));
    });

    window.addEventListener('resize', () => {
        syncBottomRightClearance();
        const isMobileNow = window.innerWidth <= 768;
        if (isMobileNow !== lastTimelineMobile) {
            lastTimelineMobile = isMobileNow;
            setTimelineCollapsed(isMobileNow);
        }
    });
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(syncBottomRightClearance);
        const dock = document.getElementById('commandDock');
        const br = document.querySelector('#allmap .leaflet-bottom.leaflet-right');
        if (dock) ro.observe(dock);
        if (br) ro.observe(br);
    }
    setTimeout(syncBottomRightClearance, 120);

    document.querySelectorAll('.seg-tab[data-tab]').forEach(btn => {
        btn.addEventListener('click', () => switchInspectorTab(btn.dataset.tab));
    });

    document.getElementById('btnCollapseDrawer')?.addEventListener('click', () => toggleInspectorDrawer(false));
    document.getElementById('inspectorExpandBtn')?.addEventListener('click', () => toggleInspectorDrawer(true));

    const searchInput = document.getElementById('liveSearchInput');
    const clearBtn = document.getElementById('btnClearSearch');
    if (searchInput) {
        searchInput.addEventListener('input', () => {
            liveSearchQuery = searchInput.value;
            if (clearBtn) clearBtn.style.display = liveSearchQuery ? 'inline-flex' : 'none';
            updateSidebar();
        });
    }
    if (clearBtn && searchInput) {
        clearBtn.addEventListener('click', () => {
            searchInput.value = '';
            liveSearchQuery = '';
            clearBtn.style.display = 'none';
            updateSidebar();
        });
    }

    document.getElementById('btnShowAllAuto')?.addEventListener('click', showAllAutoNotams);
    document.getElementById('btnHideAllAuto')?.addEventListener('click', hideAllAutoNotams);
});
