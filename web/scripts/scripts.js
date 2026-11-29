// ==========================================================================
// NOTAMS · Tactical Map Core, Spherical Geometry, SVG Hatch & Trajectory HUD
// ==========================================================================

var map = null;
var dict = null;
var polygonAuto = [];
var polygon = [];
var groupColors = {};
var customGroupColors = {};
var visibleState = {};
var originalPolygonStyles = {};

var currentBasemapMode = 'dark'; // 'dark' | 'light' | 'satellite'
var currentBaseLayer = null;
var currentAnnoLayer = null;

var sitesVisible = true;
var trajectoryVisible = true;
var launchSiteMarkers = [];
var landingZoneMarkers = [];
var hainanMergedMarker = null;
var hainanSeparateMarkers = [];
var trajectoryLayerGroup = null;
var lastCursorLatLng = null;

const EARTH_RADIUS_KM = 6371.0088;

const BASEMAP_FILTERS = {
    dark: 'invert(100%) hue-rotate(192deg) saturate(135%) brightness(86%) contrast(106%)',
    light: 'saturate(96%) contrast(101%)',
    satellite: 'brightness(93%) contrast(108%) saturate(112%)',
};

const BASEMAP_BG = {
    dark: '#070d18',
    light: '#f4f6f9',
    satellite: '#050a12',
};

// Strict 6-digit hex palettes for high contrast on each basemap & zero <input type="color"> warnings
const PALETTES = {
    dark: [
        '#22d3ee', '#fbbf24', '#f43f5e', '#34d399', '#a78bfa',
        '#fb923c', '#38bdf8', '#e879f9', '#4ade80', '#facc15',
    ],
    light: [
        '#0284c7', '#d97706', '#e11d48', '#059669', '#7c3aed',
        '#ea580c', '#2563eb', '#c026d3', '#16a34a', '#b45309',
    ],
    satellite: [
        '#00f0ff', '#ffea00', '#ff3b5c', '#00ff88', '#d946ef',
        '#ff8800', '#38bdf8', '#ffffff', '#a3e635', '#fda4af',
    ],
};

var currentColorPool = PALETTES.dark;
var currentColor_idx = 0;

const TILE_SOURCES = {
    gaode_vec: {
        url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
        options: {
            subdomains: ['1', '2', '3', '4'],
            minNativeZoom: 3,
            maxNativeZoom: 18,
            attribution: '&copy; 高德地图',
            crossOrigin: true,
        },
    },
    gaode_img: {
        url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
        options: {
            subdomains: ['1', '2', '3', '4'],
            minNativeZoom: 3,
            maxNativeZoom: 18,
            attribution: '&copy; 高德卫星影像',
            crossOrigin: true,
        },
    },
    gaode_img_anno: {
        url: 'https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}',
        options: {
            subdomains: ['1', '2', '3', '4'],
            minNativeZoom: 3,
            maxNativeZoom: 18,
            attribution: '',
            crossOrigin: true,
        },
    },
};

const LAUNCH_SITES_DATA = [
    {
        id: 'jq',
        shortName: '酒泉',
        name: '酒泉卫星发射中心',
        code: 'JSLC · 东风航天城',
        lat: 40.96806,
        lng: 100.27806,
        seaPort: false,
        url: 'https://baike.baidu.com/item/酒泉卫星发射中心',
        desc: '中国创建最早、规模最大的综合型运载火箭与载人航天发射中心。',
    },
    {
        id: 'xc',
        shortName: '西昌',
        name: '西昌卫星发射中心',
        code: 'XSLC · 四川凉山',
        lat: 28.24556,
        lng: 102.02667,
        seaPort: false,
        url: 'https://baike.baidu.com/item/西昌卫星发射中心',
        desc: '中国高轨地球同步轨道卫星、探月与北斗导航核心发射基地。',
    },
    {
        id: 'ty',
        shortName: '太原',
        name: '太原卫星发射中心',
        code: 'TSLC · 山西岢岚',
        lat: 38.84861,
        lng: 111.60778,
        seaPort: false,
        url: 'https://baike.baidu.com/item/太原卫星发射中心',
        desc: '中国太阳同步轨道气象、资源与商业遥感卫星主力发射基地。',
    },
    {
        id: 'wc',
        shortName: '文昌',
        name: '文昌航天发射场',
        code: 'WSLS · 海南文昌',
        lat: 19.610379,
        lng: 110.954996,
        seaPort: false,
        url: 'https://baike.baidu.com/item/文昌航天发射场',
        desc: '中国首座低纬度滨海大推力运载火箭与深空探测航天发射场。',
    },
    {
        id: 'hncs',
        shortName: '海南商发',
        name: '海南商业航天发射场',
        code: 'HCSLS · 海南文昌',
        lat: 19.592983,
        lng: 110.934836,
        seaPort: false,
        url: 'https://baike.baidu.com/item/海南商业航天发射场',
        desc: '中国首个市场化高密度商业航天发射场（一号/二号液体发射工位）。',
    },
    {
        id: 'hy',
        shortName: '东方航天港',
        name: '海阳东方航天港',
        code: 'HOS · 山东海阳',
        lat: 36.688761,
        lng: 121.259377,
        seaPort: true,
        url: 'https://baike.baidu.com/item/中国东方航天港',
        desc: '中国运载火箭海上机动发射母港与商业固体/液体海射总装基地。',
    },
];

const LANDING_ZONES_DATA = [
    {
        id: 'lz_zq3',
        shortName: '民勤回收场(蓝箭)',
        name: '蓝箭航天火箭回收着陆场',
        code: 'LZ-ZQ3 · 甘肃民勤',
        lat: 38.445084,
        lng: 103.480743,
        desc: '位于甘肃武威市民勤县，用于朱雀三号可重复使用液氧甲烷运载火箭一子级垂直回收。',
    },
    {
        id: 'lz_cz12a',
        shortName: '民勤回收场(CZ-12A)',
        name: 'CZ-12A 火箭回收着陆场',
        code: 'LZ-12A · 甘肃民勤',
        lat: 39.043999,
        lng: 101.922999,
        desc: '位于甘肃武威市民勤县，用于长征十二号甲等可重复使用运载火箭一子级回收试验。',
    },
];

function normalizeHex6(col) {
    if (!col || typeof col !== 'string') return '#22d3ee';
    const trimmed = col.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
    if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) return trimmed.slice(0, 7).toLowerCase();
    return '#22d3ee';
}

function randomColor() {
    const col = currentColorPool[currentColor_idx % currentColorPool.length];
    currentColor_idx++;
    return normalizeHex6(col);
}

function getActiveTileFilter() {
    return BASEMAP_FILTERS[currentBasemapMode] || '';
}

function getActiveExportBg() {
    return BASEMAP_BG[currentBasemapMode] || '#070d18';
}

// ==========================================================================
// Multi-World Antimeridian Continuity Helpers (worldLayers)
// ==========================================================================

function longitudeNear(lng, reference) {
    return lng + 360 * Math.round((reference - lng) / 360);
}

function continuousPoints(points) {
    if (!points || !points.length) return [];
    let previous = L.latLng(points[0]).lng;
    return points.map(value => {
        const p = L.latLng(value);
        previous = longitudeNear(p.lng, previous);
        return L.latLng(p.lat, previous);
    });
}

function repeatWorldLayer(owner, bounds, makeCopy) {
    const copies = new Map();
    owner._worldCopies = copies;

    function update() {
        if (!map || !map.hasLayer(owner)) return;
        const view = map.getBounds().pad(0.08);
        const west = Math.ceil((view.getWest() - bounds.getEast()) / 360);
        const east = Math.floor((view.getEast() - bounds.getWest()) / 360);
        for (const [world, copy] of copies) {
            if (world < west || world > east) {
                copy.remove();
                copies.delete(world);
            }
        }
        for (let world = west; world <= east; world++) {
            if (!world || copies.has(world)) continue;
            const copy = makeCopy(360 * world, owner.options);
            copy.on('click', event => {
                const popup = owner.getPopup && owner.getPopup();
                if (popup) {
                    if (!copy.getPopup()) {
                        copy.bindPopup(popup.getContent(), popup.options);
                    }
                    copy.openPopup(event.latlng);
                } else {
                    owner.fire('click', { latlng: event.latlng, originalEvent: event.originalEvent });
                }
            });
            copies.set(world, copy);
            copy.addTo(map);
            if (owner._baseStyle) {
                requestAnimationFrame(() => {
                    applySingleElementPattern(copy, owner._baseStyle.color, owner._baseStyle.kind, false);
                });
            }
        }
    }

    owner.on('add', () => {
        update();
        map.on('move zoomend resize', update);
    });
    owner.on('remove', () => {
        map.off('move zoomend resize', update);
        copies.forEach(copy => copy.remove());
        copies.clear();
    });
    for (const method of ['setStyle', 'bringToFront']) {
        if (!owner[method]) continue;
        const original = owner[method];
        owner[method] = function (...args) {
            original.apply(this, args);
            copies.forEach(copy => copy[method] && copy[method](...args));
            return this;
        };
    }
    return owner;
}

function worldMarker(value, options) {
    const p = L.latLng(value);
    const marker = L.marker(p, options);
    return repeatWorldLayer(
        marker,
        L.latLngBounds(p, p),
        (offset, style) => L.marker([p.lat, p.lng + offset], style)
    );
}

function worldCircle(value, options) {
    const p = L.latLng(value);
    const circle = L.circle(p, options);
    const bounds = L.latLngBounds(p, p);
    circle.on('add', () => bounds.extend(circle.getBounds()));
    circle.snapVertices = [p];
    return repeatWorldLayer(
        circle,
        bounds,
        (offset, style) => L.circle([p.lat, p.lng + offset], style)
    );
}

function worldPolygon(values, options, geometry) {
    const points = continuousPoints(values);
    const polygonLayer = L.polygon(points, options);
    polygonLayer.snapVertices = geometry?.vertices
        ? continuousPoints(geometry.vertices)
        : geometry?.type === 'sector'
            ? [points[0], points[1], points[points.length - 1]].filter(Boolean)
            : geometry?.type === 'arcPath'
                ? []
                : points;
    return repeatWorldLayer(
        polygonLayer,
        polygonLayer.getBounds(),
        (offset, style) => L.polygon(points.map(p => [p.lat, p.lng + offset]), style)
    );
}

