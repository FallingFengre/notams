// ==========================================================================
// NOTAMS · WGS84 Geodesic Distance & Azimuth Ruler (HudRuler)
// Uses Karney's GeographicLib WGS84 ellipsoid inverse line + adaptive sampling
// ==========================================================================

function measureGeodesic(start, end) {
    const s = L.latLng(start);
    const e = L.latLng(end);

    // Fallback to spherical great-circle if GeographicLib script was not loaded
    if (typeof geodesic === 'undefined' || !geodesic.Geodesic) {
        const km = AeroGeo.haversineKm(s.lat, s.lng, e.lat, e.lng);
        const meters = km * 1000;
        const azimuthDeg = AeroGeo.initialBearingDeg(s.lat, s.lng, e.lat, e.lng);
        const arc = AeroGeo.greatCircleArc([s.lat, s.lng], [e.lat, longitudeNear(e.lng, s.lng)], 48)
            .map(pt => L.latLng(pt[0], pt[1]));
        const mid = arc[Math.floor(arc.length / 2)] || s;
        return {
            meters,
            km,
            nm: meters / 1852,
            azimuthDeg,
            parts: [arc],
            anchor: mid,
        };
    }

    const G = geodesic.Geodesic;
    const line = G.WGS84.InverseLine(s.lat, s.lng, e.lat, e.lng);
    const meters = line.s13 || 0;
    const azimuthDeg = ((line.azi1 || 0) % 360 + 360) % 360;

    const position = distance => {
        const p = line.Position(distance, G.STANDARD | G.LONG_UNROLL);
        return L.latLng(p.lat2, p.lon2);
    };

    const startUnrolled = position(0);
    const shift = Math.round((s.lng - startUnrolled.lng) / 360) * 360;
    const shiftedPos = distance => {
        const pt = position(distance);
        return shift ? L.latLng(pt.lat, pt.lng + shift) : pt;
    };

    const mid = shiftedPos(meters / 2);
    const points = [s];

    function sample(a, b, aMeters, bMeters, depth) {
        const half = (aMeters + bMeters) / 2;
        const m = shiftedPos(half);
        const error = L.LineUtil.pointToSegmentDistance(map.project(m), map.project(a), map.project(b));
        if (depth < 12 && (bMeters - aMeters > 250000 || error > 0.65)) {
            sample(a, m, aMeters, half, depth + 1);
            sample(m, b, half, bMeters, depth + 1);
        } else {
            points.push(b);
        }
    }

    if (meters > 1) {
        sample(s, mid, 0, meters / 2, 0);
        sample(mid, shiftedPos(meters), meters / 2, meters, 0);
    } else {
        points.push(shiftedPos(meters));
    }

    // Clip polar-cap crossings cleanly for Web Mercator
    const limit = L.Projection.SphericalMercator.MAX_LATITUDE;
    const parts = [];
    let part = [];
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const prev = points[i - 1];
        const inside = Math.abs(p.lat) <= limit;
        if (prev && inside !== (Math.abs(prev.lat) <= limit)) {
            const lat = Math.sign(inside ? prev.lat : p.lat) * limit;
            const t = (lat - prev.lat) / (p.lat - prev.lat);
            part.push(L.latLng(lat, prev.lng + t * (p.lng - prev.lng)));
            if (!inside) {
                parts.push(part);
                part = [];
            }
        }
        if (inside) part.push(p);
    }
    if (part.length) parts.push(part);

    const longest = parts.reduce((best, run) => (run.length > best.length ? run : best), []);
    const anchor = Math.abs(mid.lat) <= limit ? mid : longest[Math.floor(longest.length / 2)] || s;

    return {
        meters,
        km: meters / 1000,
        nm: meters / 1852,
        azimuthDeg,
        parts,
        anchor,
    };
}

