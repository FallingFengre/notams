// ==========================================================================
// NOTAMS · Manual NOTAM / Circle / Sector / Maritime Tactical Plotting Workbench
// Backend POST /api/parse_manual (AreaGeometry + NotamParser) + Offline Fallback
// ==========================================================================

var manualNotams = [];
var manualVisibleState = {};
var manualPolygons = [];
var manualSeqCounter = 0;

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
    const geometries = sections.flatMap((section, index) => {
        const areas = parseManualBoundarySection(section);
        if (index && !areas.length) throw new Error(manualBoundaryRules.polygonError + ' 请核对是否含有无效坐标。');
        return areas;
    });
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
    const symbolic = /[′'分]/.test(value);
    const fields = symbolic ? value.match(/\d+(?:\.\d+)?/g) : value.split(/[-°]/);
    const degree = Number(fields.length > 1 ? fields[0] : value.slice(0, width));
    const remainder = value.slice(width);
    const hasSeconds = fields.length === 1 && remainder.split('.')[0].length > 2;
    const minutes = Number(fields.length > 1 ? (fields[1] || 0) : hasSeconds ? remainder.slice(0, 2) : remainder);
    const seconds = fields.length > 2 ? Number(fields[2] || 0) : hasSeconds ? Number(remainder.slice(2)) : 0;
    const result = degree + minutes / 60 + seconds / 3600;
    if (minutes >= 60 || seconds >= 60 || result > (width === 2 ? 90 : 180)) {
        throw new Error(manualBoundaryRules.coordinateError);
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

function parseManualBoundarySection(section) {
    const rules = manualBoundaryRules;
    const points = [];
    const boundary = section
        .toUpperCase()
        .replace(/北纬/g, ' N')
        .replace(/南纬/g, ' S')
        .replace(/东经/g, ' E')
        .replace(/西经/g, ' W')
        .replace(/@/g, ' ')
        .replace(new RegExp(rules.noticeOrRouteId, 'g'), '|');
    const masked = boundary.replace(
        new RegExp(rules.coordinate, 'g'), (_, ns, lat, ew, lon, lat2, ns2, lon2, ew2) => {
            points.push([manualCoordinateDegrees(lat || lat2, 2) * ((ns || ns2) === 'S' ? -1 : 1),
                manualCoordinateDegrees(lon || lon2, 3) * ((ew || ew2) === 'W' ? -1 : 1)]);
            return '@' + (points.length - 1) + '@';
        });
    const remainder = new RegExp(rules.vertexRemainder);
    const orphan = new RegExp(rules.orphanNumber);
    for (const [run] of masked.matchAll(new RegExp(rules.coordinateRun, 'g'))) {
        if (run.includes('@') && (orphan.test(run) || remainder.test(run.replace(/@\d+@/g, '')))) {
            throw new Error(rules.coordinateError);
        }
    }
    const pointsIn = text => Array.from(text.matchAll(/@(\d+)@/g), m => points[Number(m[1])]);
    const coords = vertices => vertices.map(p => formatPointStandardToken(...p)).join('-');
    function appendPolygons(fragment, geometries) {
        let vertices = [], last = 0;
        function finish() {
            if (!vertices.length) return;
            const ring = AeroGeo.unwrapAndRepairLatLngs(vertices);
            if (new Set(ring.map(p => p.join(','))).size < 3) throw new Error(rules.polygonError);
            geometries.push({ type: 'polygon', points: ring, coordinates: coords(ring) });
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
    const overlaps = (s, e, list) => list.some(([os, oe]) => s < oe && e > os);
    const buildCircle = (center, radiusMeters) => {
        if (!(radiusMeters > 0 && radiusMeters < Math.PI * EARTH_RADIUS_KM * 1000)) return null;
        const ring = Array.from({ length: 72 }, (_, i) => AeroGeo.destinationPoint(...center, radiusMeters, i * 5));
        return { type: 'circle', center, radiusMeters, coordinates: coords(ring) };
    };
    const buildSector = (center, radiusMeters, startBearing, endBearing, direction, innerRadius = 0) => {
        if (!(radiusMeters > 0 && radiusMeters < Math.PI * EARTH_RADIUS_KM * 1000 && innerRadius >= 0 && innerRadius < radiusMeters)) return null;
        if (startBearing < 0 || startBearing > 360 || endBearing < 0 || endBearing > 360 || startBearing % 360 === endBearing % 360) return null;
        const outerArc = manualArcPoints(center, radiusMeters, startBearing, endBearing, direction);
        let ring, keyVertices;
        if (innerRadius > 0) {
            const innerArc = manualArcPoints(center, innerRadius, startBearing, endBearing, direction).reverse();
            ring = [...outerArc, ...innerArc];
            keyVertices = [outerArc[0], outerArc[outerArc.length - 1], innerArc[0], innerArc[innerArc.length - 1]];
        } else {
            ring = [center, ...outerArc];
            keyVertices = [center, outerArc[0], outerArc[outerArc.length - 1]];
        }
        const geom = {
            type: 'sector', center, radiusMeters, startBearing, endBearing, direction,
            points: ring, vertices: keyVertices, coordinates: coords(ring),
        };
        if (innerRadius > 0) geom.innerRadiusMeters = innerRadius;
        return geom;
    };

    const curvedSpans = [];
    const occupied = [];

    // 1. English sectors
    for (const m of masked.matchAll(new RegExp(rules.sector, 'g'))) {
        const s = m.index, e = s + m[0].length;
        if (overlaps(s, e, occupied)) continue;
        const g = buildSector(points[m.groups.center], radiusOf(m.groups), Number(m.groups.start), Number(m.groups.end), m.groups.direction);
        if (g) { curvedSpans.push([s, e, g]); occupied.push([s, e]); }
    }

    // 2. English arcPath
    const arc = masked.match(new RegExp(rules.arc));
    if (arc && !curvedSpans.length && (masked.match(/\bARC\b/g) || []).length === 1) {
        const { center: id, end: endId, direction } = arc.groups;
        const center = points[id], end = points[endId], radiusMeters = radiusOf(arc.groups);
        const before = pointsIn(masked.slice(0, arc.index)), after = pointsIn(masked.slice(arc.index + arc[0].length));
        const start = before[before.length - 1];
        if (start && (start[0] !== end[0] || start[1] !== end[1])) {
            const from = AeroGeo.initialBearingDeg(...center, ...start);
            const to = AeroGeo.initialBearingDeg(...center, ...end);
            const curve = manualArcPoints(center, radiusMeters, from, to, direction);
            const ring = [...before, ...curve.slice(1, -1), end, ...after];
            if (new Set(ring.map(p => p.join(','))).size >= 3) {
                return [{
                    type: 'arcPath', center, radiusMeters, direction, points: ring,
                    vertices: [...before, end, ...after], coordinates: coords(ring),
                }];
            }
        }
    }

    // 3. English circles
    for (const pattern of rules.circles.slice(0, 2)) {
        for (const m of masked.matchAll(new RegExp(pattern, 'g'))) {
            const s = m.index, e = s + m[0].length;
            if (overlaps(s, e, occupied)) continue;
            const g = buildCircle(points[m.groups.point], radiusOf(m.groups));
            if (g) { curvedSpans.push([s, e, g]); occupied.push([s, e]); }
        }
    }

    // 4. General Chinese circles & sectors (clause-order independent)
    if (rules.zhCenter && rules.zhRadius) {
        const tokens = [];
        const tokenSpans = [];
        const addTok = (pat, kind) => {
            if (!pat) return;
            for (const m of masked.matchAll(new RegExp(pat, 'g'))) {
                const s = m.index, e = s + m[0].length;
                if (overlaps(s, e, occupied) || overlaps(s, e, tokenSpans)) continue;
                tokenSpans.push([s, e]);
                tokens.push({ s, e, kind, m });
            }
        };
        addTok(rules.zhCenter, 'center');
        addTok(rules.zhRadiusRange, 'radius_range');
        addTok(rules.zhRadius, 'radius');
        addTok(rules.zhBearing, 'bearing');
        if (masked.includes('扇形')) addTok(rules.zhBearingImplicit, 'bearing');
        tokens.sort((a, b) => a.s - b.s);

        const sentBreak = new RegExp(rules.zhSentenceBreak);
        const shapeBreak = new RegExp(rules.zhShapeBreak);
        const tailRe = new RegExp(rules.zhShapeTail);
        const groups = [];
        let cur = null;
        for (const t of tokens) {
            const attrKey = t.kind === 'radius_range' ? 'radius' : t.kind;
            let startNew = !cur;
            if (cur) {
                const gap = masked.slice(cur.e, t.s);
                const complete = cur.attrs.center && cur.attrs.radius;
                if (cur.attrs[attrKey] || sentBreak.test(gap) || /@\d+@/.test(gap) || (complete && shapeBreak.test(gap)) || gap.trim().length > 36) {
                    startNew = true;
                }
            }
            if (startNew) {
                cur = { s: t.s, e: t.e, attrs: { [attrKey]: t } };
                groups.push(cur);
            } else {
                cur.e = t.e;
                cur.attrs[attrKey] = t;
            }
        }
        let lastCenter = null, lastEnd = 0;
        for (const grp of groups) {
            const tailM = masked.slice(grp.e).match(tailRe);
            const tailKind = tailM?.groups?.kind || tailM?.groups?.kind2 || '';
            const endPos = grp.e + (tailM?.[0]?.length || 0);
            const spanText = masked.slice(grp.s, endPos);
            let center = null;
            if (grp.attrs.center) {
                const cg = grp.attrs.center.m.groups;
                center = points[Number(cg.pt1 ?? cg.pt2)];
            } else if (lastCenter) {
                const gapPrev = masked.slice(lastEnd, grp.s);
                if (!sentBreak.test(gapPrev) && !/@\d+@/.test(gapPrev)) center = lastCenter;
            }
            if (!center || !grp.attrs.radius) continue;
            let radius = 0, innerRadius = 0;
            const rt = grp.attrs.radius;
            if (rt.kind === 'radius_range') {
                const rg = rt.m.groups;
                const uOut = rg.uout, uIn = rg.uin || uOut;
                innerRadius = Number(rg.rin) * rules.units[uIn];
                radius = Number(rg.rout) * rules.units[uOut];
            } else {
                const rg = rt.m.groups;
                radius = Number(rg.r1 ?? rg.r2) * rules.units[rg.u1 ?? rg.u2];
            }
            let geom = null;
            if (grp.attrs.bearing) {
                const bg = grp.attrs.bearing.m.groups;
                const dirTok = bg.dir1 || bg.dir2 || bg.dir3 || '';
                const direction = dirTok.includes('逆时针') ? 'COUNTERCLOCKWISE' : 'CLOCKWISE';
                geom = buildSector(center, radius, Number(bg.start), Number(bg.end), direction, innerRadius);
            } else if (tailKind !== '扇形' && !spanText.includes('扇形') && innerRadius === 0) {
                geom = buildCircle(center, radius);
            }
            if (geom) {
                curvedSpans.push([grp.s, endPos, geom]);
                occupied.push([grp.s, endPos]);
                lastCenter = center;
                lastEnd = endPos;
            }
        }
    }

    curvedSpans.sort((a, b) => a[0] - b[0]);
    let rem = '', cpos = 0;
    for (const [s, e] of curvedSpans) { rem += ' ' + masked.slice(cpos, s); cpos = e; }
    rem += ' ' + masked.slice(cpos);
    if (new RegExp(rules.curved).test(rem) || (!curvedSpans.length && new RegExp(rules.circle).test(rem))) {
        throw new Error(rules.curveError);
    }

    const geometries = [];
    let end = 0;
    for (const [s, e, geom] of curvedSpans) {
        if (s < end) continue;
        appendPolygons(masked.slice(end, s), geometries);
        geometries.push(geom);
        end = e;
    }
    appendPolygons(masked.slice(end), geometries);
    return geometries;
}

async function drawWarning(overrideText = null) {
    const inputEl = document.getElementById('warningInput');
    const colorPicker = document.getElementById('manualColorPicker');
    const btnDraw = document.getElementById('btnDrawManual');

    const text = (overrideText !== null ? overrideText : (inputEl?.value || '')).trim();
    if (!text) {
        showNotification('请先粘贴航警报文或坐标串', 'warning');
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
                <div class="empty-state-title">暂无手动绘制航警</div>
            </div>
        `;
        return;
    }

    let html = `
        <div class="filter-bar-row" style="margin-bottom:2px;">
            <span class="field-hint mono-num">已绘制 ${manualNotams.length} 条</span>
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
        const timeSummary = formatZoneTimeLine(windows, item.TIME);
        const firBadge = item.FIR ? `<span class="fir-tag mono-num">飞航情报区 ${escapeHtmlSafe(item.FIR)}</span>` : '';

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
                        ${firBadge}
                    </div>
                    <div class="zone-actions">
                        <button type="button" class="row-icon-btn" title="复制原始报文" onclick="event.stopPropagation(); copyManualCoords('${item.id}')">
                            ${renderZoneActionSvg('copy')}
                        </button>
                        <button type="button" class="row-icon-btn" title="${visible ? '隐藏' : '显示'}" onclick="event.stopPropagation(); toggleManualVisibility('${item.id}')">
                            ${renderZoneActionSvg('eye', visible)}
                        </button>
                        <button type="button" class="row-icon-btn danger" title="移除" onclick="event.stopPropagation(); removeManual('${item.id}')">
                            ${renderZoneActionSvg('trash')}
                        </button>
                    </div>
                </div>
                <div class="zone-row" onclick="locateToManualNotam('${item.id}', true)">
                    <div class="zone-metrics-line mono-num">${escapeHtmlSafe(timeSummary)}</div>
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
        window.GlobeView.focusPolygon(item.polygon, openPopup);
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
    showNotification(`已移除 ${removed.CODE}`, 'info');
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
        showNotification('已清空全部手动绘制航警', 'success');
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
});