// ==========================================================================
// Aerospace Spherical Math & Telemetry Helpers (window.AeroGeo)
// ==========================================================================

const AeroGeo = {
    parseCoordToken(rawToken) {
        if (!rawToken) return null;
        const s = String(rawToken).trim().toUpperCase().replace(/\s+/g, '');
        let ns, latStr, ew, lonStr;
        const m1 = s.match(/^([NS])(\d{4,6}(?:\.\d+)?)([EW])(\d{5,7}(?:\.\d+)?)$/);
        if (m1) {
            [, ns, latStr, ew, lonStr] = m1;
        } else {
            const m2 = s.match(/^(\d{4,6}(?:\.\d+)?)([NS])(\d{5,7}(?:\.\d+)?)([EW])$/);
            if (!m2) return null;
            [, latStr, ns, lonStr, ew] = m2;
        }

        const latDot = latStr.indexOf('.');
        const latInt = latDot >= 0 ? latStr.slice(0, latDot) : latStr;
        const latFrac = latDot >= 0 ? latStr.slice(latDot) : '';
        let latDeg = 0, latMin = 0, latSec = 0;
        if (latInt.length >= 6) {
            latDeg = parseInt(latInt.slice(0, 2), 10);
            latMin = parseInt(latInt.slice(2, 4), 10);
            latSec = parseFloat(latInt.slice(4, 6) + latFrac);
        } else {
            latDeg = parseInt(latInt.slice(0, 2), 10);
            latMin = parseFloat(latInt.slice(2, 4) + latFrac);
        }

        const lonDot = lonStr.indexOf('.');
        const lonInt = lonDot >= 0 ? lonStr.slice(0, lonDot) : lonStr;
        const lonFrac = lonDot >= 0 ? lonStr.slice(lonDot) : '';
        let lonDeg = 0, lonMin = 0, lonSec = 0;
        if (lonInt.length >= 7) {
            lonDeg = parseInt(lonInt.slice(0, 3), 10);
            lonMin = parseInt(lonInt.slice(3, 5), 10);
            lonSec = parseFloat(lonInt.slice(5, 7) + lonFrac);
        } else {
            lonDeg = parseInt(lonInt.slice(0, 3), 10);
            lonMin = parseFloat(lonInt.slice(3, 5) + lonFrac);
        }

        let lat = latDeg + latMin / 60 + latSec / 3600;
        let lng = lonDeg + lonMin / 60 + lonSec / 3600;
        if (ns === 'S') lat = -lat;
        if (ew === 'W') lng = -lng;
        if (isNaN(lat) || isNaN(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 360) return null;
        return [lat, lng];
    },

    segmentsIntersect(a, b, c, d) {
        function orient(p, q, r) {
            return (q[1] - p[1]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[1] - p[1]);
        }
        const o1 = orient(a, b, c);
        const o2 = orient(a, b, d);
        const o3 = orient(c, d, a);
        const o4 = orient(c, d, b);
        return o1 * o2 < -1e-12 && o3 * o4 < -1e-12;
    },

    hasSelfIntersection(pts) {
        const n = pts.length;
        if (n < 4) return false;
        for (let i = 0; i < n; i++) {
            const a = pts[i];
            const b = pts[(i + 1) % n];
            for (let j = i + 2; j < n; j++) {
                if (i === 0 && j === n - 1) continue;
                const c = pts[j];
                const d = pts[(j + 1) % n];
                if (this.segmentsIntersect(a, b, c, d)) return true;
            }
        }
        return false;
    },

    unwrapAndRepairLatLngs(rawLatLngs) {
        if (!Array.isArray(rawLatLngs) || rawLatLngs.length < 3) return [];
        const dedup = [];
        for (const pt of rawLatLngs) {
            if (!pt || pt.length < 2 || isNaN(pt[0]) || isNaN(pt[1])) continue;
            let lat = Number(pt[0]);
            let lng = Number(pt[1]);
            // Keep already-unwrapped longitudes (>180) intact if provided by backend
            if (lng >= -180 && lng <= 180) {
                // standard range
            } else if (lng > 180 && lng <= 360) {
                // already unwrapped across antimeridian
            } else {
                lng = ((lng + 180) % 360 + 360) % 360 - 180;
            }
            if (!dedup.length || Math.abs(dedup[dedup.length - 1][0] - lat) > 1e-6 || Math.abs(dedup[dedup.length - 1][1] - lng) > 1e-6) {
                dedup.push([lat, lng]);
            }
        }
        if (dedup.length >= 2 && Math.abs(dedup[0][0] - dedup[dedup.length - 1][0]) < 1e-6 && Math.abs(dedup[0][1] - dedup[dedup.length - 1][1]) < 1e-6) {
            dedup.pop();
        }
        if (dedup.length < 3) return [];

        const lons = dedup.map(p => p[1]);
        const spanStd = Math.max(...lons) - Math.min(...lons);
        const shifted = lons.map(l => (l < 0 ? l + 360 : l));
        const spanShifted = Math.max(...shifted) - Math.min(...shifted);

        let working = spanStd > 180 && spanShifted < spanStd
            ? dedup.map(p => [p[0], p[1] < 0 ? p[1] + 360 : p[1]])
            : dedup;

        // Only polar-sort when edges genuinely self-intersect (preserve concave drop zones!)
        if (this.hasSelfIntersection(working)) {
            const cLat = working.reduce((s, p) => s + p[0], 0) / working.length;
            const cLng = working.reduce((s, p) => s + p[1], 0) / working.length;
            working = working.slice().sort((a, b) =>
                Math.atan2(a[0] - cLat, a[1] - cLng) - Math.atan2(b[0] - cLat, b[1] - cLng)
            );
        }
        return working;
    },

    sphericalAreaKm2(latlngs) {
        if (!latlngs || latlngs.length < 3) return 0;
        const pts = latlngs.concat([latlngs[0]]);
        let total = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const lat1 = (pts[i][0] * Math.PI) / 180;
            const lon1 = (pts[i][1] * Math.PI) / 180;
            const lat2 = (pts[i + 1][0] * Math.PI) / 180;
            const lon2 = (pts[i + 1][1] * Math.PI) / 180;
            let dlon = lon2 - lon1;
            if (dlon > Math.PI) dlon -= 2 * Math.PI;
            else if (dlon < -Math.PI) dlon += 2 * Math.PI;
            total += dlon * (2 + Math.sin(lat1) + Math.sin(lat2));
        }
        return Math.abs((total * EARTH_RADIUS_KM * EARTH_RADIUS_KM) / 2);
    },

    computeMetrics(latlngs) {
        if (!latlngs || latlngs.length < 3) {
            return { areaKm2: 0, lengthKm: 0, widthKm: 0, centroid: [0, 0], vertexCount: 0 };
        }
        const areaKm2 = this.sphericalAreaKm2(latlngs);
        const n = latlngs.length;
        const cLat = latlngs.reduce((s, p) => s + p[0], 0) / n;
        const cLng = latlngs.reduce((s, p) => s + p[1], 0) / n;
        const cosLat = Math.cos((cLat * Math.PI) / 180);
        const degToKm = (Math.PI / 180) * EARTH_RADIUS_KM;

        // Local tangent plane coordinates (x east km, y north km)
        const xy = latlngs.map(p => [(p[1] - cLng) * cosLat * degToKm, (p[0] - cLat) * degToKm]);

        // Principal axis orientation via covariance matrix
        let sxx = 0, syy = 0, sxy = 0;
        for (const [x, y] of xy) {
            sxx += x * x;
            syy += y * y;
            sxy += x * y;
        }
        const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
        const ct = Math.cos(theta);
        const st = Math.sin(theta);

        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const [x, y] of xy) {
            const u = x * ct + y * st;
            const v = -x * st + y * ct;
            if (u < minU) minU = u;
            if (u > maxU) maxU = u;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
        }
        const spanA = Math.max(1, maxU - minU);
        const spanB = Math.max(1, maxV - minV);
        return {
            areaKm2,
            lengthKm: Math.round(Math.max(spanA, spanB)),
            widthKm: Math.round(Math.min(spanA, spanB)),
            centroid: [cLat, cLng],
            vertexCount: n,
        };
    },

    formatArea(areaKm2) {
        if (!areaKm2 || areaKm2 <= 0) return '-- km²';
        if (areaKm2 >= 100) return `${Math.round(areaKm2).toLocaleString('en-US')} km²`;
        return `${areaKm2.toFixed(1)} km²`;
    },

    haversineKm(lat1, lon1, lat2, lon2) {
        const toRad = d => (d * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
        return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
    },

    initialBearingDeg(lat1, lon1, lat2, lon2) {
        const toRad = d => (d * Math.PI) / 180;
        const phi1 = toRad(lat1);
        const phi2 = toRad(lat2);
        const dLam = toRad(lon2 - lon1);
        const y = Math.sin(dLam) * Math.cos(phi2);
        const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
        return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    },

    bearingToZh(deg) {
        const dirs = ['正北', '东北', '正东', '东南', '正南', '西南', '正西', '西北'];
        return dirs[Math.round(deg / 45) % 8];
    },

    greatCircleArc(p1, p2, numSteps = 36) {
        const toRad = d => (d * Math.PI) / 180;
        const toDeg = r => (r * 180) / Math.PI;
        const lat1 = toRad(p1[0]), lon1 = toRad(p1[1]);
        const lat2 = toRad(p2[0]), lon2 = toRad(p2[1]);

        const v1 = [Math.cos(lat1) * Math.cos(lon1), Math.cos(lat1) * Math.sin(lon1), Math.sin(lat1)];
        const v2 = [Math.cos(lat2) * Math.cos(lon2), Math.cos(lat2) * Math.sin(lon2), Math.sin(lat2)];
        const dot = Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
        const omega = Math.acos(dot);

        if (omega < 1e-5) return [p1, p2];

        const sinOmega = Math.sin(omega);
        const pts = [];
        let prevLon = null;
        for (let i = 0; i <= numSteps; i++) {
            const t = i / numSteps;
            const a = Math.sin((1 - t) * omega) / sinOmega;
            const b = Math.sin(t * omega) / sinOmega;
            const x = a * v1[0] + b * v2[0];
            const y = a * v1[1] + b * v2[1];
            const z = a * v1[2] + b * v2[2];
            const lat = toDeg(Math.atan2(z, Math.sqrt(x * x + y * y)));
            let lon = toDeg(Math.atan2(y, x));
            if (prevLon !== null) {
                while (lon - prevLon > 180) lon -= 360;
                while (lon - prevLon < -180) lon += 360;
            } else if (p1[1] > 180 && lon < 0) {
                lon += 360;
            }
            prevLon = lon;
            pts.push([lat, lon]);
        }
        return pts;
    },

    formatDMS(lat, lng) {
        let normLng = ((lng + 180) % 360 + 360) % 360 - 180;
        function toDms(val, padDeg) {
            const totalSec = Math.round(Math.abs(val) * 3600);
            const d = Math.floor(totalSec / 3600);
            const m = Math.floor((totalSec % 3600) / 60);
            const s = totalSec % 60;
            return `${String(d).padStart(padDeg, '0')}°${String(m).padStart(2, '0')}′${String(s).padStart(2, '0')}″`;
        }
        const ns = lat >= 0 ? 'N' : 'S';
        const ew = normLng >= 0 ? 'E' : 'W';
        return `${toDms(lat, 2)}${ns} ${toDms(normLng, 3)}${ew}`;
    },

    formatDecimal(lat, lng) {
        let normLng = ((lng + 180) % 360 + 360) % 360 - 180;
        return `${lat.toFixed(4)}°, ${normLng.toFixed(4)}°`;
    },

    extractFir(rawMessage, code) {
        const msg = String(rawMessage || '');
        const qMatch = msg.match(/Q\)\s*([A-Z]{4})\//);
        if (qMatch) return qMatch[1];
        const aMatch = msg.match(/\bA\)\s*([A-Z]{4})\b/);
        if (aMatch) return aMatch[1];
        const firKnown = msg.match(/\b(AGGG|AYPM|DGAC|EGGX|FAJO|FIMM|KZAK|LPPO|MDCS|MKJK|MMFO|MMFR|MTEG|MUFH|NFFF|NTTT|NZZC|NZZO|RCAA|RCSP|RJJJ|RKRR|RPHI|SCIZ|SCTZ|SMPM|SOOO|TNCF|TTZP|VCCF|VECF|VHHK|VOMF|VVGL|VVHM|VVHN|VVTS|VYYF|WAAF|WIIF|WMFC|WSJC|YBBB|YMMM|ZBPE|ZGZU|ZHWH|ZJSA|ZLHW|ZPKM|ZSHA|ZWUQ|ZYSH)\b/);
        if (firKnown) return firKnown[1];
        const msaPref = String(code || '').match(/^([\u4e00-\u9fa5]{1,2})航警/);
        if (msaPref) return `${msaPref[1]}海事`;
        return '';
    },

    destinationPoint(latDeg, lonDeg, distanceMeters, bearingDeg) {
        const lat = (latDeg * Math.PI) / 180;
        const lon = (lonDeg * Math.PI) / 180;
        const ang = distanceMeters / (EARTH_RADIUS_KM * 1000);
        const brg = (bearingDeg * Math.PI) / 180;
        const sinLat2 = Math.sin(lat) * Math.cos(ang) + Math.cos(lat) * Math.sin(ang) * Math.cos(brg);
        const lat2 = Math.asin(Math.max(-1, Math.min(1, sinLat2)));
        const lon2 = lon + Math.atan2(
            Math.sin(brg) * Math.sin(ang) * Math.cos(lat),
            Math.cos(ang) - Math.sin(lat) * Math.sin(lat2)
        );
        return [(lat2 * 180) / Math.PI, (((lon2 * 180) / Math.PI + 180) % 360 + 360) % 360 - 180];
    },

    describeGeometry(geometry, coordStr = '', fallbackLatLngs = null) {
        const gtype = geometry?.type || 'polygon';
        const fmtNum = v => (v >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/\.?0+$/, ''));

        if (gtype === 'circle' && Array.isArray(geometry.center) && geometry.radiusMeters > 0) {
            const cLat = Number(geometry.center[0]);
            const cLng = Number(geometry.center[1]);
            const rMeters = Number(geometry.radiusMeters);
            const rKm = rMeters / 1000;
            const rNm = rMeters / 1852;
            const ringPts = [];
            for (let deg = 0; deg < 360; deg += 5) {
                ringPts.push(this.destinationPoint(cLat, cLng, rMeters, deg));
            }
            const cont = continuousPoints(ringPts).map(p => [p.lat, p.lng]);
            const diamKm = Math.max(1, Math.round(rKm * 2));
            return {
                geometryType: 'circle',
                center: [cLat, cLng],
                radiusMeters: rMeters,
                latlngs: cont,
                areaKm2: Math.PI * rKm * rKm,
                lengthKm: diamKm,
                widthKm: diamKm,
                centroid: [cLat, cLng],
                vertexCount: 1,
                envelopeLabel: `R ${fmtNum(rKm)}km (${fmtNum(rNm)}NM)`,
                shapeBadge: `圆形 R ${fmtNum(rKm)}km`,
            };
        }

        let rawPts = fallbackLatLngs;
        if ((!rawPts || rawPts.length < 3) && Array.isArray(geometry?.points) && geometry.points.length >= 3) {
            rawPts = continuousPoints(geometry.points).map(p => [p.lat, p.lng]);
        }
        if (!rawPts || rawPts.length < 3) {
            rawPts = parseCoordinatesToPoints(coordStr);
        }
        const metrics = this.computeMetrics(rawPts);

        if (gtype === 'sector' && geometry.radiusMeters > 0) {
            const rKm = Number(geometry.radiusMeters) / 1000;
            const sBrg = Math.round(Number(geometry.startBearing || 0));
            const eBrg = Math.round(Number(geometry.endBearing || 0));
            return {
                geometryType: 'sector',
                center: geometry.center ? [Number(geometry.center[0]), Number(geometry.center[1])] : metrics.centroid,
                radiusMeters: Number(geometry.radiusMeters),
                latlngs: rawPts,
                areaKm2: metrics.areaKm2,
                lengthKm: metrics.lengthKm,
                widthKm: metrics.widthKm,
                centroid: metrics.centroid,
                vertexCount: geometry.vertices ? geometry.vertices.length : rawPts.length,
                envelopeLabel: `扇形 R ${fmtNum(rKm)}km · ${sBrg}°~${eBrg}°`,
                shapeBadge: `扇形 ${sBrg}°~${eBrg}°`,
            };
        }

        if (gtype === 'arcPath') {
            return {
                geometryType: 'arcPath',
                center: geometry.center ? [Number(geometry.center[0]), Number(geometry.center[1])] : metrics.centroid,
                radiusMeters: Number(geometry.radiusMeters || 0),
                latlngs: rawPts,
                areaKm2: metrics.areaKm2,
                lengthKm: metrics.lengthKm,
                widthKm: metrics.widthKm,
                centroid: metrics.centroid,
                vertexCount: geometry.vertices ? geometry.vertices.length : rawPts.length,
                envelopeLabel: `弧形 · ${metrics.lengthKm}×${metrics.widthKm}km`,
                shapeBadge: '圆弧边界',
            };
        }

        return {
            geometryType: 'polygon',
            latlngs: rawPts,
            areaKm2: metrics.areaKm2,
            lengthKm: metrics.lengthKm,
            widthKm: metrics.widthKm,
            centroid: metrics.centroid,
            vertexCount: metrics.vertexCount,
            envelopeLabel: `${metrics.lengthKm}×${metrics.widthKm}km`,
            shapeBadge: `${metrics.vertexCount} 顶点`,
        };
    },

    parseUtcWindows(timeStr) {
        if (!timeStr || timeStr === 'null' || timeStr === 'undefined') return [];
        const monthMap = {
            JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
            JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
        };
        const out = [];
        const segments = String(timeStr).split(';');
        const re = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}):(\d{2})\s+(\d{4})\s+UNTIL\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}):(\d{2})\s+(\d{4})/;

        function fmtBjt(ms) {
            const d = new Date(ms + 8 * 3600 * 1000);
            const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
            const da = String(d.getUTCDate()).padStart(2, '0');
            const hh = String(d.getUTCHours()).padStart(2, '0');
            const mm = String(d.getUTCMinutes()).padStart(2, '0');
            return { y: d.getUTCFullYear(), md: `${mo}-${da}`, hm: `${hh}:${mm}` };
        }

        function fmtUtc(ms) {
            const d = new Date(ms);
            const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
            const da = String(d.getUTCDate()).padStart(2, '0');
            const hh = String(d.getUTCHours()).padStart(2, '0');
            const mm = String(d.getUTCMinutes()).padStart(2, '0');
            return { md: `${mo}-${da}`, hm: `${hh}:${mm}Z` };
        }

        for (const seg of segments) {
            const m = seg.trim().match(re);
            if (!m) continue;
            const [, d1, mon1, h1, m1, y1, d2, mon2, h2, m2, y2] = m;
            const mo1 = monthMap[mon1.toUpperCase()];
            const mo2 = monthMap[mon2.toUpperCase()];
            if (mo1 === undefined || mo2 === undefined) continue;
            const startMs = Date.UTC(+y1, mo1, +d1, +h1, +m1);
            const endMs = Date.UTC(+y2, mo2, +d2, +h2, +m2);
            if (isNaN(startMs) || isNaN(endMs) || startMs <= 0) continue;

            const sb = fmtBjt(startMs);
            const eb = fmtBjt(endMs);
            const su = fmtUtc(startMs);
            const eu = fmtUtc(endMs);
            const bjtCompact = sb.md === eb.md
                ? `${sb.md} ${sb.hm}~${eb.hm} UTC+8`
                : `${sb.md} ${sb.hm} ~ ${eb.md} ${eb.hm} UTC+8`;
            const utcCompact = su.md === eu.md
                ? `${su.md} ${su.hm}~${eu.hm}`
                : `${su.md} ${su.hm} ~ ${eu.md} ${eu.hm}`;

            out.push({ startMs, endMs, bjtCompact, utcCompact });
        }
        return out;
    },

    evaluateWindowState(windows, nowMs = Date.now()) {
        if (!windows || windows.length === 0) {
            return {
                state: 'unknown',
                badgeText: '时间待定',
                badgeClass: 'win-expired',
                sortRank: 3,
                sortTimeMs: Infinity,
                activeOrNextWin: null,
                altCount: 0,
            };
        }

        const sorted = windows.slice().sort((a, b) => a.startMs - b.startMs);
        const activeWin = sorted.find(w => nowMs >= w.startMs && nowMs <= w.endMs);
        if (activeWin) {
            const remSec = Math.max(0, Math.floor((activeWin.endMs - nowMs) / 1000));
            const hh = String(Math.floor(remSec / 3600)).padStart(2, '0');
            const mm = String(Math.floor((remSec % 3600) / 60)).padStart(2, '0');
            const ss = String(remSec % 60).padStart(2, '0');
            return {
                state: 'active',
                badgeText: `● 生效中 · 剩 ${hh}:${mm}:${ss}`,
                badgeClass: 'win-active',
                sortRank: 0,
                sortTimeMs: activeWin.startMs,
                activeOrNextWin: activeWin,
                altCount: Math.max(0, sorted.length - 1),
            };
        }

        const nextWin = sorted.find(w => w.startMs > nowMs);
        if (nextWin) {
            const diffSec = Math.max(0, Math.floor((nextWin.startMs - nowMs) / 1000));
            if (diffSec <= 24 * 3600) {
                const hh = String(Math.floor(diffSec / 3600)).padStart(2, '0');
                const mm = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
                const ss = String(diffSec % 60).padStart(2, '0');
                return {
                    state: 'soon',
                    badgeText: `T-${hh}:${mm}:${ss}`,
                    badgeClass: 'win-soon',
                    sortRank: 1,
                    sortTimeMs: nextWin.startMs,
                    activeOrNextWin: nextWin,
                    altCount: Math.max(0, sorted.length - 1),
                };
            }
            const days = Math.floor(diffSec / 86400);
            const hours = Math.floor((diffSec % 86400) / 3600);
            return {
                state: 'upcoming',
                badgeText: `待生效 · T-${days}d ${String(hours).padStart(2, '0')}h`,
                badgeClass: 'win-upcoming',
                sortRank: 2,
                sortTimeMs: nextWin.startMs,
                activeOrNextWin: nextWin,
                altCount: Math.max(0, sorted.length - 1),
            };
        }

        const lastWin = sorted[sorted.length - 1];
        return {
            state: 'expired',
            badgeText: '已结束',
            badgeClass: 'win-expired',
            sortRank: 4,
            sortTimeMs: -lastWin.endMs,
            activeOrNextWin: sorted[0],
            altCount: Math.max(0, sorted.length - 1),
        };
    },

    findNearestLaunchSite(centroids) {
        if (!centroids || centroids.length === 0) return null;

        // Multi-zone window: enforce ballistic azimuth collinearity (< 30 deg turn)
        if (centroids.length >= 2) {
            let bestAligned = null;
            for (const site of LAUNCH_SITES_DATA) {
                const ordered = centroids
                    .slice()
                    .sort((a, b) => this.haversineKm(site.lat, site.lng, a[0], a[1]) - this.haversineKm(site.lat, site.lng, b[0], b[1]));
                const d0 = this.haversineKm(site.lat, site.lng, ordered[0][0], ordered[0][1]);
                if (d0 > 3200) continue;
                const azSiteToFirst = this.initialBearingDeg(site.lat, site.lng, ordered[0][0], ordered[0][1]);
                const azInterZone = this.initialBearingDeg(ordered[0][0], ordered[0][1], ordered[1][0], ordered[1][1]);
                const angDiff = Math.abs(((azSiteToFirst - azInterZone + 540) % 360) - 180);
                if (angDiff > 30) continue;
                const score = d0 + angDiff * 35;
                if (!bestAligned || score < bestAligned.score) {
                    bestAligned = {
                        site,
                        distKm: d0,
                        azimuthDeg: azInterZone,
                        dirZh: this.bearingToZh(azInterZone),
                        score,
                    };
                }
            }
            return bestAligned;
        }

        // Single-zone window: match closest domestic launch site within 2600 km
        let bestSingle = null;
        const c = centroids[0];
        for (const site of LAUNCH_SITES_DATA) {
            const dist = this.haversineKm(site.lat, site.lng, c[0], c[1]);
            if (dist <= 2600 && (!bestSingle || dist < bestSingle.distKm)) {
                const az = this.initialBearingDeg(site.lat, site.lng, c[0], c[1]);
                bestSingle = { site, distKm: dist, azimuthDeg: az, dirZh: this.bearingToZh(az) };
            }
        }
        return bestSingle;
    },

    inferClusterHeadline(centroids, zoneCount, sampleFir) {
        const nearest = this.findNearestLaunchSite(centroids);
        const countLabel = `${zoneCount} 片区域`;
        if (nearest) {
            const prefix = (nearest.site.id === 'wc' || nearest.site.id === 'hncs') ? '文昌' : nearest.site.shortName;
            return `${prefix} · ${nearest.dirZh}向 · ${countLabel}`;
        }
        if (centroids && centroids.length >= 2) {
            const az = this.initialBearingDeg(centroids[0][0], centroids[0][1], centroids[centroids.length - 1][0], centroids[centroids.length - 1][1]);
            return `${sampleFir ? sampleFir + ' · ' : ''}${this.bearingToZh(az)}向 · ${countLabel}`;
        }
        if (sampleFir) {
            return `${sampleFir} 落区 · ${countLabel}`;
        }
        return `航天落区 · ${countLabel}`;
    },

    computeCorridorSpan(rawPoints, includeMatchedSite = false, centroidsForSite = null) {
        const pts = [];
        if (Array.isArray(rawPoints)) {
            for (const p of rawPoints) {
                if (!p) continue;
                const lat = Array.isArray(p) ? Number(p[0]) : Number(p.lat);
                const lng = Array.isArray(p) ? Number(p[1]) : Number(p.lng);
                if (!isNaN(lat) && !isNaN(lng)) pts.push([lat, lng]);
            }
        }
        if (includeMatchedSite && Array.isArray(centroidsForSite) && centroidsForSite.length >= 2) {
            const nearest = this.findNearestLaunchSite(centroidsForSite);
            if (nearest && nearest.distKm <= 3400) {
                pts.push([nearest.site.lat, nearest.site.lng]);
            }
        }
        if (pts.length === 0) {
            return {
                isIntercontinental: false,
                latSpan: 0,
                lonSpan: 0,
                maxPairDistKm: 0,
                centerLat: 24.0,
                centerLng: 112.0,
                idealGlobeZoom: 2.6,
            };
        }

        let minLat = Infinity;
        let maxLat = -Infinity;
        const stdLons = [];
        for (const [lat, lng] of pts) {
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            stdLons.push((((lng + 180) % 360) + 360) % 360 - 180);
        }

        const latSpan = maxLat - minLat;
        const minStd = Math.min(...stdLons);
        const maxStd = Math.max(...stdLons);
        const spanStd = maxStd - minStd;

        const shiftedLons = stdLons.map(l => (l < 0 ? l + 360 : l));
        const minShift = Math.min(...shiftedLons);
        const maxShift = Math.max(...shiftedLons);
        const spanShift = maxShift - minShift;

        let lonSpan = spanStd;
        let centerLng = (minStd + maxStd) / 2;
        if (spanShift < spanStd) {
            lonSpan = spanShift;
            centerLng = (minShift + maxShift) / 2;
            if (centerLng > 180) centerLng -= 360;
        }
        const centerLat = (minLat + maxLat) / 2;

        // Sample pairwise max great-circle span
        let maxPairDistKm = 0;
        const step = Math.max(1, Math.floor(pts.length / 24));
        for (let i = 0; i < pts.length; i += step) {
            for (let j = i + step; j < pts.length; j += step) {
                const d = this.haversineKm(pts[i][0], pts[i][1], pts[j][0], pts[j][1]);
                if (d > maxPairDistKm) maxPairDistKm = d;
            }
        }

        const maxDegSpan = Math.max(latSpan, lonSpan * Math.max(0.35, Math.cos((centerLat * Math.PI) / 180)));
        const isIntercontinental = latSpan > 40 || lonSpan > 40 || maxPairDistKm > 3800;

        // Frame full spherical horizon + Rayleigh halo comfortably on intercontinental corridors
        const halfRad = (Math.max(24, Math.min(130, maxDegSpan)) * 0.5 * Math.PI) / 180;
        const rawZoom = 2.65 + Math.log2(0.68 / Math.max(0.24, Math.sin(halfRad)));
        const idealGlobeZoom = isIntercontinental
            ? Math.max(1.95, Math.min(2.62, rawZoom))
            : Math.max(2.2, Math.min(3.2, rawZoom));

        return {
            isIntercontinental,
            latSpan,
            lonSpan,
            maxPairDistKm,
            centerLat,
            centerLng,
            idealGlobeZoom,
        };
    },

    buildGeoJSON(meta) {
        const ring = (meta.latlngs || []).map(pt => {
            let lng = pt[1];
            if (lng > 180) lng -= 360;
            return [Number(lng.toFixed(6)), Number(pt[0].toFixed(6))];
        });
        if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
            ring.push([ring[0][0], ring[0][1]]);
        }
        const properties = {
            code: meta.code || 'UNKNOWN',
            source: meta.source || '',
            fir: meta.fir || '',
            geometry_type: meta.geometryType || 'polygon',
            altitude: meta.altitude || '',
            time_utc: meta.time || '',
            area_km2: meta.areaKm2 ? Number(meta.areaKm2.toFixed(2)) : 0,
        };
        if (meta.center) {
            properties.center_lat = Number(meta.center[0].toFixed(6));
            properties.center_lng = Number(meta.center[1].toFixed(6));
        }
        if (meta.radiusMeters) {
            properties.radius_meters = Number(meta.radiusMeters);
        }
        const feature = {
            type: 'Feature',
            properties,
            geometry: {
                type: 'Polygon',
                coordinates: [ring],
            },
        };
        return JSON.stringify(feature, null, 2);
    },
};

