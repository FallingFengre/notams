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

const manualBoundaryRules = JSON.parse(document.getElementById('manualBoundaryRules').textContent);

// Parse the pasted notice locally if the desktop service is unavailable.
function parseManualFallbackClient(rawText) {
    const cleaned = String(rawText || '').normalize('NFKC').replace(/\{[^}]*\}|%[^%]*%/g, ' ').trim();
    if (!cleaned) throw new Error('请输入航警报文或坐标串');

    const codeMatch = cleaned.toUpperCase().match(/\b([A-Z]\d{4}\/\d{2})\b/);
    const msaMatch = cleaned.match(/([\u4e00-\u9fa5]{1,2}航警\d+(?:\/\d+)?)/);
    const msiMatch = cleaned.match(/\b(?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA\s+[IVX]+)\s+\d+\/\d+/i);
    const baseCode = codeMatch?.[1] || msaMatch?.[1] || msiMatch?.[0].toUpperCase() || 'CUSTOM';
    const sourceType = msaMatch ? 'MSA_NAV' : msiMatch ? 'MSI_NAV' : 'ICAO_NOTAM';
    const fir = AeroGeo.extractFir(cleaned, baseCode);

    const timeMatch = cleaned.toUpperCase().match(/(\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4}\s+UNTIL\s+\d{1,2}\s+[A-Z]{3}\s+\d{2}:\d{2}\s+\d{4})/);
    const timeStr = timeMatch ? timeMatch[1] : '';

    const body = cleaned.match(/(?:^|[^A-Z0-9])E\)\s*([\s\S]*?)(?=\s+[FG]\)|\s+CREATED:|$)/i);
    const boundary = body?.[1] ?? (/\bQ\)/i.test(cleaned) ? '' : cleaned);
    const sections = boundary.split(new RegExp(manualBoundaryRules.areaLabel, 'i'));
    const geometries = sections.flatMap(parseManualBoundarySection);
    if (!geometries.length) {
        throw new Error('未能提取出有效的区域几何（至少需要 3 个不共点顶点或明确的圆心与半径）');
    }
    const items = geometries.map((geometry, i) => {
        const desc = AeroGeo.describeGeometry(geometry, geometry.coordinates, geometry.points);
        return {
            code: geometries.length > 1 ? `${baseCode}_AREA${i + 1}` : baseCode,
            base_code: baseCode,
            fir,
            time: timeStr,
            altitude: msaMatch || msiMatch ? '海面 SFC' : '0 ~ INF 米',
            geometry,
            geometry_type: geometry.type,
            center: geometry.center,
            radius_meters: geometry.radiusMeters,
            coordinates: geometry.coordinates,
            latlngs: desc.latlngs,
            vertex_count: desc.vertexCount,
            area_km2: desc.areaKm2,
            antimeridian_wrapped: desc.latlngs.some(p => p[1] > 180),
            repaired: false,
            source_type: sourceType,
        };
    });
    return { success: true, parser: 'ClientFallback', base_code: baseCode, items };
}

function manualCoordinateDegrees(token, width) {
    const value = token.replace(/\s/g, '');
    const fields = value.split(/[-°]/);
    const degree = Number(fields.length > 1 ? fields[0] : value.slice(0, width));
    const remainder = value.slice(width);
    const hasSeconds = fields.length === 1 && remainder.split('.')[0].length > 2;
    const minutes = Number(fields.length > 1 ? fields[1] : hasSeconds ? remainder.slice(0, 2) : remainder);
    const seconds = hasSeconds ? Number(remainder.slice(2)) : 0;
    const result = degree + minutes / 60 + seconds / 3600;
    if (minutes >= 60 || seconds >= 60 || result > (width === 2 ? 90 : 180)) {
        throw new Error('区域边界中有无效坐标');
    }
    return result;
}

function manualArcPoints(center, radius, from, to, direction) {
    const sign = direction === 'CLOCKWISE' ? 1 : -1;
    const sweep = (sign * (to - from) + 360) % 360;
    const steps = Math.max(1, Math.ceil(sweep / 5));
    return Array.from({ length: steps + 1 }, (_, i) =>
        AeroGeo.destinationPoint(...center, radius, from + sign * sweep * i / steps));
}

