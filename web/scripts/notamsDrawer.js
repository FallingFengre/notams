// ==========================================================================
// NOTAMS · Manual NOTAM / Circle / Sector / Maritime Tactical Plotting Workbench
// Backend POST /api/parse_manual (AreaGeometry + NotamParser) + Offline Fallback
// ==========================================================================

var manualNotams = [];
var manualVisibleState = {};
var manualPolygons = [];
var manualSeqCounter = 0;

const MANUAL_PRESETS = {
    single: [
        'A2418/26 NOTAMN',
        'Q) ZLHW/QWMLW/IV/BO /W /000/999/3915N09628E042',
        'A) ZLHW B) 2611290400 C) 2611290630',
        'E) A TEMPORARY DANGER AREA ESTABLISHED DUE TO AEROSPACE FLIGHT ACTIVITY',
        'BOUNDED BY: N392852E0955438-N385637E0955854-N390118E0970056-N393335E0965708',
        'VERTICAL LIMITS: SFC-UNL.',
        'F) SFC G) UNL',
    ].join('\n'),

    multi: [
        'B3628/26 NOTAMN',
        'Q) RPHI/QWMLW/IV/BO /W /000/999/1855N12210E180',
        'A) RPHI B) 2611290500 C) 2611290900',
        'D) 0500-0900',
        'E) SPECIAL OPS (AEROSPACE FLT ACT) WILL BE CONDUCTED.',
        'EST FALL AREA 1 OF UNBURNED DEBRIS WI:',
        '193600N 1183100E - 193300N 1193400E - 190600N 1193300E - 190900N 1183000E.',
        'EST FALL AREA 2 OF UNBURNED DEBRIS WI:',
        '191100N 1241800E - 190500N 1251500E - 183900N 1251200E - 184400N 1241600E.',
        'F) SFC G) UNL',
    ].join('\n'),

    circle: [
        'A0812/26 NOTAMN',
        'Q) ZGZU/QWMLW/IV/BO /W /000/999/2108N11241E025',
        'A) ZGZU B) 2611290600 C) 2611291000',
        'E) CHINA ROCKET LAUNCH DANGER AREA WITHIN A CIRCLE',
        'CENTERED AT N210800E1124100 WITH RADIUS OF 25NM.',
        'VERTICAL LIMITS: SFC-UNL.',
        'F) SFC G) UNL',
    ].join('\n'),
};

function toggleManualDrawer() {
    switchInspectorTab('manual');
}

function formatPointStandardToken(lat, lng) {
    let normLng = ((lng + 180) % 360 + 360) % 360 - 180;
    function dmsDigits(val, padD) {
        const secTotal = Math.round(Math.abs(val) * 3600);
        const d = Math.floor(secTotal / 3600);
        const m = Math.floor((secTotal % 3600) / 60);
        const s = secTotal % 60;
        return `${String(d).padStart(padD, '0')}${String(m).padStart(2, '0')}${String(s).padStart(2, '0')}`;
    }
    return `${lat >= 0 ? 'N' : 'S'}${dmsDigits(lat, 2)}${normLng >= 0 ? 'E' : 'W'}${dmsDigits(normLng, 3)}`;
}