window.AeroGeo = AeroGeo;

// ==========================================================================
// SVG Hatch Pattern & Tactical Glow Injection
// ==========================================================================

function ensureSvgDefs() {
    if (!map) return null;
    const overlayPane = map.getPane('overlayPane');
    if (!overlayPane) return null;
    const svg = overlayPane.querySelector('svg');
    if (!svg) return null;

    let defs = svg.querySelector('defs#hudTacticalDefs');
    if (!defs) {
        const ns = 'http://www.w3.org/2000/svg';
        defs = document.createElementNS(ns, 'defs');
        defs.setAttribute('id', 'hudTacticalDefs');
        svg.insertBefore(defs, svg.firstChild);
    }
    return defs;
}

function getOrCreateHatchUrl(hexColor, variant = 'aero') {
    const cleanHex = normalizeHex6(hexColor);
    const id = `hatch-${variant}-${cleanHex.slice(1)}`;
    const defs = ensureSvgDefs();
    if (!defs) return cleanHex;

    if (!defs.querySelector(`#${id}`)) {
        const ns = 'http://www.w3.org/2000/svg';
        const pattern = document.createElementNS(ns, 'pattern');
        pattern.setAttribute('id', id);
        pattern.setAttribute('width', variant === 'marine' ? '10' : '8');
        pattern.setAttribute('height', variant === 'marine' ? '10' : '8');
        pattern.setAttribute('patternTransform', variant === 'archive' ? 'rotate(-45 0 0)' : 'rotate(45 0 0)');
        pattern.setAttribute('patternUnits', 'userSpaceOnUse');

        const baseRect = document.createElementNS(ns, 'rect');
        baseRect.setAttribute('width', '10');
        baseRect.setAttribute('height', '10');
        baseRect.setAttribute('fill', cleanHex);
        baseRect.setAttribute('fill-opacity', currentBasemapMode === 'light' ? '0.26' : '0.20');

        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', '0');
        line.setAttribute('y1', '0');
        line.setAttribute('x2', '0');
        line.setAttribute('y2', '10');
        line.setAttribute('stroke', cleanHex);
        line.setAttribute('stroke-width', variant === 'marine' ? '1.6' : '1.3');
        line.setAttribute('stroke-opacity', currentBasemapMode === 'light' ? '0.58' : '0.52');

        pattern.appendChild(baseRect);
        pattern.appendChild(line);
        defs.appendChild(pattern);
    }
    return `url(#${id})`;
}