function parseManualCurve(section) {
    const rules = manualBoundaryRules;
    const points = [];
    const masked = section.toUpperCase().replace(/@/g, ' ').replace(
        new RegExp(rules.coordinate, 'g'), (_, ns, lat, ew, lon, lat2, ns2, lon2, ew2) => {
            points.push([manualCoordinateDegrees(lat || lat2, 2) * ((ns || ns2) === 'S' ? -1 : 1),
                manualCoordinateDegrees(lon || lon2, 3) * ((ew || ew2) === 'W' ? -1 : 1)]);
            return '@' + (points.length - 1) + '@';
        });
    const pointsIn = text => Array.from(text.matchAll(/@(\d+)@/g), m => points[Number(m[1])]);
    const coords = vertices => vertices.map(p => formatPointStandardToken(...p)).join('-');
    function appendPolygons(fragment, geometries) {
        let vertices = [], last = 0;
        function finish() {
            const ring = AeroGeo.unwrapAndRepairLatLngs(vertices);
            if (new Set(ring.map(p => p.join(','))).size >= 3) {
                geometries.push({ type: 'polygon', points: ring, coordinates: coords(ring) });
            }
            vertices = [];
        }
        for (const token of fragment.matchAll(/@(\d+)@/g)) {
            if (fragment.slice(last, token.index).replace(/\s+/g, '').length > 20) finish();
            vertices.push(points[token[1]]);
            last = token.index + token[0].length;
        }
        finish();
    }
    const radiusOf = groups => {
        const radius = Number(groups.radius) * rules.units[groups.unit];
        if (!(radius > 0 && radius < Math.PI * EARTH_RADIUS_KM * 1000)) throw new Error(rules.curveError);
        return radius;
    };
    if (new RegExp(rules.curved).test(masked)) {
        const sector = masked.match(new RegExp(rules.sector));
        if (sector && points.length === 1) {
            const {center: id, start, end, direction} = sector.groups;
            const center = points[id], radiusMeters = radiusOf(sector.groups);
            const startBearing = Number(start), endBearing = Number(end);
            if (startBearing > 360 || endBearing > 360 || startBearing % 360 === endBearing % 360) {
                throw new Error(rules.curveError);
            }
            const ring = [center, ...manualArcPoints(center, radiusMeters, startBearing, endBearing, direction)];
            return [{ type: 'sector', center, radiusMeters, startBearing, endBearing, direction,
                points: ring, vertices: [center, ring[1], ring[ring.length - 1]], coordinates: coords(ring) }];
        }
        const arc = masked.match(new RegExp(rules.arc));
        if (arc && masked.match(/\bARC\b/g).length === 1) {
            const {center: id, end: endId, direction} = arc.groups;
            const center = points[id], end = points[endId], radiusMeters = radiusOf(arc.groups);
            const before = pointsIn(masked.slice(0, arc.index)), after = pointsIn(masked.slice(arc.index + arc[0].length));
            const start = before[before.length - 1];
            if (start && (start[0] !== end[0] || start[1] !== end[1])) {
                const from = AeroGeo.initialBearingDeg(...center, ...start);
                const to = AeroGeo.initialBearingDeg(...center, ...end);
                const curve = manualArcPoints(center, radiusMeters, from, to, direction);
                const ring = [...before, ...curve.slice(1, -1), end, ...after];
                if (new Set(ring.map(p => p.join(','))).size >= 3) {
                    return [{ type: 'arcPath', center, radiusMeters, direction, points: ring,
                        vertices: [...before, end, ...after], coordinates: coords(ring) }];
                }
            }
        }
        throw new Error(rules.curveError);
    }
    const matches = rules.circles.flatMap(pattern => Array.from(masked.matchAll(new RegExp(pattern, 'g'))))
        .sort((a, b) => a.index - b.index);
    if (!matches.length) throw new Error(rules.curveError);
    const geometries = [];
    let end = 0;
    for (const match of matches) {
        if (match.index < end) continue;
        appendPolygons(masked.slice(end, match.index), geometries);
        const center = points[match.groups.point], radiusMeters = radiusOf(match.groups);
        const ring = Array.from({ length: 72 }, (_, i) => AeroGeo.destinationPoint(...center, radiusMeters, i * 5));
        geometries.push({ type: 'circle', center, radiusMeters, coordinates: coords(ring) });
        end = match.index + match[0].length;
    }
    appendPolygons(masked.slice(end), geometries);
    return geometries;
}