// Offline client-side multi-format fallback (polygon + circle) if backend API is unavailable
function parseManualFallbackClient(rawText) {
    const cleaned = String(rawText || '').replace(/\{[^}]+\}|%[^%]+%/g, ' ').trim();
    if (!cleaned) throw new Error('请输入航警报文或坐标串');

    const codeMatch = cleaned.toUpperCase().match(/\b([A-Z]\d{4}\/\d{2})\b/);
    const msaMatch = cleaned.match(/([\u4e00-\u9fa5]{1,2}航警\d+(?:\/\d+)?)/);
    const baseCode = codeMatch ? codeMatch[1] : msaMatch ? msaMatch[1] : 'CUSTOM';
    const sourceType = msaMatch ? 'MSA_NAV' : 'ICAO_NOTAM';
    const fir = AeroGeo.extractFir(cleaned, baseCode);

    const timeMatch = cleaned.toUpperCase().match(/(\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4}\s+UNTIL\s+\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4})/);
    const timeStr = timeMatch ? timeMatch[1] : '';

    const unitMap = { NM: 1852, KM: 1000, M: 1, '海里': 1852, '公里': 1000, '千米': 1000, '米': 1 };
    const circleMatch = cleaned.toUpperCase().match(
        /CENT(?:ER|RE)(?:ED|D)?\s*(?:(?:AT|ON)\s*)?(?:POSITION\s*)?([NS]\s*\d{4,6}\s*[EW]\s*\d{5,7}|\d{4,6}\s*[NS]\s*\d{5,7}\s*[EW])[\s,]*(?:WITH\s+)?(?:A\s+)?RADIUS\s*(?:OF\s*)?(\d+(?:\.\d+)?)\s*(NM|KM|M|海里|公里|千米|米)/i
    );
    if (circleMatch) {
        const centerPt = AeroGeo.parseCoordToken(circleMatch[1]);
        const unit = circleMatch[3].toUpperCase();
        const radiusMeters = parseFloat(circleMatch[2]) * (unitMap[unit] || unitMap[circleMatch[3]] || 1000);
        if (centerPt && radiusMeters > 0) {
            const geom = {
                type: 'circle',
                center: centerPt,
                radiusMeters,
                coordinates: Array.from({ length: 72 }, (_, k) => {
                    const p = AeroGeo.destinationPoint(centerPt[0], centerPt[1], radiusMeters, k * 5);
                    return formatPointStandardToken(p[0], p[1]);
                }).join('-'),
            };
            const desc = AeroGeo.describeGeometry(geom, geom.coordinates);
            return {
                success: true,
                parser: 'ClientFallback',
                items: [{
                    code: baseCode,
                    base_code: baseCode,
                    fir,
                    time: timeStr,
                    altitude: msaMatch ? '海面 SFC' : '0 ~ INF 米',
                    geometry: geom,
                    geometry_type: 'circle',
                    center: centerPt,
                    radius_meters: radiusMeters,
                    coordinates: geom.coordinates,
                    latlngs: desc.latlngs,
                    vertex_count: 1,
                    area_km2: desc.areaKm2,
                    antimeridian_wrapped: desc.latlngs.some(p => p[1] > 180),
                    repaired: false,
                    source_type: sourceType,
                }],
            };
        }
    }

    const groups = [];
    const ddmRe = /(\d{1,2})-(\d{1,2})\.(\d{1,3})\s*([NS])[\s/,;、\-]*(\d{1,3})-(\d{1,2})\.(\d{1,3})\s*([EW])/gi;
    const ddmMatches = [...cleaned.matchAll(ddmRe)];
    if (ddmMatches.length >= 3) {
        let cur = [];
        let lastEnd = null;
        for (const m of ddmMatches) {
            if (lastEnd !== null && m.index - lastEnd > 45) {
                if (cur.length >= 3) groups.push(cur);
                cur = [];
            }
            lastEnd = m.index + m[0].length;
            const lat = (parseInt(m[1], 10) + parseFloat(`${m[2]}.${m[3]}`) / 60) * (m[4].toUpperCase() === 'N' ? 1 : -1);
            const lng = (parseInt(m[5], 10) + parseFloat(`${m[6]}.${m[7]}`) / 60) * (m[8].toUpperCase() === 'E' ? 1 : -1);
            cur.push([lat, lng]);
        }
        if (cur.length >= 3) groups.push(cur);
    }

    if (groups.length === 0) {
        const tokenRe = /([NS]\s*\d{4,6}(?:\.\d+)?\s*[EW]\s*\d{5,7}(?:\.\d+)?|\d{4,6}(?:\.\d+)?\s*[NS][\s\-]*\d{5,7}(?:\.\d+)?\s*[EW])/gi;
        const matches = [...cleaned.matchAll(tokenRe)];
        let cur = [];
        let prevEnd = null;
        for (const m of matches) {
            if (prevEnd !== null && m.index - prevEnd > 28) {
                if (cur.length >= 3) groups.push(cur);
                cur = [];
            }
            prevEnd = m.index + m[0].length;
            const pt = AeroGeo.parseCoordToken(m[0]);
            if (pt) cur.push(pt);
        }
        if (cur.length >= 3) groups.push(cur);
    }

    const items = [];
    const multi = groups.length > 1;
    groups.forEach((grp, i) => {
        const latlngs = AeroGeo.unwrapAndRepairLatLngs(grp);
        if (latlngs.length < 3) return;
        const metrics = AeroGeo.computeMetrics(latlngs);
        const coordsStr = latlngs.map(p => formatPointStandardToken(p[0], p[1])).join('-');
        items.push({
            code: multi ? `${baseCode}_AREA${i + 1}` : baseCode,
            base_code: baseCode,
            fir,
            time: timeStr,
            altitude: msaMatch ? '海面 SFC' : '0 ~ INF 米',
            geometry: { type: 'polygon', points: latlngs, coordinates: coordsStr },
            geometry_type: 'polygon',
            coordinates: coordsStr,
            latlngs,
            vertex_count: latlngs.length,
            area_km2: metrics.areaKm2,
            antimeridian_wrapped: latlngs.some(p => p[1] > 180),
            repaired: false,
            source_type: sourceType,
        });
    });

    if (items.length === 0) {
        throw new Error('未能提取出有效的区域几何（至少需要 3 个不共点顶点或明确的圆心与半径）');
    }
    return { success: true, parser: 'ClientFallback', items };
}