function applySingleElementPattern(layer, hexColor, sourceKind = 'aero', isHovered = false) {
    if (!layer) return;
    const pathEl = layer.getElement ? layer.getElement() : layer._path;
    if (!pathEl) return;
    const variant = `${sourceKind}-${currentBasemapMode}`;
    const fillUrl = getOrCreateHatchUrl(hexColor, variant);
    pathEl.setAttribute('fill', fillUrl);
    pathEl.setAttribute('fill-opacity', isHovered ? '1' : '0.92');
    pathEl.style.filter = isHovered
        ? `drop-shadow(0 0 8px ${normalizeHex6(hexColor)})`
        : currentBasemapMode === 'light'
            ? 'none'
            : `drop-shadow(0 0 3px ${normalizeHex6(hexColor)}66)`;
}

function applyPolygonTacticalPattern(poly, hexColor, sourceKind = 'aero', isHovered = false) {
    if (!poly) return;
    applySingleElementPattern(poly, hexColor, sourceKind, isHovered);
    if (poly._worldCopies) {
        poly._worldCopies.forEach(copy => applySingleElementPattern(copy, hexColor, sourceKind, isHovered));
    }
}

// ==========================================================================
// Clipboard Copy Helper
// ==========================================================================

function handleCopy(text, label = '内容') {
    const str = String(text || '');
    if (!str) {
        showNotification(`无可复制的${label}`, 'warning');
        return;
    }

    function fallbackCopy() {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.setAttribute('readonly', '');
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, str.length);
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch (_e) {
            ok = false;
        }
        document.body.removeChild(ta);
        return ok;
    }

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(str).then(
            () => showNotification(`已复制${label}到剪贴板`, 'success'),
            () => {
                if (fallbackCopy()) showNotification(`已复制${label}到剪贴板`, 'success');
                else showNotification('复制受限，请手动选择复制', 'error');
            }
        );
    } else if (fallbackCopy()) {
        showNotification(`已复制${label}到剪贴板`, 'success');
    } else {
        showNotification('复制受限，请手动选择复制', 'error');
    }
}