function parseManualBoundarySection(section) {
    if (new RegExp(manualBoundaryRules.curved, 'i').test(section) || new RegExp(manualBoundaryRules.circle, 'i').test(section)) {
        return parseManualCurve(section);
    }

    // Reject the entire invalid boundary even when the legacy scanner would skip
    // a spaced coordinate and could still build a triangle from other vertices.
    for (const m of section.toUpperCase().matchAll(new RegExp(manualBoundaryRules.coordinate, 'g'))) {
        manualCoordinateDegrees(m[2] || m[5], 2);
        manualCoordinateDegrees(m[4] || m[7], 3);
    }
    const groups = [];
    const ddmRe = /(\d{1,2})-(\d{1,2})\.(\d{1,3})\s*([NS])[\s/,;、\-]*(\d{1,3})-(\d{1,2})\.(\d{1,3})\s*([EW])/gi;
    const ddmMatches = [...section.matchAll(ddmRe)];
    if (ddmMatches.length >= 3) {
        let cur = [];
        let lastEnd = null;
        for (const m of ddmMatches) {
            if (lastEnd !== null && m.index - lastEnd > 45) {
                if (cur.length >= 3) groups.push(cur);
                cur = [];
            }
            lastEnd = m.index + m[0].length;
            const lat = manualCoordinateDegrees(`${m[1]}-${m[2]}.${m[3]}`, 2) * (m[4].toUpperCase() === 'N' ? 1 : -1);
            const lng = manualCoordinateDegrees(`${m[5]}-${m[6]}.${m[7]}`, 3) * (m[8].toUpperCase() === 'E' ? 1 : -1);
            cur.push([lat, lng]);
        }
        if (cur.length >= 3) groups.push(cur);
    }

    if (groups.length === 0) {
        const tokenRe = /([NS])\s*(\d{4,6}(?:\.\d+)?)\s*([EW])\s*(\d{5,7}(?:\.\d+)?)|(\d{4,6}(?:\.\d+)?)\s*([NS])[\s\-]*(\d{5,7}(?:\.\d+)?)\s*([EW])/gi;
        const matches = [...section.matchAll(tokenRe)];
        let cur = [];
        let prevEnd = null;
        for (const m of matches) {
            if (prevEnd !== null && m.index - prevEnd > 28) {
                if (cur.length >= 3) groups.push(cur);
                cur = [];
            }
            prevEnd = m.index + m[0].length;
            const lat = manualCoordinateDegrees(m[2] || m[5], 2) * ((m[1] || m[6]).toUpperCase() === 'S' ? -1 : 1);
            const lng = manualCoordinateDegrees(m[4] || m[7], 3) * ((m[3] || m[8]).toUpperCase() === 'W' ? -1 : 1);
            cur.push([lat, lng]);
        }
        if (cur.length >= 3) groups.push(cur);
    }

    const geometries = [];
    for (const grp of groups) {
        const latlngs = AeroGeo.unwrapAndRepairLatLngs(grp);
        if (latlngs.length < 3) continue;
        geometries.push({
            type: 'polygon',
            points: latlngs,
            coordinates: latlngs.map(p => formatPointStandardToken(p[0], p[1])).join('-'),
        });
    }
    return geometries;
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
        if (resp.status === 400 || resp.status === 422) {
            const rejection = await resp.json().catch(() => ({}));
            showNotification(rejection.error || '未识别到可绘制的区域', 'error');
            return;
        }
        const body = await resp.json();
        if (!resp.ok || !body.success) {
            throw new Error(body.error || `解析失败 (${resp.status})`);
        }
        parsedResult = body;
    } catch {
        try {
            parsedResult = parseManualFallbackClient(text);
        } catch (fallbackErr) {
            showNotification(fallbackErr.message, 'error');
            return;
        }
    } finally {
        if (btnDraw) btnDraw.disabled = false;
    }

    const addedPolys = [];
    manualSeqCounter++;

    parsedResult.items.forEach((item, idx) => {
        const uid = `manual_${Date.now()}_${manualSeqCounter}_${idx}`;
        const geometry = item.geometry || null;
        const desc = AeroGeo.describeGeometry(geometry, item.coordinates || '', item.latlngs || null);
        if (!desc.latlngs || desc.latlngs.length < 3) return;

        const displayCode = item.code && item.code !== 'CUSTOM'
            ? item.code
            : `CUSTOM-${manualSeqCounter}${parsedResult.items.length > 1 ? `-${idx + 1}` : ''}`;

        const srcKind = getSourceMeta(item.source_type).kind === 'marine' ? item.source_type : 'MANUAL';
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
    if (typeof updateStatSummary === 'function') updateStatSummary();

    const nextCol = randomColor();
    if (colorPicker) colorPicker.value = nextCol;
    const swatchDot = document.getElementById('manualColorPreview');
    if (swatchDot) swatchDot.style.background = nextCol;

    locateZoneGroup(addedPolys);

    const labelSummary = addedPolys.length > 1
        ? `已解析并绘制 ${parsedResult.base_code || ''} 共 ${addedPolys.length} 片落区`
        : `已解析并绘制区域 ${manualNotams[0].CODE}`;
    showNotification(labelSummary, 'success');
}

function refreshManualPolygonStyles() {
    manualNotams.forEach(item => {
        if (!item.polygon) return;
        const kind = getSourceMeta(item.SOURCE).kind;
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
        applyPolygonTacticalPattern(item.polygon, clean, getSourceMeta(item.SOURCE).kind, false);
    }
    window.GlobeView?.requestRender();
    updateManualList();
}

function toggleManualVisibility(id) {
    const item = manualNotams.find(n => n.id === id);
    if (!item || !item.polygon) return;
    const next = manualVisibleState[id] === false;
    manualVisibleState[id] = next;
    if (next) item.polygon.addTo(map);
    else if (map.hasLayer(item.polygon)) map.removeLayer(item.polygon);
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
    updateManualList();
    if (typeof updateStatSummary === 'function') updateStatSummary();
    showNotification(`已移除绘区 ${removed.CODE}`, 'info');
}

function showAllManual() {
    manualNotams.forEach(item => {
        manualVisibleState[item.id] = true;
        if (item.polygon && !map.hasLayer(item.polygon)) item.polygon.addTo(map);
    });
    updateManualList();
}

function hideAllManual() {
    manualNotams.forEach(item => {
        manualVisibleState[item.id] = false;
        if (item.polygon && map.hasLayer(item.polygon)) map.removeLayer(item.polygon);
    });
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
