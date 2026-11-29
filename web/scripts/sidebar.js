// ==========================================================================
// NOTAMS · Unified Right Inspector Drawer, Mini Timeline & Window Clusters
// ==========================================================================

var activeInspectorTab = 'live';
var liveFilterMode = 'all';
var liveSearchQuery = '';
var isInspectorOpen = true;

function syncDrawerLayoutState() {
    const drawer = document.getElementById('inspectorDrawer');
    const expandBtn = document.getElementById('inspectorExpandBtn');
    if (!drawer) return;

    isInspectorOpen = drawer.classList.contains('open');
    document.body.classList.toggle('drawer-open', isInspectorOpen);
    if (expandBtn) {
        expandBtn.style.display = isInspectorOpen ? 'none' : 'inline-flex';
    }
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
(function initMobileBottomSheetDrag() {
    const handle = document.getElementById('inspectorDragHandle');
    const drawer = document.getElementById('inspectorDrawer');
    if (!handle || !drawer) return;

    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    function isMobile() {
        return window.innerWidth <= 768;
    }

    function clientY(e) {
        return e.touches && e.touches.length ? e.touches[0].clientY : e.clientY;
    }

    function onStart(e) {
        if (!isMobile()) return;
        dragging = true;
        startY = clientY(e);
        startHeight = drawer.getBoundingClientRect().height;
        drawer.style.transition = 'none';
        document.body.style.userSelect = 'none';
    }

    function onMove(e) {
        if (!dragging || !isMobile()) return;
        if (e.cancelable) e.preventDefault();
        const dy = clientY(e) - startY;
        const rawH = startHeight - dy;
        const maxH = Math.round(window.innerHeight * 0.86);
        const clamped = Math.max(84, Math.min(maxH, rawH));
        document.documentElement.style.setProperty('--mobile-sheet-height', `${clamped}px`);
    }

    function onEnd() {
        if (!dragging) return;
        dragging = false;
        drawer.style.transition = '';
        document.body.style.userSelect = '';

        const finalH = drawer.getBoundingClientRect().height;
        if (finalH <= 115) {
            toggleInspectorDrawer(false);
            setTimeout(() => {
                document.documentElement.style.setProperty('--mobile-sheet-height', '46vh');
            }, 280);
        }
    }

    handle.addEventListener('mousedown', onStart);
    handle.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('mouseup', onEnd);
    document.addEventListener('touchend', onEnd);

    window.addEventListener('resize', () => {
        if (!isMobile()) {
            document.documentElement.style.removeProperty('--mobile-sheet-height');
        }
    });
})();

// ==========================================================================
// Launch Window Cluster Builder & Mini Timeline Renderer
// ==========================================================================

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
        const zones = [];
        for (const code of codes) {
            const idx = codeToIdx[code];
            if (idx === undefined) continue;

            const rawMsg = dict.RAWMESSAGE?.[idx] || '';
            const source = dict.SOURCE?.[idx] || 'DAIP';
            const timeStr = dict.TIME?.[idx] || '';
            const altitude = dict.ALTITUDE?.[idx] || '0';
            const poly = polygonAuto[idx];
            const meta = poly?._hudMeta || null;
            const fir = meta?.fir || AeroGeo.extractFir(rawMsg, code);
            const windows = AeroGeo.parseUtcWindows(timeStr);
            const winState = AeroGeo.evaluateWindowState(windows, nowMs);

            // Filter by source / active status pill
            if (liveFilterMode === 'active' && !['active', 'soon', 'upcoming'].includes(winState.state)) {
                continue;
            }
            if ((liveFilterMode === 'aero' || liveFilterMode === 'faa') && !['DAIP', 'FNS_NOTAM', 'DINS', 'ICAO_NOTAM'].includes(source)) {
                continue;
            }
            if (liveFilterMode === 'msa' && !['MSA_NAV', 'MSI_NAV'].includes(source)) {
                continue;
            }

            // Filter by search query (code, FIR, source, or raw message keywords)
            if (q) {
                const hay = `${code} ${fir} ${source} ${rawMsg}`.toLowerCase();
                if (!hay.includes(q)) continue;
            }

            zones.push({
                idx,
                code,
                source,
                fir,
                timeStr,
                altitude,
                rawMsg,
                windows,
                winState,
                areaKm2: meta?.areaKm2 || 0,
                lengthKm: meta?.lengthKm || 0,
                widthKm: meta?.widthKm || 0,
                envelopeLabel: meta?.envelopeLabel || `${meta?.lengthKm || 0}×${meta?.widthKm || 0}km`,
                centroid: meta?.centroid || null,
                visible: visibleState[idx] !== false,
            });
        }

        if (zones.length === 0) continue;

        // Aggregate cluster-level window & spatial headline
        const allWindows = [];
        const seenWinKey = new Set();
        zones.forEach(z => {
            z.windows.forEach(w => {
                const wk = `${w.startMs}-${w.endMs}`;
                if (!seenWinKey.has(wk)) {
                    seenWinKey.add(wk);
                    allWindows.push(w);
                }
            });
        });

        const clusterWinState = AeroGeo.evaluateWindowState(allWindows, nowMs);
        clusterWinState.altCount = Math.max(0, ...zones.map(z => Math.max(0, z.windows.length - 1)));
        const centroids = zones.map(z => z.centroid).filter(Boolean);
        const sampleFir = zones.find(z => z.fir)?.fir || '';
        const headline = AeroGeo.inferClusterHeadline(centroids, zones.length, sampleFir);
        const color = normalizeHex6(groupColors[clusterId] || currentColorPool[0]);
        const repRawTime = zones[0].timeStr || '';
        const anyVisible = zones.some(z => z.visible);

        clusters.push({
            clusterId,
            headline,
            color,
            zones,
            allWindows,
            winState: clusterWinState,
            repRawTime,
            anyVisible,
        });
    }

    clusters.sort((a, b) => {
        if (a.winState.sortRank !== b.winState.sortRank) {
            return a.winState.sortRank - b.winState.sortRank;
        }
        return a.winState.sortTimeMs - b.winState.sortTimeMs;
    });

    return clusters;
}