// ==========================================================================
// Map Initialization, Basemap 3-Mode Switcher & Live Cursor Readout
// ==========================================================================

function getHudFitOptions(maxZoom = 7) {
    const drawerOpen = document.body.classList.contains('drawer-open');
    if (window.innerWidth <= 768) {
        const sheetH = drawerOpen ? Math.round(window.innerHeight * 0.46) : 60;
        return {
            paddingTopLeft: [24, 68],
            paddingBottomRight: [24, sheetH + 56],
            maxZoom,
            duration: 0.65,
        };
    }
    return {
        paddingTopLeft: [56, 72],
        paddingBottomRight: drawerOpen ? [420, 72] : [56, 72],
        maxZoom,
        duration: 0.65,
    };
}

function getHudPopupAutoPanPadding() {
    const drawerOpen = document.body.classList.contains('drawer-open');
    if (window.innerWidth <= 768) {
        return {
            autoPanPaddingTopLeft: L.point(14, 64),
            autoPanPaddingBottomRight: L.point(14, Math.round(window.innerHeight * 0.48)),
        };
    }
    return {
        autoPanPaddingTopLeft: L.point(24, 68),
        autoPanPaddingBottomRight: L.point(drawerOpen ? 406 : 24, 64),
    };
}

function makeMap() {
    map = L.map('allmap', {
        center: [29.5, 113.5],
        zoom: 5,
        minZoom: 2,
        maxZoom: 18,
        zoomControl: false,
        attributionControl: false,
        worldCopyJump: false,
    });

    const syncZoomAttr = () => {
        document.body.setAttribute('data-low-zoom', map.getZoom() <= 5 ? '1' : '0');
    };
    syncZoomAttr();
    map.on('zoomend', syncZoomAttr);

    map.getPane('overlayPane').style.zIndex = 400;
    map.getPane('markerPane').style.zIndex = 430;

    L.control.zoom({ position: 'bottomright' }).addTo(map);
    L.control.scale({ metric: true, imperial: false, position: 'bottomright' }).addTo(map);
    L.control.attribution({
        position: 'bottomright',
        prefix: 'NOTAMS 航图态势台 | <a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>',
    }).addTo(map);

    trajectoryLayerGroup = L.layerGroup().addTo(map);

    setBasemapMode('dark', true);
    siteInit();
    initCursorReadout();
}

function setBasemapMode(mode, isInitial = false) {
    if (!['dark', 'light', 'satellite'].includes(mode)) return;
    currentBasemapMode = mode;
    document.body.setAttribute('data-basemap', mode);

    document.querySelectorAll('.dock-seg-btn[data-basemap]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.basemap === mode);
    });

    if (currentBaseLayer) {
        map.removeLayer(currentBaseLayer);
        currentBaseLayer = null;
    }
    if (currentAnnoLayer) {
        map.removeLayer(currentAnnoLayer);
        currentAnnoLayer = null;
    }

    if (mode === 'satellite') {
        currentBaseLayer = L.tileLayer(TILE_SOURCES.gaode_img.url, TILE_SOURCES.gaode_img.options).addTo(map);
        currentAnnoLayer = L.tileLayer(TILE_SOURCES.gaode_img_anno.url, TILE_SOURCES.gaode_img_anno.options).addTo(map);
    } else {
        currentBaseLayer = L.tileLayer(TILE_SOURCES.gaode_vec.url, TILE_SOURCES.gaode_vec.options).addTo(map);
    }

    currentColorPool = PALETTES[mode] || PALETTES.dark;
    currentColor_idx = 0;

    if (!isInitial) {
        if (dict && dict.CLASSIFY) {
            assignGroupColors(dict.CLASSIFY, true);
            redrawAllNotams();
        }
        if (typeof archiveDict !== 'undefined' && archiveDict && archiveDict.CLASSIFY && typeof assignArchiveGroupColors === 'function') {
            assignArchiveGroupColors(archiveDict.CLASSIFY, true);
            drawAllArchiveNotams();
        }
        if (typeof refreshManualPolygonStyles === 'function') {
            refreshManualPolygonStyles();
        }
        if (typeof updateSidebar === 'function') {
            updateSidebar();
        }
        if (window.HudRuler && typeof window.HudRuler.refreshStyle === 'function') {
            window.HudRuler.refreshStyle();
        }
        rebuildTrajectoryGuides();
        if (window.GlobeView) {
            window.GlobeView.requestRender();
        }
    }
}

function initCursorReadout() {
    const dmsEl = document.getElementById('coordDms');
    const decEl = document.getElementById('coordDec');
    const tagEl = document.getElementById('coordModeTag');
    const btn = document.getElementById('coordReadout');

    function renderCoord(latlng, modeLabel) {
        if (!latlng || !dmsEl || !decEl) return;
        lastCursorLatLng = latlng;
        if (tagEl) tagEl.textContent = modeLabel;
        dmsEl.textContent = AeroGeo.formatDMS(latlng.lat, latlng.lng);
        decEl.textContent = AeroGeo.formatDecimal(latlng.lat, latlng.lng);
    }

    renderCoord(map.getCenter(), 'CTR');

    map.on('mousemove', e => renderCoord(e.latlng, 'PTR'));
    map.on('mouseout', () => renderCoord(map.getCenter(), 'CTR'));
    map.on('moveend', () => {
        if (tagEl && tagEl.textContent === 'CTR') {
            renderCoord(map.getCenter(), 'CTR');
        }
    });

    if (btn) {
        btn.addEventListener('click', () => {
            const pt = lastCursorLatLng || map.getCenter();
            const text = `${AeroGeo.formatDMS(pt.lat, pt.lng)} (${AeroGeo.formatDecimal(pt.lat, pt.lng)})`;
            handleCopy(text, '经纬度坐标');
        });
    }
}

// ==========================================================================
// High-DPI Vector SVG Launch Sites & Recovery Landing Zones
// ==========================================================================