async function drawWarning(overrideText = null) {
    const inputEl = document.getElementById('warningInput');
    const colorPicker = document.getElementById('manualColorPicker');
    const btnDraw = document.getElementById('btnDrawManual');

    const text = (overrideText !== null ? overrideText : (inputEl?.value || '')).trim();
    if (!text) {
        showNotification('请先粘贴航警报文或坐标串，或点击上方示例胶囊', 'warning');
        return;
    }

    const chosenColor = normalizeHex6(colorPicker?.value || '#22d3ee');
    if (btnDraw) btnDraw.disabled = true;

    let parsedResult = null;
    try {
        const resp = await fetch('/api/parse_manual', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ raw: text }),
        });
        const body = await resp.json();
        if (!resp.ok || !body.success) {
            throw new Error(body.error || `解析失败 (${resp.status})`);
        }
        parsedResult = body;
    } catch (apiErr) {
        try {
            parsedResult = parseManualFallbackClient(text);
        } catch (fallbackErr) {
            showNotification(apiErr.message || fallbackErr.message, 'error');
            if (btnDraw) btnDraw.disabled = false;
            return;
        }
    } finally {
        if (btnDraw) btnDraw.disabled = false;
    }

    const addedPolys = [];
    const batchGroupKey = `mgrp_${++manualSeqCounter}`;

    parsedResult.items.forEach((item, idx) => {
        const uid = `manual_${Date.now()}_${manualSeqCounter}_${idx}`;
        const geometry = item.geometry || null;
        const desc = AeroGeo.describeGeometry(geometry, item.coordinates || '', item.latlngs || null);
        if (!desc.latlngs || desc.latlngs.length < 3) return;

        const displayCode = item.code && item.code !== 'CUSTOM'
            ? item.code
            : `CUSTOM-${manualSeqCounter}${parsedResult.items.length > 1 ? `-${idx + 1}` : ''}`;

        const srcKind = item.source_type === 'MSA_NAV' || item.source_type === 'MSI_NAV' ? 'MSA_NAV' : 'MANUAL';
        const meta = {
            id: uid,
            code: displayCode,
            coordinates: item.coordinates || '',
            geometry,
            geometryType: desc.geometryType,
            center: desc.center || null,
            radiusMeters: desc.radiusMeters || 0,
            envelopeLabel: desc.envelopeLabel,
            shapeBadge: desc.shapeBadge,
            time: item.time || '',
            altitude: item.altitude || '0 ~ INF 米',
            rawMessage: text,
            source: srcKind,
            isArchive: false,
            fir: item.fir || '',
            color: chosenColor,
            latlngs: desc.latlngs,
            areaKm2: item.area_km2 || desc.areaKm2,
            lengthKm: desc.lengthKm,
            widthKm: desc.widthKm,
            centroid: desc.centroid,
            vertexCount: item.vertex_count || desc.vertexCount,
        };

        const poly = createTacticalLayer(geometry, meta.coordinates, meta, uid);
        if (!poly) return;
        poly.on('mouseover', () => hoverHighlightManual(uid));
        poly.on('mouseout', () => hoverUnhighlightManual(uid));

        const record = {
            id: uid,
            CODE: displayCode,
            baseCode: parsedResult.items.length > 1 ? batchGroupKey : displayCode,
            COORDINATES: meta.coordinates,
            GEOMETRY: geometry,
            geometryType: desc.geometryType,
            envelopeLabel: desc.envelopeLabel,
            shapeBadge: desc.shapeBadge,
            TIME: meta.time,
            ALTITUDE: meta.altitude,
            FIR: meta.fir,
            SOURCE: srcKind,
            RAWMESSAGE: text,
            coords: desc.latlngs,
            color: chosenColor,
            polygon: poly,
            metrics: {
                areaKm2: meta.areaKm2,
                lengthKm: desc.lengthKm,
                widthKm: desc.widthKm,
                centroid: desc.centroid,
            },
            vertexCount: meta.vertexCount,
            antimeridianWrapped: Boolean(item.antimeridian_wrapped),
            repaired: Boolean(item.repaired),
        };

        manualNotams.unshift(record);
        manualVisibleState[uid] = true;
        manualPolygons.push(poly);
        addedPolys.push(poly);
    });

    if (addedPolys.length === 0) {
        showNotification('未能生成有效的区域图层', 'error');
        return;
    }

    updateManualList();
    rebuildTrajectoryGuides();
    if (typeof updateStatSummary === 'function') updateStatSummary();

    const nextCol = randomColor();
    if (colorPicker) colorPicker.value = nextCol;
    const swatchDot = document.getElementById('manualColorPreview');
    if (swatchDot) swatchDot.style.background = nextCol;

    const fg = L.featureGroup(addedPolys);
    const addedPts = [];
    const addedCentroids = [];
    addedPolys.forEach(p => {
        if (p._hudMeta?.latlngs) addedPts.push(...p._hudMeta.latlngs);
        if (p._hudMeta?.centroid) addedCentroids.push(p._hudMeta.centroid);
    });
    const spanInfo = AeroGeo.computeCorridorSpan(addedPts, trajectoryVisible, addedCentroids);
    if (spanInfo.isIntercontinental && window.GlobeView) {
        window.GlobeView.flyToCorridor(spanInfo);
    } else if (window.GlobeView && window.GlobeView.isActive()) {
        window.GlobeView.diveTo2DBounds(fg.getBounds(), getHudFitOptions(7));
    } else {
        map.flyToBounds(fg.getBounds(), getHudFitOptions(7));
    }

    const labelSummary = addedPolys.length > 1
        ? `已解析并绘制 ${parsedResult.base_code || ''} 共 ${addedPolys.length} 片关联区域`
        : `已解析并绘制区域 ${manualNotams[0].CODE}`;
    showNotification(labelSummary, 'success');
}