(function initHudGeodesicRuler() {
    function setup() {
        if (!map) return;

        const container = map.getContainer();
        const btnToggle = document.getElementById('btnToggleMeasure');
        const panel = document.getElementById('measureHudPanel');
        const statusEl = document.getElementById('measureStatusTag');
        const totalEl = document.getElementById('measureTotalText');
        const listEl = document.getElementById('measureSegmentList');
        const emptyEl = document.getElementById('measureEmptyHint');
        const btnResume = document.getElementById('btnMeasureResume');
        const btnUndo = document.getElementById('btnMeasureUndo');
        const btnClear = document.getElementById('btnMeasureClear');
        const btnClose = document.getElementById('btnMeasureClose');

        if (!btnToggle || !panel || !listEl) return;

        const measurePane = map.getPane('measurement') || map.createPane('measurement');
        measurePane.style.zIndex = 620;
        measurePane.style.pointerEvents = 'none';

        const measureLabelPane = map.getPane('measureLabels') || map.createPane('measureLabels');
        measureLabelPane.style.zIndex = 650;
        measureLabelPane.style.pointerEvents = 'none';

        const passive = { pane: 'measurement', interactive: false, keyboard: false };
        const drawings = L.layerGroup();
        let previewLayers = null;
        let snapHint = null;

        let open = false;
        let picking = false;
        const routes = [];
        let activeRoute = null;
        let editing = null;
        let draft = null;
        let incident = [];
        let pointDrag = null;
        let lastPointer = null;
        let candidates = null;
        let previewFrame = 0;
        let labelFrame = 0;
        let pendingPointer = null;
        let segmentCount = 0;

        function getSegmentColors() {
            return currentBasemapMode === 'light'
                ? ['#0284c7', '#d97706', '#059669', '#7c3aed']
                : ['#22d3ee', '#fbbf24', '#34d399', '#a78bfa'];
        }

        function formatDistKm(km) {
            return km >= 100 ? `${km.toFixed(1)} km` : `${km.toFixed(2)} km`;
        }

        function formatDistNm(nm) {
            return nm >= 100 ? `${nm.toFixed(1)} NM` : `${nm.toFixed(2)} NM`;
        }

        function markerIcon(className, size) {
            return L.divIcon({
                className,
                iconSize: [size, size],
                iconAnchor: [size / 2, size / 2],
            });
        }

        const targetIcon = markerIcon('measure-target', 18);

        function clearHint() {
            if (snapHint) {
                snapHint.remove();
                snapHint = null;
            }
        }

        function showHint(target) {
            if (!target) {
                clearHint();
                return;
            }
            if (snapHint) snapHint.setLatLng(target);
            else snapHint = L.marker(target, { ...passive, icon: targetIcon }).addTo(map);
        }

        function clearTracking() {
            cancelAnimationFrame(previewFrame);
            previewFrame = 0;
            pendingPointer = null;
            clearHint();
            previewLayers?.clearLayers();
        }

        function invalidateCandidates() {
            candidates = null;
            clearTracking();
            if (editing) drawEdit(draft);
        }

        function getCandidates() {
            if (candidates) return candidates;
            candidates = [];
            map.eachLayer(layer => {
                if (!layer.isNotam) return;
                if (layer instanceof L.Circle) {
                    candidates.push(layer.getLatLng());
                } else if (typeof layer.getCenter === 'function') {
                    candidates.push(layer.getCenter());
                }
                for (const v of layer.snapVertices || []) {
                    candidates.push(L.latLng(v));
                }
            });
            return candidates;
        }

        function nearest(p, radiusPx) {
            const cursor = map.latLngToContainerPoint(p);
            let best = null;

            function consider(value, node = null) {
                if (!value) return;
                const wrapped = L.latLng(value.lat, longitudeNear(value.lng, p.lng));
                const d = cursor.distanceTo(map.latLngToContainerPoint(wrapped));
                if (d <= radiusPx && (!best || d < best.d)) {
                    best = { value: wrapped, node, d };
                }
            }

            const tail = activeRoute?.[activeRoute.length - 1];
            if (tail) consider(tail.value, tail);
            for (const route of routes) {
                for (const node of route) {
                    if (node !== editing && node !== tail) consider(node.value, node);
                }
            }
            if (!picking && !editing) return best;

            for (const target of getCandidates()) consider(target);
            for (const site of [...(launchSiteMarkers || []), ...(landingZoneMarkers || [])]) {
                if (site && map.hasLayer(site)) consider(site.getLatLng());
            }
            if (hainanMergedMarker && map.hasLayer(hainanMergedMarker)) {
                for (const site of hainanSeparateMarkers || []) {
                    if (site) consider(site.getLatLng());
                }
            }
            return best;
        }

        function layoutLabels() {
            labelFrame = 0;
            const viewport = container.getBoundingClientRect();
            const placed = [];
            for (const label of measureLabelPane.querySelectorAll('.measure-label span')) {
                const anchor = label.parentElement.getBoundingClientRect();
                if (
                    anchor.x < viewport.left ||
                    anchor.x > viewport.right ||
                    anchor.y < viewport.top ||
                    anchor.y > viewport.bottom
                ) {
                    continue;
                }
                const w = label.offsetWidth;
                const h = label.offsetHeight;
                const left = Math.max(viewport.left + 4, Math.min(anchor.x - w / 2, viewport.right - w - 4));
                for (let slot = 0; slot <= placed.length * 2 + 1; slot++) {
                    const offset = 6 + Math.floor(slot / 2) * (h + 4);
                    const top = slot % 2 ? anchor.y + offset : anchor.y - offset - h;
                    if (top < viewport.top || top + h > viewport.bottom) continue;
                    if (
                        placed.some(
                            r =>
                                left < r.right + 3 &&
                                left + w > r.left - 3 &&
                                top < r.bottom + 3 &&
                                top + h > r.top - 3
                        )
                    ) {
                        continue;
                    }
                    label.style.transform = `translate(${Math.round(left - anchor.x)}px, ${Math.round(top - anchor.y)}px)`;
                    placed.push({ left, right: left + w, top, bottom: top + h });
                    break;
                }
            }
        }

        function queueLabelLayout() {
            if (!labelFrame && open) {
                labelFrame = requestAnimationFrame(layoutLabels);
            }
        }

        map.on('moveend resize', queueLabelLayout);
        map.on('layeradd layerremove', e => {
            if (e.layer && e.layer.isNotam) invalidateCandidates();
        });
        map.on('zoomend', () => {
            invalidateCandidates();
            if (open) renderMeasurement();
        });

        function addSegment(start, end, index, group, preview = false) {
            const geo = measureGeodesic(start, end);
            const palette = getSegmentColors();
            const color = palette[index % palette.length];
            const azStr = `AZ ${String(Math.round(geo.azimuthDeg)).padStart(3, '0')}°`;
            const mapBadgeText = `${index + 1} · ${formatDistKm(geo.km)} (${formatDistNm(geo.nm)}) · ${azStr}`;
            const options = {
                ...passive,
                color,
                weight: preview ? 2.0 : 2.6,
                opacity: 0.95,
                dashArray: preview ? '6, 5' : null,
                smoothFactor: 0.5,
                className: preview ? 'measure-preview-line' : 'measure-segment-line',
            };

            if (geo.parts.length) {
                const line = L.polyline(geo.parts, options);
                repeatWorldLayer(line, line.getBounds(), (offset, style) =>
                    L.polyline(geo.parts.map(run => run.map(p => [p.lat, p.lng + offset])), style)
                ).addTo(group);
            }

            if (geo.anchor) {
                const icon = L.divIcon({
                    className: `measure-label${preview ? ' preview' : ''}`,
                    html: `<span class="mono-num" style="--segment-color:${color}">${escapeHtmlSafe(mapBadgeText)}</span>`,
                    iconSize: [0, 0],
                    iconAnchor: [0, 0],
                });
                worldMarker(geo.anchor, { ...passive, pane: 'measureLabels', icon }).addTo(group);
                queueLabelLayout();
            }

            return {
                km: geo.km,
                nm: geo.nm,
                meters: geo.meters,
                azimuthDeg: geo.azimuthDeg,
                dirZh: AeroGeo.bearingToZh(geo.azimuthDeg),
                color,
                rowText: `${formatDistKm(geo.km)} / ${formatDistNm(geo.nm)}`,
                azText: `AZ ${geo.azimuthDeg.toFixed(1)}° (${AeroGeo.bearingToZh(geo.azimuthDeg)})`,
            };
        }

        function releasePointDrag() {
            if (!pointDrag) return;
            const { id, handlers } = pointDrag;
            pointDrag = null;
            if (container.hasPointerCapture && container.hasPointerCapture(id)) {
                container.releasePointerCapture(id);
            }
            handlers.forEach(h => h.enable());
        }

        function finishPicking() {
            releasePointDrag();
            if (activeRoute && activeRoute.length < 2) {
                const idx = routes.indexOf(activeRoute);
                if (idx >= 0) routes.splice(idx, 1);
            }
            picking = false;
            activeRoute = editing = draft = null;
            renderMeasurement();
        }

        function deleteSegment(route, endIndex) {
            const parts = [route.slice(0, endIndex), route.slice(endIndex)].filter(part => part.length >= 2);
            const rIdx = routes.indexOf(route);
            if (rIdx >= 0) routes.splice(rIdx, 1, ...parts);
            if (route === activeRoute) {
                activeRoute = parts.find(part => part[part.length - 1] === route[route.length - 1]) || null;
                if (!activeRoute) picking = false;
            }
            if (editing) finishPicking();
            else renderMeasurement();
        }

        function drawEdit(value) {
            draft = value;
            previewLayers.clearLayers();
            worldMarker(value, { ...passive, icon: markerIcon('measure-point editing', 10) }).addTo(previewLayers);
            for (const { a, b, index, distSpan, azSpan } of incident) {
                const info = addSegment(
                    a === editing ? value : a.value,
                    b === editing ? value : b.value,
                    index,
                    previewLayers,
                    true
                );
                if (distSpan) distSpan.textContent = info.rowText;
                if (azSpan) azSpan.textContent = info.azText;
            }
        }

        function renderMeasurement() {
            clearTracking();
            drawings.clearLayers();
            listEl.replaceChildren();
            incident = [];
            segmentCount = 0;
            let totalMeters = 0;

            const nodes = new Set();
            const palette = getSegmentColors();

            for (const route of routes) {
                route.forEach((b, i) => {
                    nodes.add(b);
                    if (!i) return;
                    const a = route[i - 1];
                    const index = segmentCount++;
                    const color = palette[index % palette.length];

                    const li = document.createElement('li');
                    li.className = 'measure-seg-item mono-num';
                    li.style.setProperty('--segment-color', color);

                    const mainWrap = document.createElement('div');
                    mainWrap.className = 'measure-seg-main';

                    const idxTag = document.createElement('span');
                    idxTag.className = 'measure-seg-idx';
                    idxTag.textContent = `#${index + 1}`;

                    const distSpan = document.createElement('span');
                    distSpan.className = 'measure-seg-dist';

                    const azSpan = document.createElement('span');
                    azSpan.className = 'measure-seg-az';

                    mainWrap.append(idxTag, distSpan, azSpan);

                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.className = 'row-icon-btn danger';
                    delBtn.title = `删除第 ${index + 1} 段`;
                    delBtn.setAttribute('aria-label', delBtn.title);
                    delBtn.textContent = '×';
                    delBtn.onclick = () => deleteSegment(route, i);

                    li.append(mainWrap, delBtn);
                    listEl.appendChild(li);

                    if (editing === a || editing === b) {
                        const geo = measureGeodesic(a.value, b.value);
                        totalMeters += geo.meters;
                        incident.push({ a, b, index, distSpan, azSpan });
                    } else {
                        const info = addSegment(a.value, b.value, index, drawings, false);
                        totalMeters += info.meters;
                        distSpan.textContent = info.rowText;
                        azSpan.textContent = info.azText;
                    }
                });
            }

            for (const node of nodes) {
                if (node !== editing) {
                    worldMarker(node.value, { ...passive, icon: markerIcon('measure-point', 9) }).addTo(drawings);
                }
            }

            if (editing) {
                drawEdit(draft || editing.value);
            }

            const totalKm = totalMeters / 1000;
            const totalNm = totalMeters / 1852;
            if (totalEl) {
                totalEl.textContent = segmentCount > 0
                    ? `总计 ${totalKm.toLocaleString('en-US', { maximumFractionDigits: 1 })} km · ${totalNm.toLocaleString('en-US', { maximumFractionDigits: 1 })} NM`
                    : '点击航图选取测点（自动吸附发射场与顶点）';
            }

            if (emptyEl) {
                emptyEl.style.display = segmentCount === 0 ? 'block' : 'none';
            }
            listEl.style.display = segmentCount === 0 ? 'none' : 'flex';

            if (statusEl) {
                if (editing) statusEl.textContent = '拖拽调点中 · Esc 确定';
                else if (!picking) statusEl.textContent = routes.length ? '已锁定 · 拖拽测点微调' : '就绪 · 点击继续选点';
                else if (activeRoute) statusEl.textContent = '测绘中 · 右键/Esc 结束';
                else statusEl.textContent = '拾取起点';
            }

            if (btnResume) {
                btnResume.style.display = !picking && !editing ? 'inline-flex' : 'none';
            }
            if (btnUndo) btnUndo.disabled = routes.length === 0;
            if (btnClear) btnClear.disabled = routes.length === 0 && !activeRoute;

            container.classList.toggle('measure-picking', open && picking);
            container.classList.toggle('measure-dragging', open && !!pointDrag);
            if (!open) container.classList.remove('measure-editable');
            listEl.scrollTop = listEl.scrollHeight;
        }

        function setOpen(nextOpen) {
            open = Boolean(nextOpen);
            panel.style.display = open ? 'flex' : 'none';
            btnToggle.classList.toggle('active', open);
            btnToggle.setAttribute('aria-pressed', String(open));
            releasePointDrag();
            activeRoute = editing = draft = null;

            if (open) {
                if (window.GlobeView && window.GlobeView.isActive()) {
                    window.GlobeView.exit({ zoom2D: 4.5, quick: true, toast: '已切回 2D 航图以启用 WGS84 测地线精确选点' });
                }
                if (typeof closeAllPopovers === 'function') closeAllPopovers();
                if (window.isCustomSelecting && window.isCustomSelecting()) {
                    window.cancelCustomSelection();
                }
                picking = routes.length === 0;
                drawings.addTo(map);
                if (!previewLayers) previewLayers = L.layerGroup().addTo(map);
                renderMeasurement();
            } else {
                picking = false;
                clearTracking();
                if (previewLayers) {
                    previewLayers.remove();
                    previewLayers = null;
                }
                drawings.remove();
                container.classList.remove('measure-picking', 'measure-editable', 'measure-dragging');
            }
        }

        function undoLastPoint() {
            if (editing) {
                finishPicking();
                return;
            }
            const route = routes[routes.length - 1];
            if (!route) return;
            route.pop();
            if (route.length === 0) {
                routes.pop();
                activeRoute = null;
            } else if (route.length === 1 && !picking) {
                routes.pop();
                activeRoute = null;
            }
            renderMeasurement();
        }

        function clearAllRoutes() {
            routes.length = 0;
            activeRoute = editing = draft = null;
            picking = open;
            renderMeasurement();
        }

        function selectPoint(p, target = null) {
            const value = target?.value || L.latLng(p);
            if (activeRoute && target?.node && target.node === activeRoute[activeRoute.length - 1]) {
                finishPicking();
                return;
            }
            if (!activeRoute) {
                activeRoute = [];
                routes.push(activeRoute);
            }
            activeRoute.push(target?.node || { value });
            renderMeasurement();
            showHint(target?.value || null);
        }

        function commitEdit(target, value) {
            if (target?.node) {
                for (const route of routes) {
                    route.forEach((node, i) => {
                        if (node === editing) route[i] = target.node;
                    });
                }
            } else if (editing) {
                editing.value = value;
            }
            finishPicking();
        }

        const outsideMap = e =>
            e.target.closest?.('.leaflet-control, .leaflet-popup, #telemetryPill, #commandDock, .dock-popover, #inspectorDrawer, #logPanel, #measureHudPanel');

        function leaveMap() {
            clearTracking();
            container.classList.remove('measure-editable');
            if (editing) drawEdit(draft);
        }

        map.on('movestart', leaveMap);
        container.addEventListener('pointerleave', leaveMap);

        container.addEventListener('pointermove', e => {
            if (!open || outsideMap(e) || e.buttons || e.pointerType === 'touch') return;
            if (window.isCustomSelecting && window.isCustomSelecting()) return;
            pendingPointer = map.mouseEventToLatLng(e);
            if (previewFrame) return;
            previewFrame = requestAnimationFrame(() => {
                previewFrame = 0;
                if (!open || !pendingPointer || !previewLayers) return;
                const target = nearest(pendingPointer, 15);
                const end = target?.value || pendingPointer;
                showHint(target?.value);
                container.classList.toggle('measure-editable', !!target?.node && !picking && !editing);
                previewLayers.clearLayers();
                if (activeRoute && activeRoute.length > 0) {
                    const tail = activeRoute[activeRoute.length - 1];
                    if (target?.node !== tail) {
                        addSegment(tail.value, end, segmentCount, previewLayers, true);
                    }
                }
            });
        });

        container.addEventListener(
            'pointerdown',
            e => {
                if (!open || (window.isCustomSelecting && window.isCustomSelecting())) return;
                if (pointDrag) {
                    e.stopImmediatePropagation();
                    return;
                }
                if (!e.isPrimary) {
                    if (lastPointer) lastPointer.dragged = true;
                    return;
                }
                lastPointer = {
                    id: e.pointerId,
                    x: e.clientX,
                    y: e.clientY,
                    touch: e.pointerType === 'touch',
                    dragged: false,
                    handled: false,
                };
                if (e.button !== 0 || picking || editing || outsideMap(e)) return;
                const target = nearest(map.mouseEventToLatLng(e), lastPointer.touch ? 22 : 15);
                if (!target?.node) return;
                e.preventDefault();
                e.stopImmediatePropagation();
                lastPointer.dragged = true;
                const handlers = [map.dragging, map.touchZoom, map.tapHold].filter(h => h?.enabled());
                handlers.forEach(h => h.disable());
                if (container.setPointerCapture) container.setPointerCapture(e.pointerId);
                pointDrag = { id: e.pointerId, handlers };
                editing = target.node;
                renderMeasurement();
            },
            true
        );

        container.addEventListener(
            'pointermove',
            e => {
                if (!open || !lastPointer || e.pointerId !== lastPointer.id) return;
                if (Math.hypot(e.clientX - lastPointer.x, e.clientY - lastPointer.y) > (lastPointer.touch ? 10 : 4)) {
                    lastPointer.dragged = true;
                }
                if (!pointDrag) return;
                e.preventDefault();
                e.stopImmediatePropagation();
                const p = map.mouseEventToLatLng(e);
                const target = nearest(p, lastPointer.touch ? 26 : 15);
                drawEdit(target?.value || p);
                showHint(target?.value);
            },
            true
        );

        container.addEventListener(
            'pointerup',
            e => {
                if (!open) return;
                if (pointDrag) {
                    if (e.pointerId === pointDrag.id) {
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        const p = map.mouseEventToLatLng(e);
                        const target = nearest(p, lastPointer?.touch ? 26 : 15);
                        commitEdit(target, target?.value || p);
                    }
                    return;
                }
                if (
                    e.pointerType !== 'touch' ||
                    !picking ||
                    !lastPointer ||
                    e.pointerId !== lastPointer.id ||
                    lastPointer.dragged ||
                    outsideMap(e)
                ) {
                    return;
                }
                lastPointer.handled = true;
                e.preventDefault();
                e.stopImmediatePropagation();
                const p = map.mouseEventToLatLng(e);
                selectPoint(p, nearest(p, 26));
            },
            true
        );

        container.addEventListener('pointercancel', () => {
            if (pointDrag) finishPicking();
        }, true);

        container.addEventListener(
            'click',
            e => {
                if (!open || outsideMap(e)) return;
                if (window.isCustomSelecting && window.isCustomSelecting()) return;
                if (lastPointer?.handled) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    return;
                }
                if (!e.detail || lastPointer?.dragged || !map.dragging.enabled()) return;
                if (!picking) return;
                const p = map.mouseEventToLatLng(e);
                const target = nearest(p, lastPointer?.touch ? 26 : 15);
                e.stopImmediatePropagation();
                e.preventDefault();
                selectPoint(p, target);
            },
            true
        );

        container.addEventListener(
            'contextmenu',
            e => {
                if (!open || outsideMap(e)) return;
                if (pointDrag) {
                    e.preventDefault();
                    return;
                }
                if (picking && activeRoute) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    finishPicking();
                } else if (!picking && routes.length > 0) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    clearAllRoutes();
                }
            },
            true
        );

        container.addEventListener(
            'dblclick',
            e => {
                if (open && picking && !outsideMap(e)) {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                    finishPicking();
                }
            },
            true
        );

        btnToggle.addEventListener('click', () => setOpen(!open));
        btnResume?.addEventListener('click', () => {
            picking = true;
            activeRoute = null;
            renderMeasurement();
        });
        btnUndo?.addEventListener('click', undoLastPoint);
        btnClear?.addEventListener('click', clearAllRoutes);
        btnClose?.addEventListener('click', () => setOpen(false));

        window.HudRuler = {
            isOpen: () => open,
            isPicking: () => open && picking,
            toggle: force => setOpen(typeof force === 'boolean' ? force : !open),
            open: () => setOpen(true),
            close: () => setOpen(false),
            clear: clearAllRoutes,
            undo: undoLastPoint,
            addWaypoint: (lat, lng) => {
                if (!open) setOpen(true);
                picking = true;
                selectPoint(L.latLng(lat, lng), null);
            },
            finishRoute: finishPicking,
            refreshStyle: () => {
                if (open) renderMeasurement();
            },
            handleEscape: () => {
                if (!open) return false;
                if (picking || editing) {
                    if (activeRoute && activeRoute.length >= 2) {
                        finishPicking();
                    } else if (editing) {
                        finishPicking();
                    } else {
                        setOpen(false);
                    }
                    return true;
                }
                if (routes.length > 0) {
                    clearAllRoutes();
                    setOpen(false);
                    return true;
                }
                setOpen(false);
                return true;
            },
            getSummary: () => ({
                open,
                picking,
                routeCount: routes.length,
                segmentCount,
                totalText: totalEl?.textContent || '',
            }),
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setup);
    } else {
        setup();
    }
})();