function createSiteSvgHtml(label, kind = 'launch') {
    const accent = kind === 'landing' ? '#34d399' : kind === 'seaport' ? '#38bdf8' : '#22d3ee';
    const innerGlyph = kind === 'landing'
        ? `<circle cx="16" cy="16" r="4.2" stroke="${accent}" stroke-width="1.8" fill="none"/>
           <path d="M16 7v4M16 21v4M7 16h4M21 16h4" stroke="${accent}" stroke-width="1.6" stroke-linecap="round"/>`
        : `<path d="M16 7.2L20.2 21.2L16 18.4L11.8 21.2L16 7.2Z" fill="#f8fafc" stroke="${accent}" stroke-width="1.2" stroke-linejoin="round"/>`;

    const labelCls = kind === 'landing' ? 'site-pin-label landing-label' : 'site-pin-label';
    return `
        <div class="site-pin-wrap">
            <svg class="site-pin-svg" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
                <circle cx="16" cy="16" r="13" fill="rgba(8, 13, 24, 0.86)" stroke="${accent}" stroke-width="1.5" stroke-opacity="0.85"/>
                <circle cx="16" cy="16" r="9.8" stroke="${accent}" stroke-width="0.9" stroke-opacity="0.35" stroke-dasharray="2.5 2.5"/>
                ${innerGlyph}
            </svg>
            <span class="${labelCls}">${label}</span>
        </div>
    `;
}

function buildSitePopupHtml(site, isLanding = false) {
    const roleTag = isLanding ? '一子级回收着陆场' : site.seaPort ? '海上发射母港' : '航天发射场';
    const roleClass = isLanding ? 'src-manual' : 'src-faa';
    const dms = AeroGeo.formatDMS(site.lat, site.lng);
    return `
        <div class="hud-popup-card">
            <div class="hud-popup-head">
                <span class="hud-popup-code">${site.name}</span>
                <span class="src-pill ${roleClass}">${roleTag}</span>
            </div>
            <div class="hud-popup-section">
                <div class="hud-sec-label">
                    <span>${site.code}</span>
                    ${site.url ? `<a href="${site.url}" target="_blank" rel="noopener">百科详情 ↗</a>` : ''}
                </div>
                <div class="hud-time-box">
                    <div>${site.desc}</div>
                    <div class="hud-time-utc mono-num">坐标：${dms}</div>
                </div>
            </div>
        </div>
    `;
}

function siteInit() {
    launchSiteMarkers = [];
    landingZoneMarkers = [];

    LAUNCH_SITES_DATA.forEach(site => {
        if (site.id === 'wc' || site.id === 'hncs') return;
        const icon = L.divIcon({
            className: 'aero-site-marker',
            html: createSiteSvgHtml(site.shortName, site.seaPort ? 'seaport' : 'launch'),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
            popupAnchor: [0, -14],
        });
        const marker = worldMarker([site.lat, site.lng], { icon }).bindPopup(buildSitePopupHtml(site, false), {
            className: 'hud-map-popup',
            maxWidth: 320,
        });
        if (sitesVisible) marker.addTo(map);
        launchSiteMarkers.push(marker);
    });

    initHainanSites();
    map.on('zoomend', updateHainanSitesDisplay);

    LANDING_ZONES_DATA.forEach(lz => {
        const icon = L.divIcon({
            className: 'aero-site-marker',
            html: createSiteSvgHtml(lz.shortName, 'landing'),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
            popupAnchor: [0, -14],
        });
        const marker = worldMarker([lz.lat, lz.lng], { icon }).bindPopup(buildSitePopupHtml(lz, true), {
            className: 'hud-map-popup',
            maxWidth: 320,
        });
        if (sitesVisible) marker.addTo(map);
        landingZoneMarkers.push(marker);
    });
}

function initHainanSites() {
    const wc = LAUNCH_SITES_DATA.find(s => s.id === 'wc');
    const hncs = LAUNCH_SITES_DATA.find(s => s.id === 'hncs');
    if (!wc || !hncs) return;

    const cLat = (wc.lat + hncs.lat) / 2;
    const cLng = (wc.lng + hncs.lng) / 2;

    const mergedPopup = `
        <div class="hud-popup-card">
            <div class="hud-popup-head">
                <span class="hud-popup-code">文昌航天发射场群</span>
                <span class="src-pill src-faa">国家 + 商业双场区</span>
            </div>
            <div class="hud-popup-section">
                <div class="hud-sec-label">
                    <span>WSLS & HCSLS · 放大地图可查看独立工位</span>
                    <a href="${wc.url}" target="_blank" rel="noopener">文昌百科 ↗</a>
                </div>
                <div class="hud-time-box">
                    <div><b>文昌航天发射场：</b>${wc.desc}</div>
                    <div style="margin-top:5px;"><b>海南商业航天发射场：</b>${hncs.desc}</div>
                    <div class="hud-time-utc mono-num">中心：${AeroGeo.formatDMS(cLat, cLng)}</div>
                </div>
            </div>
        </div>
    `;

    hainanMergedMarker = worldMarker([cLat, cLng], {
        icon: L.divIcon({
            className: 'aero-site-marker',
            html: createSiteSvgHtml('文昌发射场群', 'launch'),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
            popupAnchor: [0, -14],
        }),
    }).bindPopup(mergedPopup, { className: 'hud-map-popup', maxWidth: 330 });

    const wcMarker = worldMarker([wc.lat, wc.lng], {
        icon: L.divIcon({
            className: 'aero-site-marker',
            html: createSiteSvgHtml(wc.shortName, 'launch'),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
            popupAnchor: [0, -14],
        }),
    }).bindPopup(buildSitePopupHtml(wc, false), { className: 'hud-map-popup', maxWidth: 320 });

    const hncsMarker = worldMarker([hncs.lat, hncs.lng], {
        icon: L.divIcon({
            className: 'aero-site-marker',
            html: createSiteSvgHtml(hncs.shortName, 'launch'),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
            popupAnchor: [0, -14],
        }),
    }).bindPopup(buildSitePopupHtml(hncs, false), { className: 'hud-map-popup', maxWidth: 320 });

    hainanSeparateMarkers = [wcMarker, hncsMarker];
    updateHainanSitesDisplay();
}

function updateHainanSitesDisplay() {
    if (!map) return;
    if (!sitesVisible) {
        if (hainanMergedMarker && map.hasLayer(hainanMergedMarker)) map.removeLayer(hainanMergedMarker);
        hainanSeparateMarkers.forEach(m => m && map.hasLayer(m) && map.removeLayer(m));
        return;
    }

    const ZOOM_THRESHOLD = 10;
    if (map.getZoom() >= ZOOM_THRESHOLD) {
        if (hainanMergedMarker && map.hasLayer(hainanMergedMarker)) map.removeLayer(hainanMergedMarker);
        hainanSeparateMarkers.forEach(m => {
            if (m && !map.hasLayer(m)) m.addTo(map);
        });
    } else {
        hainanSeparateMarkers.forEach(m => {
            if (m && map.hasLayer(m)) map.removeLayer(m);
        });
        if (hainanMergedMarker && !map.hasLayer(hainanMergedMarker)) hainanMergedMarker.addTo(map);
    }
}

function setSitesVisibility(visible) {
    sitesVisible = Boolean(visible);
    launchSiteMarkers.forEach(m => {
        if (!m) return;
        if (sitesVisible) {
            if (!map.hasLayer(m)) m.addTo(map);
        } else if (map.hasLayer(m)) {
            map.removeLayer(m);
        }
    });
    landingZoneMarkers.forEach(m => {
        if (!m) return;
        if (sitesVisible) {
            if (!map.hasLayer(m)) m.addTo(map);
        } else if (map.hasLayer(m)) {
            map.removeLayer(m);
        }
    });
    updateHainanSitesDisplay();
    if (window.GlobeView) window.GlobeView.requestRender();
}

// ==========================================================================
// Great-Circle Trajectory Guide (同窗口多落区大圆航迹引导虚线)
// ==========================================================================

function setTrajectoryVisibility(visible) {
    trajectoryVisible = Boolean(visible);
    rebuildTrajectoryGuides();
    if (window.GlobeView) window.GlobeView.requestRender();
}

function renderClusterGreatCircleGuide(centroids, colorHex) {
    if (!trajectoryLayerGroup || !centroids || centroids.length < 2) return;

    const nearest = AeroGeo.findNearestLaunchSite(centroids);
    let ordered = centroids.slice();
    let originSite = null;

    if (nearest && nearest.distKm <= 3400) {
        originSite = nearest.site;
        ordered.sort(
            (a, b) =>
                AeroGeo.haversineKm(originSite.lat, originSite.lng, a[0], a[1]) -
                AeroGeo.haversineKm(originSite.lat, originSite.lng, b[0], b[1])
        );
    } else {
        ordered.sort((a, b) => a[1] - b[1]);
    }

    const waypoints = originSite ? [[originSite.lat, originSite.lng], ...ordered] : ordered;

    for (let i = 0; i < waypoints.length - 1; i++) {
        const p1 = waypoints[i];
        const p2 = waypoints[i + 1];
        const distKm = AeroGeo.haversineKm(p1[0], p1[1], p2[0], p2[1]);
        if (distKm < 15 || distKm > 12000) continue;

        const arcPts = AeroGeo.greatCircleArc(p1, p2, 40);
        const line = L.polyline(arcPts, {
            color: normalizeHex6(colorHex),
            weight: i === 0 && originSite ? 1.6 : 2.0,
            opacity: i === 0 && originSite ? 0.55 : 0.78,
            dashArray: '6, 6',
            interactive: false,
        });
        trajectoryLayerGroup.addLayer(line);

        // Add subtle azimuth & range badge on the inter-zone trajectory segment
        if (!originSite || i >= 1) {
            const mid = arcPts[Math.floor(arcPts.length / 2)];
            const az = Math.round(AeroGeo.initialBearingDeg(p1[0], p1[1], p2[0], p2[1]));
            const badge = L.marker(mid, {
                interactive: false,
                icon: L.divIcon({
                    className: 'aero-site-marker',
                    html: `<div class="traj-midpoint-badge">AZ ${String(az).padStart(3, '0')}° · ${Math.round(distKm)}km</div>`,
                    iconSize: [96, 18],
                    iconAnchor: [48, 9],
                }),
            });
            trajectoryLayerGroup.addLayer(badge);
        }
    }
}