function renderMiniTimeline(clusters) {
    const wrap = document.getElementById('miniTimelineWrap');
    const track = document.getElementById('miniTimelineTrack');
    const rangeLabel = document.getElementById('miniTimelineRangeLabel');
    if (!wrap || !track) return;

    const bars = [];
    clusters.forEach(cl => {
        const w = cl.winState.activeOrNextWin || cl.allWindows[0];
        if (w && w.startMs > 0 && w.endMs >= w.startMs) {
            bars.push({
                clusterId: cl.clusterId,
                headline: cl.headline,
                color: cl.color,
                startMs: w.startMs,
                endMs: Math.max(w.endMs, w.startMs + 30 * 60 * 1000),
                bjtCompact: w.bjtCompact,
            });
        }
    });

    if (bars.length === 0) {
        wrap.style.display = 'none';
        return;
    }

    wrap.style.display = 'block';
    const nowMs = Date.now();
    let minMs = Math.min(...bars.map(b => b.startMs));
    let maxMs = Math.max(...bars.map(b => b.endMs));

    // Include NOW in timeline viewport if reasonably close (within 5 days)
    if (Math.abs(nowMs - minMs) <= 5 * 86400 * 1000 || Math.abs(nowMs - maxMs) <= 5 * 86400 * 1000) {
        minMs = Math.min(minMs, nowMs - 2 * 3600 * 1000);
        maxMs = Math.max(maxMs, nowMs + 2 * 3600 * 1000);
    }

    const pad = Math.max(3600 * 1000, (maxMs - minMs) * 0.06);
    const spanStart = minMs - pad;
    const spanEnd = maxMs + pad;
    const totalSpan = Math.max(1, spanEnd - spanStart);

    function fmtAxis(ms) {
        const d = new Date(ms + 8 * 3600 * 1000);
        return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:00`;
    }

    if (rangeLabel) {
        rangeLabel.textContent = `${fmtAxis(spanStart)} ~ ${fmtAxis(spanEnd)} BJT`;
    }

    let html = '';
    bars.forEach(b => {
        const leftPct = Math.max(0, Math.min(98, ((b.startMs - spanStart) / totalSpan) * 100));
        const widthPct = Math.max(2.2, Math.min(100 - leftPct, ((b.endMs - b.startMs) / totalSpan) * 100));
        html += `<div class="timeline-seg" data-cluster-id="${b.clusterId}"
            style="left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%; background:${b.color};"
            title="${escapeHtmlSafe(b.headline)} · ${escapeHtmlSafe(b.bjtCompact)}"></div>`;
    });

    if (nowMs >= spanStart && nowMs <= spanEnd) {
        const nowPct = ((nowMs - spanStart) / totalSpan) * 100;
        html += `<div class="timeline-now-line" style="left:${nowPct.toFixed(2)}%;"></div>`;
    }

    track.innerHTML = html;

    track.querySelectorAll('.timeline-seg').forEach(seg => {
        const cid = seg.dataset.clusterId;
        seg.addEventListener('mouseenter', () => hoverHighlightCluster(cid));
        seg.addEventListener('mouseleave', () => hoverUnhighlightCluster(cid));
        seg.addEventListener('click', () => {
            flyToCluster(cid);
            const card = document.querySelector(`.cluster-card[data-cluster-id="${cid}"]`);
            if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
    });
}

function renderZoneActionSvg(kind, active = true) {
    if (kind === 'copy') {
        return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    }
    if (kind === 'locate') {
        return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/></svg>`;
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
                <div class="empty-state-title">${isSyncingLive ? '正在同步实时航警态势...' : '当前暂无活跃航警落区'}</div>
                <div class="empty-state-sub">${isSyncingLive ? '纯 HTTP 直连全球飞行情报区 (DAIP) 与中国海事局 (MSA)' : '可点击左上角刷新按钮同步，或切换至「手动绘区」解析报文'}</div>
                <div style="margin-top:10px;">
                    <button type="button" class="hud-btn hud-btn-ghost hud-btn-xs" onclick="switchInspectorTab('manual')">体验手动绘区智能解析 →</button>
                </div>
            </div>
        `;
        return;
    }

    const clusters = buildLiveClusters();
    renderMiniTimeline(clusters);

    if (clusters.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-title">无匹配的筛选结果</div>
                <div class="empty-state-sub">请尝试清除搜索词或切换上方来源胶囊</div>
            </div>
        `;
        return;
    }

    let html = '';
    clusters.forEach(cl => {
        const primaryWin = cl.winState.activeOrNextWin || cl.allWindows[0];
        const winSummary = primaryWin ? `${primaryWin.bjtCompact} (${primaryWin.utcCompact})` : '时间待确认';
        const altTag = cl.winState.altCount > 0 ? `<span class="alt-win-tag mono-num">+${cl.winState.altCount} 备用</span>` : '';

        let rowsHtml = '';
        cl.zones.forEach(z => {
            const srcMeta = getSourceMeta(z.source);
            const altShort = !z.altitude || z.altitude === '0'
                ? (srcMeta.kind === 'marine' ? 'SFC 海面' : '0 ~ INF m')
                : z.altitude.replace('米', 'm');

            rowsHtml += `
                <div class="zone-row ${z.visible ? '' : 'is-hidden'}" data-live-idx="${z.idx}"
                    onmouseenter="hoverHighlightNotam(${z.idx}, false)"
                    onmouseleave="hoverUnhighlightNotam(${z.idx})"
                    onclick="locateToNotam(${z.idx}, true)">
                    <div class="zone-main">
                        <div class="zone-top-line">
                            <span class="zone-code mono-num">${escapeHtmlSafe(z.code)}</span>
                            <span class="src-pill ${srcMeta.pillClass}">${srcMeta.label}</span>
                            ${z.fir ? `<span class="fir-tag mono-num">${escapeHtmlSafe(z.fir)}</span>` : ''}
                        </div>
                        <div class="zone-metrics-line mono-num">
                            <span class="metric-chip">${escapeHtmlSafe(altShort)}</span>
                            <span class="metric-sep">·</span>
                            <span class="metric-chip">${AeroGeo.formatArea(z.areaKm2)}</span>
                            <span class="metric-sep">·</span>
                            <span class="metric-chip">${escapeHtmlSafe(z.envelopeLabel || `${z.lengthKm}×${z.widthKm}km`)}</span>
                        </div>
                    </div>
                    <div class="zone-actions">
                        <button type="button" class="row-icon-btn" title="复制原始报文" onclick="event.stopPropagation(); copyRaw(${z.idx})">
                            ${renderZoneActionSvg('copy')}
                        </button>
                        <button type="button" class="row-icon-btn" title="飞跃定位并查看详情" onclick="event.stopPropagation(); locateToNotam(${z.idx}, true)">
                            ${renderZoneActionSvg('locate')}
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
                        <label class="color-dot-picker" title="调整该发射窗口组颜色" onclick="event.stopPropagation();">
                            <input type="color" value="${cl.color}"
                                onchange="event.stopPropagation(); changeClusterColor('${cl.clusterId}', this.value)" />
                        </label>
                        <span class="cluster-title">${escapeHtmlSafe(cl.headline)}</span>
                    </div>
                    <div class="cluster-head-right">
                        <span class="win-badge mono-num js-live-countdown ${cl.winState.badgeClass}" data-raw-time="${escapeHtmlSafe(cl.repRawTime)}">
                            ${escapeHtmlSafe(cl.winState.badgeText)}
                        </span>
                        <button type="button" class="row-icon-btn" title="整组飞跃定位" onclick="event.stopPropagation(); flyToCluster('${cl.clusterId}')">
                            ${renderZoneActionSvg('locate')}
                        </button>
                        <button type="button" class="row-icon-btn" title="${cl.anyVisible ? '整组隐藏' : '整组显示'}" onclick="event.stopPropagation(); toggleClusterVisibility('${cl.clusterId}')">
                            ${renderZoneActionSvg('eye', cl.anyVisible)}
                        </button>
                    </div>
                </div>
                <div class="cluster-window-bar">
                    <span class="cluster-time-text mono-num">${escapeHtmlSafe(winSummary)}</span>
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
    const allPts = [];
    const centroids = [];
    dict.CODE.forEach((c, idx) => {
        if (codes.includes(c) && polygonAuto[idx]) {
            if (visibleState[idx] === false) {
                visibleState[idx] = true;
                polygonAuto[idx].addTo(map);
            }
            const poly = polygonAuto[idx];
            polys.push(poly);
            if (poly._hudMeta?.latlngs) allPts.push(...poly._hudMeta.latlngs);
            if (poly._hudMeta?.centroid) centroids.push(poly._hudMeta.centroid);
        }
    });
    if (polys.length > 0) {
        rebuildTrajectoryGuides();
        updateSidebar();
        const spanInfo = AeroGeo.computeCorridorSpan(allPts, trajectoryVisible, centroids);
        if (spanInfo.isIntercontinental && window.GlobeView) {
            window.GlobeView.flyToCorridor(spanInfo);
        } else {
            const fg = L.featureGroup(polys);
            if (window.GlobeView && window.GlobeView.isActive()) {
                window.GlobeView.diveTo2DBounds(fg.getBounds(), getHudFitOptions(7));
            } else {
                map.flyToBounds(fg.getBounds(), getHudFitOptions(7));
            }
        }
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
    rebuildTrajectoryGuides();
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
    rebuildTrajectoryGuides();
    updateSidebar();
}

function locateToNotam(index, openPopup = false) {
    if (!dict || index >= dict.NUM) return;
    const poly = polygonAuto[index];
    if (!poly) return;
    if (visibleState[index] === false) {
        visibleState[index] = true;
        poly.addTo(map);
        rebuildTrajectoryGuides();
        updateSidebar();
    }
    if (window.GlobeView && window.GlobeView.isActive()) {
        window.GlobeView.diveTo2DBounds(poly.getBounds(), getHudFitOptions(7), () => {
            if (openPopup && map.hasLayer(poly)) poly.openPopup();
        });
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
    rebuildTrajectoryGuides();
    updateSidebar();
}

function hideAllAutoNotams() {
    if (!dict || !dict.NUM) return;
    for (let i = 0; i < dict.NUM; i++) {
        visibleState[i] = false;
        if (polygonAuto[i] && map.hasLayer(polygonAuto[i])) map.removeLayer(polygonAuto[i]);
    }
    rebuildTrajectoryGuides();
    updateSidebar();
}

// Wire Inspector Header, Tabs, Search & Filter Controls
document.addEventListener('DOMContentLoaded', () => {
    syncDrawerLayoutState();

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

    document.querySelectorAll('#liveFilterBar .filter-pill').forEach(pill => {
        pill.addEventListener('click', () => {
            liveFilterMode = pill.dataset.filter || 'all';
            document.querySelectorAll('#liveFilterBar .filter-pill').forEach(p => p.classList.toggle('active', p === pill));
            updateSidebar();
        });
    });

    document.getElementById('btnShowAllAuto')?.addEventListener('click', showAllAutoNotams);
    document.getElementById('btnHideAllAuto')?.addEventListener('click', hideAllAutoNotams);
});