function refreshManualPolygonStyles() {
    manualNotams.forEach(item => {
        if (!item.polygon) return;
        const kind = item.SOURCE === 'MSA_NAV' ? 'marine' : 'aero';
        if (item.polygon._baseStyle) item.polygon._baseStyle.kind = kind;
        applyPolygonTacticalPattern(item.polygon, item.color, kind, false);
    });
}

function updateManualList() {
    const container = document.getElementById('manualListContainer');
    const badge = document.getElementById('badgeManualCount');
    if (badge) badge.textContent = String(manualNotams.length);
    if (!container) return;

    if (manualNotams.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-title">暂无手动绘区</div>
                <div class="empty-state-sub">点击上方示例胶囊体验多边形/圆形落区解析，支持跨 180° 日界线连续渲染</div>
            </div>
        `;
        return;
    }

    let html = `
        <div class="filter-bar-row" style="margin-bottom:2px;">
            <span class="field-hint mono-num">已绘制 ${manualNotams.length} 片自定义区域</span>
            <div class="batch-eye-group">
                <button type="button" class="mini-action-btn" onclick="showAllManual()">全显</button>
                <button type="button" class="mini-action-btn" onclick="hideAllManual()">全隐</button>
                <button type="button" id="btnClearAllManualInline" class="mini-action-btn" onclick="removeAllManual(this)">清空</button>
            </div>
        </div>
    `;

    manualNotams.forEach(item => {
        const visible = manualVisibleState[item.id] !== false;
        const windows = AeroGeo.parseUtcWindows(item.TIME);
        const timeSummary = windows[0] ? windows[0].bjtCompact : (item.TIME || '手动绘区 · 无时间窗');
        const altShort = (item.ALTITUDE || '0 ~ INF m').replace('米', 'm');
        const shapeTag = item.shapeBadge || `${item.vertexCount} 顶点`;
        const envText = item.envelopeLabel || `${item.metrics.lengthKm}×${item.metrics.widthKm}km`;
        const flags = [
            item.antimeridianWrapped ? '跨180°日界线' : '',
            item.repaired ? '自交已修复' : '',
        ].filter(Boolean).join(' · ');

        html += `
            <article class="cluster-card" data-manual-id="${item.id}" style="--cluster-color:${item.color}; ${visible ? '' : 'opacity:0.5;'}"
                onmouseenter="hoverHighlightManual('${item.id}')"
                onmouseleave="hoverUnhighlightManual('${item.id}')">
                <div class="cluster-header" onclick="locateToManualNotam('${item.id}', true)">
                    <div class="cluster-title-wrap">
                        <label class="color-dot-picker" onclick="event.stopPropagation();">
                            <input type="color" value="${normalizeHex6(item.color)}"
                                onchange="event.stopPropagation(); changeManualColor('${item.id}', this.value)" />
                        </label>
                        <span class="zone-code mono-num">${escapeHtmlSafe(item.CODE)}</span>
                        ${item.FIR ? `<span class="fir-tag mono-num">${escapeHtmlSafe(item.FIR)}</span>` : ''}
                    </div>
                    <div class="zone-actions">
                        <button type="button" class="row-icon-btn" title="复制原始报文" onclick="event.stopPropagation(); copyManualCoords('${item.id}')">
                            ${renderZoneActionSvg('copy')}
                        </button>
                        <button type="button" class="row-icon-btn" title="${visible ? '隐藏' : '显示'}" onclick="event.stopPropagation(); toggleManualVisibility('${item.id}')">
                            ${renderZoneActionSvg('eye', visible)}
                        </button>
                        <button type="button" class="row-icon-btn danger" title="移除该绘区" onclick="event.stopPropagation(); removeManual('${item.id}')">
                            ${renderZoneActionSvg('trash')}
                        </button>
                    </div>
                </div>
                <div class="cluster-window-bar">
                    <span class="cluster-time-text mono-num">${escapeHtmlSafe(timeSummary)}</span>
                    <span class="alt-win-tag mono-num">${escapeHtmlSafe(shapeTag)}</span>
                </div>
                <div class="zone-row" onclick="locateToManualNotam('${item.id}', true)">
                    <div class="zone-metrics-line mono-num">
                        <span>${escapeHtmlSafe(altShort)}</span>
                        <span class="metric-sep">·</span>
                        <span>${AeroGeo.formatArea(item.metrics.areaKm2)}</span>
                        <span class="metric-sep">·</span>
                        <span>${escapeHtmlSafe(envText)}</span>
                        ${flags ? `<span class="metric-sep">·</span><span style="color:#34d399;">${flags}</span>` : ''}
                    </div>
                </div>
            </article>
        `;
    });

    container.innerHTML = html;
}

function hoverHighlightManual(id) {
    const item = manualNotams.find(n => n.id === id);
    if (item && item.polygon && manualVisibleState[id] !== false) {
        setSinglePolyHoverStyle(item.polygon, 'primary');
    }
    const card = document.querySelector(`.cluster-card[data-manual-id="${id}"]`);
    if (card) card.classList.add('is-linked-hover');
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight({ kind: 'manual', id });
    }
}

function hoverUnhighlightManual(id) {
    const item = manualNotams.find(n => n.id === id);
    if (item && item.polygon && manualVisibleState[id] !== false) {
        setSinglePolyHoverStyle(item.polygon, 'reset');
    }
    document.querySelectorAll('.cluster-card[data-manual-id].is-linked-hover').forEach(el => el.classList.remove('is-linked-hover'));
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight(null);
    }
}

function locateToManualNotam(id, openPopup = false) {
    const item = manualNotams.find(n => n.id === id);
    if (!item || !item.polygon) return;
    if (manualVisibleState[id] === false) {
        manualVisibleState[id] = true;
        item.polygon.addTo(map);
        rebuildTrajectoryGuides();
        updateManualList();
    }
    if (window.GlobeView && window.GlobeView.isActive()) {
        window.GlobeView.diveTo2DBounds(item.polygon.getBounds(), getHudFitOptions(7), () => {
            if (openPopup && map.hasLayer(item.polygon)) item.polygon.openPopup();
        });
        return;
    }
    map.flyToBounds(item.polygon.getBounds(), getHudFitOptions(7));
    if (openPopup) {
        setTimeout(() => {
            if (map.hasLayer(item.polygon)) item.polygon.openPopup();
        }, 680);
    }
}

function changeManualColor(id, newColor) {
    const item = manualNotams.find(n => n.id === id);
    if (!item) return;
    const clean = normalizeHex6(newColor);
    item.color = clean;
    if (item.polygon) {
        item.polygon.setStyle({ color: clean, fillColor: clean });
        if (item.polygon._baseStyle) {
            item.polygon._baseStyle.color = clean;
            item.polygon._baseStyle.fillColor = clean;
        }
        if (item.polygon._hudMeta) item.polygon._hudMeta.color = clean;
        applyPolygonTacticalPattern(item.polygon, clean, item.SOURCE === 'MSA_NAV' ? 'marine' : 'aero', false);
    }
    rebuildTrajectoryGuides();
    updateManualList();
}

function toggleManualVisibility(id) {
    const item = manualNotams.find(n => n.id === id);
    if (!item || !item.polygon) return;
    const next = manualVisibleState[id] === false;
    manualVisibleState[id] = next;
    if (next) item.polygon.addTo(map);
    else if (map.hasLayer(item.polygon)) map.removeLayer(item.polygon);
    rebuildTrajectoryGuides();
    updateManualList();
}

function copyManualCoords(id) {
    const item = manualNotams.find(n => n.id === id);
    if (!item) return;
    handleCopy(item.RAWMESSAGE || item.COORDINATES, '手动航警报文');
}

function removeManual(id) {
    const idx = manualNotams.findIndex(n => n.id === id);
    if (idx === -1) return;
    const [removed] = manualNotams.splice(idx, 1);
    if (removed.polygon && map.hasLayer(removed.polygon)) {
        map.removeLayer(removed.polygon);
    }
    delete manualVisibleState[id];
    rebuildTrajectoryGuides();
    updateManualList();
    if (typeof updateStatSummary === 'function') updateStatSummary();
    showNotification(`已移除绘区 ${removed.CODE}`, 'info');
}

function showAllManual() {
    manualNotams.forEach(item => {
        manualVisibleState[item.id] = true;
        if (item.polygon && !map.hasLayer(item.polygon)) item.polygon.addTo(map);
    });
    rebuildTrajectoryGuides();
    updateManualList();
}

function hideAllManual() {
    manualNotams.forEach(item => {
        manualVisibleState[item.id] = false;
        if (item.polygon && map.hasLayer(item.polygon)) map.removeLayer(item.polygon);
    });
    rebuildTrajectoryGuides();
    updateManualList();
}

function removeAllManual(btnEl) {
    if (manualNotams.length === 0) return;
    triggerInlineConfirm(btnEl, () => {
        manualNotams.forEach(item => {
            if (item.polygon && map.hasLayer(item.polygon)) map.removeLayer(item.polygon);
        });
        manualNotams = [];
        manualVisibleState = {};
        manualPolygons = [];
        rebuildTrajectoryGuides();
        updateManualList();
        if (typeof updateStatSummary === 'function') updateStatSummary();
        showNotification('已清空全部手动绘区', 'success');
    }, '确认清空？');
}

document.addEventListener('DOMContentLoaded', () => {
    const colorPicker = document.getElementById('manualColorPicker');
    const colorPreview = document.getElementById('manualColorPreview');
    if (colorPicker && colorPreview) {
        colorPicker.addEventListener('input', () => {
            colorPreview.style.background = colorPicker.value;
        });
    }

    document.getElementById('btnDrawManual')?.addEventListener('click', () => drawWarning());

    document.getElementById('btnPresetSingle')?.addEventListener('click', () => {
        const input = document.getElementById('warningInput');
        if (input) input.value = MANUAL_PRESETS.single;
        drawWarning(MANUAL_PRESETS.single);
    });

    document.getElementById('btnPresetMulti')?.addEventListener('click', () => {
        const input = document.getElementById('warningInput');
        if (input) input.value = MANUAL_PRESETS.multi;
        drawWarning(MANUAL_PRESETS.multi);
    });

    document.getElementById('btnPresetCircle')?.addEventListener('click', () => {
        const input = document.getElementById('warningInput');
        if (input) input.value = MANUAL_PRESETS.circle;
        drawWarning(MANUAL_PRESETS.circle);
    });
});