function rebuildTrajectoryGuides() {
    if (window.GlobeView) window.GlobeView.requestRender();
    if (!trajectoryLayerGroup) return;
    trajectoryLayerGroup.clearLayers();
    if (!trajectoryVisible) return;

    // 1. Live window clusters with >= 2 visible drop zones
    if (dict && dict.CLASSIFY && dict.NUM > 0) {
        const codeToIdx = {};
        dict.CODE.forEach((c, idx) => { codeToIdx[c] = idx; });
        for (const [groupKey, codes] of Object.entries(dict.CLASSIFY)) {
            const centroids = [];
            for (const c of codes) {
                const idx = codeToIdx[c];
                if (idx === undefined || visibleState[idx] === false) continue;
                const poly = polygonAuto[idx];
                if (poly && poly._hudMeta && poly._hudMeta.centroid) {
                    centroids.push(poly._hudMeta.centroid);
                }
            }
            if (centroids.length >= 2) {
                renderClusterGreatCircleGuide(centroids, groupColors[groupKey] || '#22d3ee');
            }
        }
    }

    // 2. Archive clusters with >= 2 visible drop zones
    if (typeof archiveDict !== 'undefined' && archiveDict && archiveDict.CLASSIFY && archiveDict.NUM > 0) {
        const codeToIdx = {};
        archiveDict.CODE.forEach((c, idx) => { codeToIdx[c] = idx; });
        for (const [groupKey, codes] of Object.entries(archiveDict.CLASSIFY)) {
            const centroids = [];
            for (const c of codes) {
                const idx = codeToIdx[c];
                if (idx === undefined || archiveVisibleState[idx] === false) continue;
                const poly = polygonArchive[idx];
                if (poly && poly._hudMeta && poly._hudMeta.centroid) {
                    centroids.push(poly._hudMeta.centroid);
                }
            }
            if (centroids.length >= 2) {
                renderClusterGreatCircleGuide(centroids, archiveGroupColors[groupKey] || '#a78bfa');
            }
        }
    }

    // 3. Multi-area Manual NOTAM groups sharing baseCode
    if (typeof manualNotams !== 'undefined' && Array.isArray(manualNotams) && manualNotams.length >= 2) {
        const byBase = {};
        manualNotams.forEach(item => {
            if (manualVisibleState[item.id] === false || !item.polygon || !item.baseCode) return;
            byBase[item.baseCode] = byBase[item.baseCode] || { color: item.color, centroids: [] };
            if (item.metrics && item.metrics.centroid) {
                byBase[item.baseCode].centroids.push(item.metrics.centroid);
            }
        });
        Object.values(byBase).forEach(grp => {
            if (grp.centroids.length >= 2) {
                renderClusterGreatCircleGuide(grp.centroids, grp.color);
            }
        });
    }
}

// ==========================================================================
// Polygon Rendering, Structured HUD Popup & Bidirectional Hover Linkage
// ==========================================================================

function parseCoordinatesToPoints(coordStr) {
    if (!coordStr) return [];
    const rawPts = String(coordStr)
        .split('-')
        .map(tok => AeroGeo.parseCoordToken(tok))
        .filter(Boolean);
    return AeroGeo.unwrapAndRepairLatLngs(rawPts);
}

function getSourceMeta(source) {
    const mapInfo = {
        DAIP: { label: 'DAIP 航警', pillClass: 'src-daip', kind: 'aero', dashArray: null, url: 'https://www.daip.jcs.mil/daip/mobile/index' },
        FNS_NOTAM: { label: 'FAA 航警', pillClass: 'src-faa', kind: 'aero', dashArray: null, url: 'https://notams.aim.faa.gov/notamSearch/' },
        DINS: { label: 'DINS 航警', pillClass: 'src-faa', kind: 'aero', dashArray: null, url: 'https://notams.aim.faa.gov/notamSearch/' },
        ICAO_NOTAM: { label: 'ICAO 航警', pillClass: 'src-faa', kind: 'aero', dashArray: null, url: '' },
        MSA_NAV: { label: '海事局 MSA', pillClass: 'src-msa', kind: 'marine', dashArray: '10, 5, 2, 5', url: 'https://www.msa.gov.cn/page/channelArticles.do?channelids=9C219298-B27F-460E-995A-99401B3FF6AF' },
        MSI_NAV: { label: 'NGA 海事', pillClass: 'src-msa', kind: 'marine', dashArray: '10, 5, 2, 5', url: 'https://msi.nga.mil/' },
        ARCHIVE: { label: '历史归档', pillClass: 'src-archive', kind: 'archive', dashArray: '6, 5', url: 'https://notams.aim.faa.gov/notamSearch/' },
        MANUAL: { label: '手动绘区', pillClass: 'src-manual', kind: 'aero', dashArray: null, url: '' },
    };
    return mapInfo[source] || mapInfo.DAIP;
}

function buildHudPopupHtml(meta, uid) {
    const srcMeta = getSourceMeta(meta.isArchive ? 'ARCHIVE' : meta.source);
    const windows = AeroGeo.parseUtcWindows(meta.time);
    const winState = AeroGeo.evaluateWindowState(windows);

    let timeBlockHtml = '<div class="hud-time-box">未标注标准生效窗口</div>';
    if (windows.length > 0) {
        const primary = winState.activeOrNextWin || windows[0];
        let altHtml = '';
        if (windows.length > 1) {
            const altItems = windows
                .slice(1)
                .map((w, idx) => `<div class="alternate-time-item mono-num">#${idx + 2} ${w.bjtCompact} (${w.utcCompact})</div>`)
                .join('');
            altHtml = `
                <button class="toggle-alternate-btn" type="button" data-alt-target="alt-${uid}">
                    展开 ${windows.length - 1} 个备用窗口 ▾
                </button>
                <div class="alternate-times" id="alt-${uid}" style="display: none;">${altItems}</div>
            `;
        }
        timeBlockHtml = `
            <div class="hud-time-box">
                <div class="mono-num">${primary.bjtCompact}</div>
                <div class="hud-time-utc mono-num">UTC: ${primary.utcCompact}</div>
                ${altHtml}
            </div>
        `;
    } else if (meta.time && meta.time !== 'null') {
        timeBlockHtml = `<div class="hud-time-box mono-num">${escapeHtmlSafe(meta.time)}</div>`;
    }

    const altDisplay = !meta.altitude || meta.altitude === '0'
        ? (srcMeta.kind === 'marine' ? 'SFC 海面' : '0 ~ INF 米')
        : meta.altitude.replace('米', 'm');

    const envTitle = meta.geometryType === 'circle'
        ? '圆心半径'
        : meta.geometryType === 'sector'
            ? '扇形参数'
            : '包络尺度';
    const envVal = meta.envelopeLabel || `${meta.lengthKm}×${meta.widthKm}km`;
    const centerInfoHtml = meta.geometryType === 'circle' && Array.isArray(meta.center)
        ? `<div class="hud-time-utc mono-num" style="margin-top:4px;">圆心坐标：${AeroGeo.formatDMS(meta.center[0], meta.center[1])}</div>`
        : '';

    return `
        <div class="hud-popup-card">
            <div class="hud-popup-head">
                <span class="hud-popup-code mono-num">
                    <span class="hud-popup-swatch" style="background:${meta.color}; box-shadow:0 0 8px ${meta.color};"></span>
                    ${escapeHtmlSafe(meta.code)}
                </span>
                <span class="src-pill ${srcMeta.pillClass}">${srcMeta.label}</span>
            </div>

            <div class="hud-popup-grid">
                <div class="hud-stat-cell">
                    <div class="hud-stat-label">垂直高度层</div>
                    <div class="hud-stat-val mono-num">${escapeHtmlSafe(altDisplay)}</div>
                </div>
                <div class="hud-stat-cell">
                    <div class="hud-stat-label">球面面积</div>
                    <div class="hud-stat-val mono-num">${AeroGeo.formatArea(meta.areaKm2)}</div>
                </div>
                <div class="hud-stat-cell">
                    <div class="hud-stat-label">${envTitle}</div>
                    <div class="hud-stat-val mono-num">${escapeHtmlSafe(envVal)}</div>
                </div>
            </div>

            <div class="hud-popup-section">
                <div class="hud-sec-label">
                    <span>生效时间窗口 ${meta.fir ? `· FIR ${escapeHtmlSafe(meta.fir)}` : ''}</span>
                    ${srcMeta.url ? `<a href="${srcMeta.url}" target="_blank" rel="noopener">数据源 ↗</a>` : `<span>${escapeHtmlSafe(meta.shapeBadge || `${meta.vertexCount} 顶点`)}</span>`}
                </div>
                ${timeBlockHtml}
                ${centerInfoHtml}
            </div>

            <div class="hud-popup-actions">
                <button type="button" class="hud-copy-btn" data-copy-kind="raw">原始报文</button>
                <button type="button" class="hud-copy-btn" data-copy-kind="coords">标准坐标串</button>
                <button type="button" class="hud-copy-btn" data-copy-kind="geojson">GeoJSON</button>
            </div>
        </div>
    `;
}

function escapeHtmlSafe(str) {
    const div = document.createElement('div');
    div.textContent = String(str ?? '');
    return div.innerHTML;
}

function bindHudPopupEvents(polygonLayer, meta, uid) {
    polygonLayer.bindPopup(() => buildHudPopupHtml(meta, uid), Object.assign({
        maxWidth: 340,
        className: 'hud-map-popup',
    }, getHudPopupAutoPanPadding()));

    polygonLayer.on('popupopen', e => {
        const el = e.popup.getElement();
        if (!el) return;

        el.querySelectorAll('.hud-copy-btn').forEach(btn => {
            btn.onclick = ev => {
                ev.stopPropagation();
                const kind = btn.dataset.copyKind;
                if (kind === 'raw') {
                    handleCopy(meta.rawMessage || meta.coordinates, '原始报文');
                } else if (kind === 'coords') {
                    handleCopy(meta.coordinates, '标准坐标串');
                } else if (kind === 'geojson') {
                    handleCopy(AeroGeo.buildGeoJSON(meta), 'GeoJSON');
                }
            };
        });

        const altBtn = el.querySelector('.toggle-alternate-btn');
        if (altBtn) {
            altBtn.onclick = ev => {
                ev.stopPropagation();
                const box = el.querySelector(`#${altBtn.dataset.altTarget}`);
                if (!box) return;
                const hidden = box.style.display === 'none';
                box.style.display = hidden ? 'flex' : 'none';
                const cnt = box.querySelectorAll('.alternate-time-item').length;
                altBtn.textContent = hidden ? '收起备用窗口 ▴' : `展开 ${cnt} 个备用窗口 ▾`;
            };
        }
    });
}

function createTacticalLayer(geometry, coordStr, meta, uid) {
    const srcMeta = getSourceMeta(meta.isArchive ? 'ARCHIVE' : meta.source);
    const hexColor = normalizeHex6(meta.color);
    const baseWeight = srcMeta.kind === 'marine' ? 2.2 : 2.0;
    const baseFillOpacity = currentBasemapMode === 'light' ? 0.28 : 0.24;

    const styleOpts = {
        color: hexColor,
        weight: baseWeight,
        opacity: 0.94,
        fillColor: hexColor,
        fillOpacity: baseFillOpacity,
        dashArray: srcMeta.dashArray,
    };

    let layer = null;
    if (geometry?.type === 'circle' && Array.isArray(geometry.center) && geometry.radiusMeters > 0) {
        layer = worldCircle(geometry.center, Object.assign({}, styleOpts, { radius: Number(geometry.radiusMeters) }));
    } else {
        const pts = geometry?.points || meta.latlngs || parseCoordinatesToPoints(coordStr);
        if (!pts || pts.length < 3) return null;
        layer = worldPolygon(pts, styleOpts, geometry);
    }

    layer.isNotam = true;
    layer._hudMeta = meta;
    layer._baseStyle = {
        color: hexColor,
        weight: baseWeight,
        opacity: 0.94,
        fillColor: hexColor,
        fillOpacity: baseFillOpacity,
        dashArray: srcMeta.dashArray,
        kind: srcMeta.kind,
    };

    layer.addTo(map);
    layer.on('add', () => {
        requestAnimationFrame(() => applyPolygonTacticalPattern(layer, hexColor, srcMeta.kind, false));
    });
    requestAnimationFrame(() => applyPolygonTacticalPattern(layer, hexColor, srcMeta.kind, false));

    bindHudPopupEvents(layer, meta, uid);
    return layer;
}

function createTacticalPolygon(latlngs, meta, uid) {
    return createTacticalLayer(meta.geometry || null, meta.coordinates || '', Object.assign({}, meta, { latlngs }), uid);
}

function drawNot(COORstrin, timee, codee, altitude, numm, col, is_self, rawmessage, source, geometry = null) {
    const desc = AeroGeo.describeGeometry(geometry, COORstrin);
    if (!desc.latlngs || desc.latlngs.length < 3) return null;

    const hexColor = normalizeHex6(col);
    const fir = AeroGeo.extractFir(rawmessage, codee);
    const clusterId = findClusterKeyForCode(codee);

    const meta = {
        index: numm,
        code: codee || `ZONE-${numm + 1}`,
        coordinates: COORstrin || '',
        geometry: geometry || null,
        geometryType: desc.geometryType,
        center: desc.center || null,
        radiusMeters: desc.radiusMeters || 0,
        envelopeLabel: desc.envelopeLabel,
        shapeBadge: desc.shapeBadge,
        time: timee || '',
        altitude: altitude || '0',
        rawMessage: rawmessage || '',
        source: is_self ? 'MANUAL' : (source || 'DAIP'),
        isArchive: false,
        fir,
        clusterId,
        color: hexColor,
        latlngs: desc.latlngs,
        areaKm2: desc.areaKm2,
        lengthKm: desc.lengthKm,
        widthKm: desc.widthKm,
        centroid: desc.centroid,
        vertexCount: desc.vertexCount,
    };

    const poly = createTacticalLayer(geometry, COORstrin, meta, `live-${numm}`);
    if (!poly) return null;

    if (!is_self) {
        poly.on('mouseover', () => {
            hoverHighlightNotam(numm, true);
        });
        poly.on('mouseout', () => {
            hoverUnhighlightNotam(numm, true);
        });
        polygonAuto[numm] = poly;
    } else {
        polygon[numm] = poly;
    }
    return poly;
}

function findClusterKeyForCode(code) {
    if (!dict || !dict.CLASSIFY) return '';
    for (const [k, codes] of Object.entries(dict.CLASSIFY)) {
        if (codes.includes(code)) return k;
    }
    return '';
}

function assignGroupColors(classify, preserveCustom = false) {
    const nextColors = {};
    currentColor_idx = 0;
    Object.keys(classify || {}).forEach(key => {
        if (preserveCustom && customGroupColors[key]) {
            nextColors[key] = customGroupColors[key];
        } else {
            nextColors[key] = randomColor();
        }
    });
    groupColors = nextColors;
}

function getColorForCode(code) {
    if (!dict || !dict.CLASSIFY) return currentColorPool[0];
    for (const [group, codes] of Object.entries(dict.CLASSIFY)) {
        if (codes.includes(code)) {
            return groupColors[group] || currentColorPool[0];
        }
    }
    return currentColorPool[0];
}

function redrawAllNotams() {
    if (!dict || dict.NUM === 0) {
        rebuildTrajectoryGuides();
        return;
    }
    const savedVis = Object.assign({}, visibleState);
    polygonAuto.forEach(p => p && map.hasLayer(p) && map.removeLayer(p));
    polygonAuto = [];
    originalPolygonStyles = {};

    for (let i = 0; i < dict.NUM; i++) {
        const col = getColorForCode(dict.CODE[i]);
        drawNot(
            dict.COORDINATES[i],
            dict.TIME[i],
            dict.CODE[i],
            dict.ALTITUDE?.[i] || '0',
            i,
            col,
            0,
            dict.RAWMESSAGE?.[i] || '',
            dict.SOURCE?.[i] || 'DAIP',
            dict.GEOMETRY?.[i] || null
        );
        if (savedVis[i] === false && polygonAuto[i]) {
            map.removeLayer(polygonAuto[i]);
        }
    }
    visibleState = savedVis;
    rebuildTrajectoryGuides();
}

// Bidirectional Hover Linkage (Map <-> Inspector Drawer + Sibling Cluster Glow)
function setSinglePolyHoverStyle(poly, mode) {
    if (!poly || !poly._baseStyle || !map.hasLayer(poly)) return;
    const base = poly._baseStyle;
    if (mode === 'primary') {
        poly.setStyle({
            weight: 3.8,
            opacity: 1,
            fillOpacity: 0.45,
        });
        if (poly.bringToFront) poly.bringToFront();
        applyPolygonTacticalPattern(poly, base.color, base.kind, true);
    } else if (mode === 'sibling') {
        poly.setStyle({
            weight: 2.8,
            opacity: 1,
            fillOpacity: 0.34,
        });
        applyPolygonTacticalPattern(poly, base.color, base.kind, true);
    } else {
        poly.setStyle({
            weight: base.weight,
            opacity: base.opacity,
            fillOpacity: base.fillOpacity,
        });
        applyPolygonTacticalPattern(poly, base.color, base.kind, false);
    }
}

function hoverHighlightNotam(idx, fromMap = false) {
    const poly = polygonAuto[idx];
    if (!poly) return;
    const clusterId = poly._hudMeta?.clusterId;

    // Highlight sibling zones in same launch window cluster with soft glow
    if (clusterId && dict && dict.CLASSIFY && dict.CLASSIFY[clusterId]) {
        dict.CODE.forEach((c, i) => {
            if (i !== idx && dict.CLASSIFY[clusterId].includes(c)) {
                setSinglePolyHoverStyle(polygonAuto[i], 'sibling');
            }
        });
    }
    setSinglePolyHoverStyle(poly, 'primary');

    const rowEl = document.querySelector(`.zone-row[data-live-idx="${idx}"]`);
    if (rowEl) rowEl.classList.add('is-row-hovered');
    if (clusterId) {
        const cardEl = document.querySelector(`.cluster-card[data-cluster-id="${clusterId}"]`);
        if (cardEl) cardEl.classList.add('is-linked-hover');
        const tlSeg = document.querySelector(`.timeline-seg[data-cluster-id="${clusterId}"]`);
        if (tlSeg) tlSeg.classList.add('is-hovered');
    }
    if (fromMap && rowEl) {
        rowEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight({ kind: 'live', idx, clusterId });
    }
}

function hoverUnhighlightNotam(idx) {
    const poly = polygonAuto[idx];
    const clusterId = poly?._hudMeta?.clusterId;
    if (clusterId && dict && dict.CLASSIFY && dict.CLASSIFY[clusterId]) {
        dict.CODE.forEach((c, i) => {
            if (dict.CLASSIFY[clusterId].includes(c)) {
                setSinglePolyHoverStyle(polygonAuto[i], 'reset');
            }
        });
    } else if (poly) {
        setSinglePolyHoverStyle(poly, 'reset');
    }

    document.querySelectorAll('.zone-row.is-row-hovered').forEach(el => el.classList.remove('is-row-hovered'));
    document.querySelectorAll('.cluster-card.is-linked-hover').forEach(el => el.classList.remove('is-linked-hover'));
    document.querySelectorAll('.timeline-seg.is-hovered').forEach(el => el.classList.remove('is-hovered'));
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight(null);
    }
}

function hoverHighlightCluster(clusterId) {
    if (!dict || !dict.CLASSIFY || !dict.CLASSIFY[clusterId]) return;
    const codes = dict.CLASSIFY[clusterId];
    dict.CODE.forEach((c, i) => {
        if (codes.includes(c)) setSinglePolyHoverStyle(polygonAuto[i], 'primary');
    });
    const tlSeg = document.querySelector(`.timeline-seg[data-cluster-id="${clusterId}"]`);
    if (tlSeg) tlSeg.classList.add('is-hovered');
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight({ kind: 'cluster', clusterId });
    }
}

function hoverUnhighlightCluster(clusterId) {
    if (!dict || !dict.CLASSIFY || !dict.CLASSIFY[clusterId]) return;
    const codes = dict.CLASSIFY[clusterId];
    dict.CODE.forEach((c, i) => {
        if (codes.includes(c)) setSinglePolyHoverStyle(polygonAuto[i], 'reset');
    });
    document.querySelectorAll('.timeline-seg.is-hovered').forEach(el => el.classList.remove('is-hovered'));
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight(null);
    }
}

// Initialize Leaflet map immediately on script load
makeMap();
