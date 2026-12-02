// ==========================================================================
// NOTAMS · Interactive 3D Globe View (Gaode Web Mercator Tiles + Offline Fallback)
// WebGL Analytical Ray-Sphere + Rayleigh Halo + Retina Vector HUD
// ==========================================================================

(function () {
    const DEG2RAD = Math.PI / 180;
    const RAD2DEG = 180 / Math.PI;

    const GLOBE_MIN_ZOOM = 1.65;
    const GLOBE_MAX_ZOOM = 6.2;
    const BASE_TILE_ZOOM = 3; // Gaode minNativeZoom = 3 (8x8 = 2048x2048 global Mercator atlas)
    const MAX_DETAIL_TILE_ZOOM = 7;
    const MAX_TILE_CONCURRENCY = 16;
    const MAX_TILE_CACHE_ENTRIES = 520;

    // Curated Chinese geographic & oceanic orientation labels on the 3D sphere
    const GEO_LABELS = [
        { name: '中 国', lat: 35.2, lng: 104.2, kind: 'country', minZoom: 1.6 },
        { name: '澳大利亚', lat: -25.0, lng: 134.5, kind: 'country', minZoom: 1.6 },
        { name: '俄罗斯', lat: 61.5, lng: 96.0, kind: 'country', minZoom: 1.8 },
        { name: '印 度', lat: 22.0, lng: 79.0, kind: 'country', minZoom: 1.9 },
        { name: '哈萨克斯坦', lat: 48.0, lng: 67.5, kind: 'country', minZoom: 2.3 },
        { name: '蒙 古', lat: 46.8, lng: 103.8, kind: 'country', minZoom: 2.3 },
        { name: '日 本', lat: 36.5, lng: 138.5, kind: 'country', minZoom: 2.1 },
        { name: '菲律宾', lat: 12.6, lng: 122.0, kind: 'country', minZoom: 2.2 },
        { name: '越 南', lat: 16.2, lng: 107.8, kind: 'country', minZoom: 2.4 },
        { name: '马来西亚', lat: 3.8, lng: 102.2, kind: 'country', minZoom: 2.4 },
        { name: '新加坡 · WSJC', lat: 1.35, lng: 103.82, kind: 'fir', minZoom: 2.0 },
        { name: '印度尼西亚', lat: -2.2, lng: 117.5, kind: 'country', minZoom: 2.0 },
        { name: '美 国', lat: 39.5, lng: -98.5, kind: 'country', minZoom: 1.8 },
        { name: '巴 西', lat: -10.5, lng: -53.0, kind: 'country', minZoom: 1.8 },
        { name: '太 平 洋', lat: 14.0, lng: 158.0, kind: 'ocean', minZoom: 1.6 },
        { name: '南太平洋', lat: -24.0, lng: -145.0, kind: 'ocean', minZoom: 1.6 },
        { name: '印 度 洋', lat: -20.0, lng: 82.0, kind: 'ocean', minZoom: 1.6 },
        { name: '大 西 洋', lat: 24.0, lng: -38.0, kind: 'ocean', minZoom: 1.6 },
        { name: '南 海', lat: 14.2, lng: 114.2, kind: 'sea', minZoom: 2.1 },
        { name: '东 海', lat: 28.8, lng: 125.5, kind: 'sea', minZoom: 2.4 },
        { name: '孟加拉湾', lat: 14.5, lng: 88.0, kind: 'sea', minZoom: 2.2 },
        { name: 'YMMM · 墨尔本洋区', lat: -36.5, lng: 108.0, kind: 'fir', minZoom: 2.0 },
    ];

    let viewportEl = null;
    let glCanvas = null;
    let overlayCanvas = null;
    let overlayCtx = null;
    let popupHost = null;
    let altBadgeEl = null;

    let isActive = false;
    let isTransitioning = false;
    let camLat = 24.0;
    let camLng = 112.0;
    let camZoom = 2.65;

    // Smooth visual X-offset to keep globe centered in unobstructed canvas left of Inspector Drawer
    let currentOffsetX = 0;
    let targetOffsetX = 0;

    // Inertia drag & touch pinch-zoom state
    let pointerDownInfo = null;
    const activeTouchPointers = new Map();
    let pinchLastDist = 0;
    let velLat = 0;
    let velLng = 0;
    let lastMoveTs = 0;
    let inertiaRaf = 0;

    // Camera fly animation state
    let flyAnim = null;
    let renderQueued = false;
    let wheelCooldownUntil = 0;

    // Vector & Texture Assets (physical coastlines & Blue Marble used strictly as polar / offline fallback)
    let assetsLoaded = false;
    let assetsLoading = false;
    let coastlineArcs3D = []; // Physical coastlines only (never Natural Earth political borders)
    let landRingsLonLat = []; // Array of Array<[lon, lat]> for offscreen land mask & 2D fallback
    let satImage = null;
    let satImageReady = false;
    let landMaskCanvas = null;

    // WebGL state
    let gl = null;
    let glProgram = null;
    let glUniforms = {};
    let glLandTex = null;
    let glSatTex = null;
    let glBaseTex = null;
    let glDetailTex = null;
    let glQuadBuf = null;
    let glMaxPatchTiles = 14; // refined from gl.MAX_TEXTURE_SIZE during initWebGL

    // Gaode Web Mercator Tile Streaming State (Base z=3 Global Atlas + Dynamic LOD Detail Patch)
    const tileCache = new Map(); // key: `${kind}/${z}/${x}/${y}` -> { status: 'loading'|'loaded'|'error', img, annoImg, canvas }
    const tileQueue = [];
    const tileQueueSet = new Set();
    let activeTileFetches = 0;

    function createBaseAtlas() {
        const canvas = document.createElement('canvas');
        canvas.width = 256 * (1 << BASE_TILE_ZOOM);
        canvas.height = 256 * (1 << BASE_TILE_ZOOM);
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return {
            canvas,
            ctx,
            dirty: false,
            loadedCount: 0,
            requested: false,
        };
    }

    const baseAtlases = {
        vec: null,
        sat: null,
    };
    let uploadedBaseKind = null;

    const detailAtlas = {
        canvas: null,
        ctx: null,
        kind: null,
        z: 0,
        x0: 0,
        y0: 0,
        cols: 8,
        rows: 8,
        dirty: false,
        loadedCount: 0,
    };

    // Cached hatch patterns, site icon images & interactive hit targets
    const hatchCache = new Map();
    const siteIconCache = new Map();
    let frameHitZones = [];

    function getSiteIconImage(url) {
        if (!url) return null;
        let entry = siteIconCache.get(url);
        if (!entry) {
            const img = new Image();
            entry = { img, ready: false };
            img.onload = () => {
                entry.ready = true;
                requestRender();
            };
            img.src = url;
            siteIconCache.set(url, entry);
        }
        return entry.ready ? entry.img : null;
    }
    let frameHitSites = [];
    let hoveredTarget = null; // { type: 'live'|'archive'|'manual'|'site', idx, id, clusterId }
    let externalHighlight = null; // { kind: 'zone'|'cluster'|'archive'|'manual', idx, id, clusterId }
    let openGlobePopups = []; // Array<{ key, lat, lng, meta, pinned, anchorEl, wrapperEl }>
    let globePopupZCounter = 31;

    // Precomputed graticule 3D polylines (15 deg grid)
    const graticuleLines3D = [];

    function clamp(v, lo, hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    function normalizeLng(lng) {
        return (((lng + 180) % 360) + 360) % 360 - 180;
    }

    function latLngToVec3(latDeg, lngDeg) {
        const phi = latDeg * DEG2RAD;
        const lam = lngDeg * DEG2RAD;
        const cp = Math.cos(phi);
        return [cp * Math.sin(lam), Math.sin(phi), cp * Math.cos(lam)];
    }

    function vec3ToLatLng(x, y, z) {
        const r = Math.hypot(x, y, z) || 1;
        const lat = Math.asin(clamp(y / r, -1, 1)) * RAD2DEG;
        const lng = Math.atan2(x, z) * RAD2DEG;
        return [lat, lng];
    }

    function buildGraticules() {
        if (graticuleLines3D.length > 0) return;
        for (let lon = -180; lon < 180; lon += 15) {
            const isMajor = lon === 0 || lon === -180;
            const pts = [];
            for (let lat = -84; lat <= 84; lat += 3) {
                pts.push(...latLngToVec3(lat, lon));
            }
            graticuleLines3D.push({ major: isMajor, coords: new Float32Array(pts) });
        }
        for (let lat = -75; lat <= 75; lat += 15) {
            const isEquator = lat === 0;
            const pts = [];
            for (let lon = -180; lon <= 180; lon += 3) {
                pts.push(...latLngToVec3(lat, lon));
            }
            graticuleLines3D.push({ major: isEquator, equator: isEquator, coords: new Float32Array(pts) });
        }
    }

    // =========================================================================
    // Minimal Self-Contained TopoJSON Decoder (Land Rings + Coastlines + Borders)
    // =========================================================================

    function decodeTopoJSON(topo) {
        const scale = topo.transform ? topo.transform.scale : [1, 1];
        const translate = topo.transform ? topo.transform.translate : [0, 0];

        const decodedArcs = topo.arcs.map(arc => {
            let x = 0;
            let y = 0;
            const out = new Array(arc.length);
            for (let i = 0; i < arc.length; i++) {
                x += arc[i][0];
                y += arc[i][1];
                out[i] = [translate[0] + x * scale[0], translate[1] + y * scale[1]];
            }
            return out;
        });

        function stitchRing(arcIndices) {
            const coords = [];
            for (let k = 0; k < arcIndices.length; k++) {
                const idx = arcIndices[k];
                const arc = idx >= 0 ? decodedArcs[idx] : decodedArcs[~idx].slice().reverse();
                for (let p = k > 0 ? 1 : 0; p < arc.length; p++) {
                    coords.push(arc[p]);
                }
            }
            return coords;
        }

        const coastlineIdxSet = new Set();
        const rings = [];

        function collectLandGeom(geom) {
            if (!geom) return;
            if (geom.type === 'GeometryCollection') {
                (geom.geometries || []).forEach(collectLandGeom);
            } else if (geom.type === 'Polygon') {
                (geom.arcs || []).forEach((ringArcs, rIdx) => {
                    ringArcs.forEach(a => coastlineIdxSet.add(a >= 0 ? a : ~a));
                    if (rIdx === 0) rings.push(stitchRing(ringArcs));
                    else rings.push(Object.assign(stitchRing(ringArcs), { isHole: true }));
                });
            } else if (geom.type === 'MultiPolygon') {
                (geom.arcs || []).forEach(polyArcs => {
                    polyArcs.forEach((ringArcs, rIdx) => {
                        ringArcs.forEach(a => coastlineIdxSet.add(a >= 0 ? a : ~a));
                        if (rIdx === 0) rings.push(stitchRing(ringArcs));
                        else rings.push(Object.assign(stitchRing(ringArcs), { isHole: true }));
                    });
                });
            }
        }

        collectLandGeom(topo.objects?.land);

        function arcToFloat32(lonLatArr) {
            // Subdivide long segments (> 2.5 deg) so coastlines curve smoothly on the sphere
            const dense = [];
            for (let i = 0; i < lonLatArr.length; i++) {
                const [lon1, lat1] = lonLatArr[i];
                dense.push(...latLngToVec3(lat1, lon1));
                if (i < lonLatArr.length - 1) {
                    const [lon2, lat2] = lonLatArr[i + 1];
                    const dLon = lon2 - lon1;
                    const dLat = lat2 - lat1;
                    if (Math.abs(dLon) < 90) {
                        const steps = Math.floor(Math.hypot(dLon, dLat) / 2.2);
                        for (let s = 1; s <= steps; s++) {
                            const t = s / (steps + 1);
                            dense.push(...latLngToVec3(lat1 + dLat * t, lon1 + dLon * t));
                        }
                    }
                }
            }
            return new Float32Array(dense);
        }

        coastlineArcs3D = Array.from(coastlineIdxSet).map(idx => arcToFloat32(decodedArcs[idx]));
        landRingsLonLat = rings;

        // Build 4096x2048 equirectangular land mask canvas for WebGL shader
        const maskW = 4096;
        const maskH = 2048;
        landMaskCanvas = document.createElement('canvas');
        landMaskCanvas.width = maskW;
        landMaskCanvas.height = maskH;
        const mctx = landMaskCanvas.getContext('2d');
        mctx.fillStyle = '#000000';
        mctx.fillRect(0, 0, maskW, maskH);

        // Draw outer land polygons white, holes black
        for (const ring of rings) {
            if (ring.length < 3) continue;
            mctx.beginPath();
            for (let i = 0; i < ring.length; i++) {
                const x = ((ring[i][0] + 180) / 360) * maskW;
                const y = ((90 - ring[i][1]) / 180) * maskH;
                if (i === 0) mctx.moveTo(x, y);
                else mctx.lineTo(x, y);
            }
            mctx.closePath();
            mctx.fillStyle = ring.isHole ? '#000000' : '#ffffff';
            mctx.fill();
        }

        uploadLandMaskToWebGL();
    }

    async function ensureAssetsLoaded() {
        if (assetsLoaded || assetsLoading) return;
        assetsLoading = true;
        buildGraticules();

        const topoPromise = fetch('statics/globe/world-topo.json')
            .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
            .then(topo => {
                decodeTopoJSON(topo);
                requestRender();
            })
            .catch(err => {
                console.warn('[GlobeView] 加载离线陆地拓扑失败:', err);
            });

        const imgPromise = new Promise(resolve => {
            const img = new Image();
            img.decoding = 'async';
            img.onload = () => {
                satImage = img;
                satImageReady = true;
                uploadSatTextureToWebGL();
                requestRender();
                resolve();
            };
            img.onerror = () => {
                console.warn('[GlobeView] 加载离线卫星贴图失败，使用程序化球面着色');
                resolve();
            };
            img.src = 'statics/globe/earth-satellite.jpg';
        });

        await Promise.all([topoPromise, imgPromise]);
        assetsLoaded = true;
        assetsLoading = false;
        requestRender();
    }

    // =========================================================================
    // WebGL1 Per-Pixel Analytical Ray-Sphere + Rayleigh Atmosphere + Starfield
    // =========================================================================

    function initWebGL() {
        if (!glCanvas) return false;
        const opts = {
            alpha: false,
            antialias: true,
            depth: false,
            stencil: false,
            preserveDrawingBuffer: true,
        };
        gl = glCanvas.getContext('webgl', opts) || glCanvas.getContext('experimental-webgl', opts);
        if (!gl) return false;

        const vsSource = `
            attribute vec2 a_pos;
            void main() {
                gl_Position = vec4(a_pos, 0.0, 1.0);
            }
        `;

        const fsSource = `
            precision highp float;

            uniform vec2 u_res;
            uniform vec2 u_centerPx;
            uniform float u_radius;
            uniform vec2 u_camAngles;
            uniform int u_mode;
            uniform float u_landReady;
            uniform float u_satReady;
            uniform float u_baseReady;
            uniform vec4 u_detailRect;
            uniform vec2 u_detailSpan;
            uniform sampler2D u_landMask;
            uniform sampler2D u_satTex;
            uniform sampler2D u_baseTex;
            uniform sampler2D u_detailTex;

            vec3 applyDarkVectorFilter(vec3 c) {
                // Match 2D dark vector CSS filter: invert(100%) hue-rotate(192deg) saturate(135%) brightness(86%) contrast(106%)
                c = 1.0 - c;
                float a = 192.0 * 0.0174532925;
                float cs = cos(a);
                float sn = sin(a);
                mat3 hueMat = mat3(
                    0.213 + cs * 0.787 - sn * 0.213, 0.213 - cs * 0.213 + sn * 0.143, 0.213 - cs * 0.213 - sn * 0.787,
                    0.715 - cs * 0.715 - sn * 0.715, 0.715 + cs * 0.285 + sn * 0.140, 0.715 - cs * 0.715 + sn * 0.715,
                    0.072 - cs * 0.072 + sn * 0.928, 0.072 - cs * 0.072 - sn * 0.283, 0.072 + cs * 0.928 + sn * 0.072
                );
                c = hueMat * c;
                float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
                c = mix(vec3(luma), c, 1.25);
                c *= 0.92;
                c = (c - 0.5) * 1.04 + 0.5;
                return clamp(c, 0.035, 1.0);
            }

            float hash21(vec2 p) {
                p = fract(p * vec2(234.34, 435.345));
                p += dot(p, p + 34.23);
                return fract(p.x * p.y);
            }

            vec3 starfield(vec2 screenPos, vec2 camAngles) {
                vec2 uv = (screenPos - 0.5 * u_res) / max(u_res.y, 1.0);
                // Subtle celestial parallax drift tied to globe rotation
                vec2 skyUv = uv + vec2(camAngles.y * 0.14, -camAngles.x * 0.14);

                vec3 bg = mix(vec3(0.024, 0.047, 0.094), vec3(0.010, 0.020, 0.043), clamp(length(uv) * 1.15, 0.0, 1.0));

                // Two star density octaves
                for (int layer = 0; layer < 2; layer++) {
                    float scale = layer == 0 ? 46.0 : 92.0;
                    vec2 grid = skyUv * scale;
                    vec2 id = floor(grid);
                    vec2 gv = fract(grid) - 0.5;
                    float n = hash21(id + float(layer) * 71.7);
                    float threshold = layer == 0 ? 0.945 : 0.972;
                    if (n > threshold) {
                        vec2 offset = vec2(fract(n * 19.31) - 0.5, fract(n * 83.17) - 0.5) * 0.62;
                        float d = length(gv - offset);
                        float size = layer == 0 ? 0.068 : 0.052;
                        float spark = smoothstep(size, 0.0, d);
                        vec3 tint = mix(vec3(0.72, 0.86, 1.0), vec3(1.0, 0.95, 0.84), fract(n * 53.9));
                        float intensity = layer == 0 ? 0.85 : 0.52;
                        bg += tint * spark * intensity;
                    }
                }
                return bg;
            }

            vec3 atmosphereHalo(float dist, int mode) {
                float h1 = exp(-dist * 12.5) * 0.56;
                float h2 = exp(-dist * 36.0) * 0.48;
                float h3 = exp(-dist * 90.0) * 0.35;
                if (mode == 1) {
                    return vec3(0.18, 0.56, 0.96) * h1 + vec3(0.42, 0.78, 1.0) * h2 + vec3(0.74, 0.92, 1.0) * h3;
                }
                if (mode == 2) {
                    return vec3(0.14, 0.50, 0.96) * h1 + vec3(0.36, 0.74, 1.0) * h2 + vec3(0.68, 0.90, 1.0) * h3;
                }
                return vec3(0.08, 0.48, 0.88) * h1 + vec3(0.20, 0.76, 0.98) * h2 + vec3(0.48, 0.90, 1.0) * h3;
            }

            vec3 shadeSphere(vec2 dxy, float r2) {
                float zc = sqrt(max(0.0, 1.0 - r2));
                vec3 Nc = vec3(dxy.x, dxy.y, zc);

                float cPhi = cos(u_camAngles.x);
                float sPhi = sin(u_camAngles.x);
                float cLam = cos(u_camAngles.y);
                float sLam = sin(u_camAngles.y);

                float x1 = Nc.x;
                float y1 = Nc.y * cPhi + Nc.z * sPhi;
                float z1 = -Nc.y * sPhi + Nc.z * cPhi;

                float ex = x1 * cLam + z1 * sLam;
                float ey = y1;
                float ez = -x1 * sLam + z1 * cLam;

                float lat = asin(clamp(ey, -1.0, 1.0));
                float lon = atan(ex, ez);
                vec2 uv = vec2(lon / 6.28318530718 + 0.5, 0.5 - lat / 3.14159265359);

                float land = u_landReady > 0.5 ? texture2D(u_landMask, uv).r : 0.0;

                vec3 L = normalize(vec3(-0.36, 0.42, 0.83));
                float diff = max(0.0, dot(Nc, L));
                vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
                float spec = pow(max(0.0, dot(Nc, H)), 26.0) * (1.0 - land);
                float fresnel = pow(1.0 - zc, 3.1);

                // Compute polar / offline fallback shading first
                vec3 fallbackCol;
                if (u_mode == 1) {
                    vec3 ocean = mix(vec3(0.60, 0.81, 0.96), vec3(0.78, 0.90, 0.99), 0.35 + 0.65 * diff);
                    vec3 cont = mix(vec3(0.925, 0.945, 0.968), vec3(0.985, 0.990, 0.996), 0.38 + 0.62 * diff);
                    fallbackCol = mix(ocean, cont, land);
                    fallbackCol += vec3(1.0) * spec * 0.14;
                    fallbackCol = mix(fallbackCol, vec3(0.38, 0.72, 0.96), fresnel * 0.34);
                } else if (u_mode == 2) {
                    vec3 sat = u_satReady > 0.5
                        ? texture2D(u_satTex, uv).rgb
                        : mix(vec3(0.04, 0.14, 0.30), vec3(0.14, 0.28, 0.16), land);
                    sat = pow(sat, vec3(0.95)) * (0.56 + 0.54 * diff);
                    sat += vec3(0.84, 0.92, 1.0) * spec * 0.24;
                    sat += vec3(0.18, 0.58, 1.0) * fresnel * 0.58;
                    fallbackCol = sat;
                } else {
                    vec3 oceanDark = mix(vec3(0.022, 0.056, 0.118), vec3(0.042, 0.106, 0.204), 0.30 + 0.70 * diff);
                    vec3 landDark = mix(vec3(0.054, 0.084, 0.142), vec3(0.084, 0.132, 0.214), 0.28 + 0.72 * diff);
                    fallbackCol = mix(oceanDark, landDark, land);
                    fallbackCol += vec3(0.14, 0.52, 0.82) * spec * 0.12;
                    fallbackCol += vec3(0.14, 0.68, 0.98) * fresnel * 0.58;
                }

                // Sample Gaode Web Mercator tiles (base z=3 global atlas + viewport LOD detail patch)
                float absLat = abs(lat);
                if (u_baseReady > 0.5) {
                    float mercLat = clamp(lat, -1.4844222, 1.4844222);
                    float mercY = 0.5 - log(tan(0.78539816 + mercLat * 0.5)) / 6.28318530718;
                    vec2 mercUv = vec2(fract(lon / 6.28318530718 + 0.5), clamp(mercY, 0.002, 0.998));

                    vec4 tileCol = vec4(0.0);
                    vec4 b = texture2D(u_baseTex, mercUv);
                    if (b.a > 0.05) {
                        tileCol = vec4(b.rgb / b.a, smoothstep(0.55, 0.98, b.a));
                    }

                    if (u_detailRect.z > 0.5 && absLat < 1.482) {
                        float fx = mercUv.x * u_detailRect.z;
                        float fy = mercUv.y * u_detailRect.z;
                        float dx = mod(fx - u_detailRect.x + u_detailRect.z, u_detailRect.z);
                        float dy = fy - u_detailRect.y;
                        if (dx > 0.015 && dx < u_detailSpan.x - 0.015 && dy > 0.015 && dy < u_detailSpan.y - 0.015) {
                            vec4 d = texture2D(u_detailTex, vec2(dx / u_detailSpan.x, dy / u_detailSpan.y));
                            if (d.a > 0.05) {
                                vec3 dRgb = d.rgb / d.a;
                                float dAlpha = smoothstep(0.65, 0.98, d.a);
                                tileCol = vec4(mix(tileCol.rgb, dRgb, dAlpha), max(tileCol.a, dAlpha));
                            }
                        }
                    }

                    // For satellite mode, smoothly blend poles (>84.5 deg) into equirectangular Blue Marble;
                    // for vector modes, clamp edge color cleanly across the polar cap so there is zero ring seam.
                    float polarFade = u_mode == 2 ? (1.0 - smoothstep(1.468, 1.4844, absLat)) : 1.0;
                    float blendAlpha = tileCol.a * polarFade;
                    if (blendAlpha > 0.01) {
                        vec3 mapCol;
                        if (u_mode == 1) {
                            mapCol = tileCol.rgb * (0.88 + 0.14 * diff);
                            mapCol = mix(mapCol, vec3(0.38, 0.72, 0.96), fresnel * 0.26);
                        } else if (u_mode == 2) {
                            mapCol = tileCol.rgb * (0.76 + 0.30 * diff);
                            mapCol += vec3(0.84, 0.92, 1.0) * spec * 0.20;
                            mapCol += vec3(0.18, 0.58, 1.0) * fresnel * 0.54;
                        } else {
                            mapCol = applyDarkVectorFilter(tileCol.rgb);
                            mapCol = mapCol * (0.88 + 0.16 * diff) + vec3(0.14, 0.68, 0.98) * fresnel * 0.48;
                        }
                        return mix(fallbackCol, clamp(mapCol, 0.0, 1.0), blendAlpha);
                    }
                }

                return fallbackCol;
            }

            void main() {
                vec2 screenPos = vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y);
                vec2 dxy = vec2((screenPos.x - u_centerPx.x) / u_radius, (u_centerPx.y - screenPos.y) / u_radius);
                float r2 = dot(dxy, dxy);
                float r = sqrt(r2);

                vec3 spaceBg = starfield(screenPos, u_camAngles);

                float haloDist = max(0.0, r - 1.0);
                vec3 outerCol = min(spaceBg + atmosphereHalo(haloDist, u_mode), vec3(1.0));

                if (r >= 1.004) {
                    gl_FragColor = vec4(outerCol, 1.0);
                    return;
                }

                vec3 surfCol = shadeSphere(dxy / max(1.0, r), min(1.0, r2));
                float aa = smoothstep(1.003, 0.9965, r);
                gl_FragColor = vec4(mix(outerCol, surfCol, aa), 1.0);
            }
        `;

        function compile(type, src) {
            const sh = gl.createShader(type);
            gl.shaderSource(sh, src);
            gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
                console.warn('[GlobeView] Shader compile warning:', gl.getShaderInfoLog(sh));
                gl.deleteShader(sh);
                return null;
            }
            return sh;
        }

        const vs = compile(gl.VERTEX_SHADER, vsSource);
        const fs = compile(gl.FRAGMENT_SHADER, fsSource);
        if (!vs || !fs) {
            gl = null;
            return false;
        }

        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            console.warn('[GlobeView] Program link warning:', gl.getProgramInfoLog(prog));
            gl = null;
            return false;
        }

        glProgram = prog;
        gl.useProgram(glProgram);

        glQuadBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, glQuadBuf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

        const posLoc = gl.getAttribLocation(glProgram, 'a_pos');
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

        glUniforms = {
            res: gl.getUniformLocation(glProgram, 'u_res'),
            centerPx: gl.getUniformLocation(glProgram, 'u_centerPx'),
            radius: gl.getUniformLocation(glProgram, 'u_radius'),
            camAngles: gl.getUniformLocation(glProgram, 'u_camAngles'),
            mode: gl.getUniformLocation(glProgram, 'u_mode'),
            landReady: gl.getUniformLocation(glProgram, 'u_landReady'),
            satReady: gl.getUniformLocation(glProgram, 'u_satReady'),
            baseReady: gl.getUniformLocation(glProgram, 'u_baseReady'),
            detailRect: gl.getUniformLocation(glProgram, 'u_detailRect'),
            detailSpan: gl.getUniformLocation(glProgram, 'u_detailSpan'),
            landMask: gl.getUniformLocation(glProgram, 'u_landMask'),
            satTex: gl.getUniformLocation(glProgram, 'u_satTex'),
            baseTex: gl.getUniformLocation(glProgram, 'u_baseTex'),
            detailTex: gl.getUniformLocation(glProgram, 'u_detailTex'),
        };

        const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
        glMaxPatchTiles = clamp(Math.floor(Math.min(maxTex, 4096) / 256), 8, 16);

        // Initialize 1x1 placeholder textures so texture units 0..3 are always complete
        glLandTex = createPlaceholderTex(0, [0, 0, 0, 255]);
        glSatTex = createPlaceholderTex(1, [12, 34, 68, 255]);
        glBaseTex = createPlaceholderTex(2, [0, 0, 0, 0]);
        glDetailTex = createPlaceholderTex(3, [0, 0, 0, 0]);
        gl.uniform1i(glUniforms.landMask, 0);
        gl.uniform1i(glUniforms.satTex, 1);
        gl.uniform1i(glUniforms.baseTex, 2);
        gl.uniform1i(glUniforms.detailTex, 3);
        gl.uniform1f(glUniforms.landReady, 0.0);
        gl.uniform1f(glUniforms.satReady, 0.0);
        gl.uniform1f(glUniforms.baseReady, 0.0);
        gl.uniform4f(glUniforms.detailRect, 0.0, 0.0, 0.0, 0.0);
        gl.uniform2f(glUniforms.detailSpan, 8.0, 8.0);

        return true;
    }

    function createPlaceholderTex(unit, rgba) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
        return tex;
    }

    function uploadLandMaskToWebGL() {
        if (!gl || !glProgram || !landMaskCanvas) return;
        gl.useProgram(glProgram);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glLandTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, landMaskCanvas);
        gl.uniform1f(glUniforms.landReady, 1.0);
    }

    function uploadSatTextureToWebGL() {
        if (!gl || !glProgram || !satImage || !satImageReady) return;
        gl.useProgram(glProgram);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, glSatTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, satImage);
        gl.uniform1f(glUniforms.satReady, 1.0);
    }

    // =========================================================================
    // Gaode Web Mercator Tile Streaming & WebGL Atlas Manager (Compliant Map)
    // =========================================================================

    function latLngToMercatorTile(latDeg, lngDeg, z) {
        const n = 1 << z;
        const x = (((lngDeg + 180) / 360) * n % n + n) % n;
        const latRad = clamp(latDeg, -85.0511, 85.0511) * DEG2RAD;
        const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
        return { x, y: clamp(y, 0, n - 1e-6), n };
    }

    function buildGaodeTileUrl(sourceKey, z, x, y) {
        const src = typeof TILE_SOURCES !== 'undefined' ? TILE_SOURCES[sourceKey] : null;
        if (!src || !src.url) return '';
        const subs = (src.options && src.options.subdomains) || ['1', '2', '3', '4'];
        const s = subs[((x + y) % subs.length + subs.length) % subs.length];
        return src.url
            .replace('{s}', s)
            .replace('{x}', String(x))
            .replace('{y}', String(y))
            .replace('{z}', String(z));
    }

    function drawTileEntryToCtx(ctx, entry, px, py) {
        if (!ctx || !entry || !entry.img) return false;
        ctx.clearRect(px, py, 256, 256);
        ctx.drawImage(entry.img, px, py, 256, 256);
        if (entry.annoImg) {
            ctx.drawImage(entry.annoImg, px, py, 256, 256);
        }
        return true;
    }

    function pruneTileCache() {
        if (tileCache.size <= MAX_TILE_CACHE_ENTRIES) return;
        for (const [key, entry] of tileCache) {
            if (tileCache.size <= MAX_TILE_CACHE_ENTRIES - 40) break;
            if (entry.z === BASE_TILE_ZOOM || entry.status === 'loading') continue;
            tileCache.delete(key);
        }
    }

    function onTileEntryUpdated(entry) {
        const { kind, z, x, y } = entry;
        if (z === BASE_TILE_ZOOM) {
            const atlas = baseAtlases[kind];
            if (atlas && drawTileEntryToCtx(atlas.ctx, entry, x * 256, y * 256)) {
                if (!entry.countedInBase) {
                    entry.countedInBase = true;
                    atlas.loadedCount++;
                }
                atlas.dirty = true;
                requestRender();
            }
        }
        if (detailAtlas.canvas && detailAtlas.kind === kind && detailAtlas.z === z) {
            const n = 1 << z;
            const dx = ((x - detailAtlas.x0) % n + n) % n;
            const dy = y - detailAtlas.y0;
            if (dx >= 0 && dx < detailAtlas.cols && dy >= 0 && dy < detailAtlas.rows) {
                if (drawTileEntryToCtx(detailAtlas.ctx, entry, dx * 256, dy * 256)) {
                    detailAtlas.loadedCount = Math.max(detailAtlas.loadedCount, 1);
                    detailAtlas.dirty = true;
                    requestRender();
                }
            }
        }
    }

    function loadSingleImage(url, onLoad, onError) {
        if (!url) {
            if (onError) onError();
            return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.decoding = 'async';
        img.onload = () => onLoad(img);
        img.onerror = () => {
            if (onError) onError();
        };
        img.src = url;
    }

    function pumpTileQueue() {
        while (activeTileFetches < MAX_TILE_CONCURRENCY && tileQueue.length > 0) {
            const task = tileQueue.shift();
            tileQueueSet.delete(task.key);
            const existing = tileCache.get(task.key);
            if (existing && (existing.status === 'loaded' || existing.status === 'loading')) continue;

            const entry = {
                key: task.key,
                kind: task.kind,
                z: task.z,
                x: task.x,
                y: task.y,
                status: 'loading',
                img: null,
                annoImg: null,
                countedInBase: false,
            };
            tileCache.set(task.key, entry);
            pruneTileCache();
            activeTileFetches++;

            const primarySource = task.kind === 'sat' ? 'gaode_img' : 'gaode_vec';
            const primaryUrl = buildGaodeTileUrl(primarySource, task.z, task.x, task.y);

            let pending = task.kind === 'sat' ? 2 : 1;
            const finishOne = () => {
                pending--;
                if (pending <= 0) {
                    activeTileFetches = Math.max(0, activeTileFetches - 1);
                    if (!entry.img) {
                        entry.status = 'error';
                    }
                    pumpTileQueue();
                }
            };

            loadSingleImage(
                primaryUrl,
                img => {
                    entry.img = img;
                    entry.status = 'loaded';
                    onTileEntryUpdated(entry);
                    finishOne();
                },
                () => {
                    finishOne();
                }
            );

            if (task.kind === 'sat') {
                const annoUrl = buildGaodeTileUrl('gaode_img_anno', task.z, task.x, task.y);
                loadSingleImage(
                    annoUrl,
                    annoImg => {
                        entry.annoImg = annoImg;
                        if (entry.img) {
                            onTileEntryUpdated(entry);
                        }
                        finishOne();
                    },
                    () => {
                        finishOne();
                    }
                );
            }
        }
    }

    function enqueueTile(kind, z, x, y, priority = 0) {
        const n = 1 << z;
        const wx = ((x % n) + n) % n;
        if (y < 0 || y >= n) return;
        const key = `${kind}/${z}/${wx}/${y}`;
        const cached = tileCache.get(key);
        if (cached && (cached.status === 'loaded' || cached.status === 'loading')) return;
        if (tileQueueSet.has(key)) return;
        tileQueueSet.add(key);
        tileQueue.push({ key, kind, z, x: wx, y, priority });
    }

    function ensureBaseAtlasTiles(kind) {
        let atlas = baseAtlases[kind];
        if (!atlas) {
            atlas = createBaseAtlas();
            baseAtlases[kind] = atlas;
        }
        if (atlas.requested) return atlas;
        atlas.requested = true;

        const n = 1 << BASE_TILE_ZOOM;
        const center = latLngToMercatorTile(camLat, camLng, BASE_TILE_ZOOM);
        const list = [];
        for (let y = 0; y < n; y++) {
            for (let x = 0; x < n; x++) {
                let dx = Math.abs(x + 0.5 - center.x);
                if (dx > n / 2) dx = n - dx;
                const dy = Math.abs(y + 0.5 - center.y);
                list.push({ x, y, dist: Math.hypot(dx, dy) });
            }
        }
        list.sort((a, b) => a.dist - b.dist);
        for (const item of list) {
            enqueueTile(kind, BASE_TILE_ZOOM, item.x, item.y, item.dist);
        }
        tileQueue.sort((a, b) => a.priority - b.priority);
        pumpTileQueue();
        return atlas;
    }

    function drawCachedParentTileFallback(ctx, kind, z, tx, ty, dstPx, dstPy) {
        for (let pz = z - 1; pz >= BASE_TILE_ZOOM; pz--) {
            const shift = z - pz;
            const ptx = tx >> shift;
            const pty = ty >> shift;
            const parent = tileCache.get(`${kind}/${pz}/${ptx}/${pty}`);
            if (parent && parent.status === 'loaded' && parent.img) {
                const factor = 1 << shift;
                const subW = 256 / factor;
                const sx = (tx - (ptx << shift)) * subW;
                const sy = (ty - (pty << shift)) * subW;
                ctx.clearRect(dstPx, dstPy, 256, 256);
                ctx.drawImage(parent.img, sx, sy, subW, subW, dstPx, dstPy, 256, 256);
                if (parent.annoImg) {
                    ctx.drawImage(parent.annoImg, sx, sy, subW, subW, dstPx, dstPy, 256, 256);
                }
                return true;
            }
        }
        return false;
    }

    function computeVisibleTileSpan(cssW, cssH, cxCss, cyCss, radiusCss, z) {
        const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
        const n = 1 << z;
        const center = latLngToMercatorTile(camLat, camLng, z);
        let minDx = 0;
        let maxDx = 0;
        let minY = center.y;
        let maxY = center.y;

        // Sample an 9x9 grid across the actual canvas viewport so corners & edges are always covered
        const steps = 8;
        for (let iy = 0; iy <= steps; iy++) {
            const sy = (cssH * iy) / steps;
            for (let ix = 0; ix <= steps; ix++) {
                const sx = (cssW * ix) / steps;
                const geo = proj.screenToLatLng(sx, sy);
                if (!geo) continue;
                const t = latLngToMercatorTile(geo.lat, geo.lng, z);
                let dx = t.x - center.x;
                if (dx > n / 2) dx -= n;
                if (dx < -n / 2) dx += n;
                if (dx < minDx) minDx = dx;
                if (dx > maxDx) maxDx = dx;
                if (t.y < minY) minY = t.y;
                if (t.y > maxY) maxY = t.y;
            }
        }

        const xStart = Math.floor(center.x + minDx) - 1;
        const xEnd = Math.floor(center.x + maxDx) + 1;
        const yStart = clamp(Math.floor(minY) - 1, 0, n - 1);
        const yEnd = clamp(Math.floor(maxY) + 1, 0, n - 1);
        return {
            center,
            xStart,
            xEnd,
            yStart,
            yEnd,
            spanX: Math.min(n, xEnd - xStart + 1),
            spanY: Math.min(n, yEnd - yStart + 1),
        };
    }

    function syncDetailPatch(kind, cssW, cssH, cxCss, cyCss, radiusCss, dpr) {
        // Use capped effective DPR so HiDPI screens don't over-zoom into microscopic tiles & overflow the atlas
        const effDpr = Math.min(dpr, 1.25);
        const eqPx = 2 * Math.PI * radiusCss * effDpr;
        let idealZ = clamp(Math.floor(Math.log2(Math.max(1, eqPx / 256)) + 0.35), BASE_TILE_ZOOM, MAX_DETAIL_TILE_ZOOM);

        if (idealZ <= BASE_TILE_ZOOM) {
            detailAtlas.z = 0;
            return;
        }

        // Guarantee 100% of the visible screen viewport fits inside the detail atlas (no low-res seams at screen edges)
        let vis = computeVisibleTileSpan(cssW, cssH, cxCss, cyCss, radiusCss, idealZ);
        while (idealZ > BASE_TILE_ZOOM && (vis.spanX > glMaxPatchTiles || vis.spanY > glMaxPatchTiles)) {
            idealZ--;
            if (idealZ <= BASE_TILE_ZOOM) {
                detailAtlas.z = 0;
                return;
            }
            vis = computeVisibleTileSpan(cssW, cssH, cxCss, cyCss, radiusCss, idealZ);
        }

        const n = 1 << idealZ;
        const desiredCols = clamp(vis.spanX + 2, 8, Math.min(n, glMaxPatchTiles));
        const desiredRows = clamp(vis.spanY + 2, 8, Math.min(n, glMaxPatchTiles));

        let needRebuild =
            detailAtlas.kind !== kind ||
            detailAtlas.z !== idealZ ||
            !detailAtlas.canvas ||
            detailAtlas.cols < vis.spanX ||
            detailAtlas.rows < vis.spanY;

        if (!needRebuild) {
            // Rebuild only when the visible tile box gets close to or exits the current detail patch bounds
            const relXStart = ((vis.xStart - detailAtlas.x0) % n + n) % n;
            const relXEnd = ((vis.xEnd - detailAtlas.x0) % n + n) % n;
            const xInside = relXStart < detailAtlas.cols && relXEnd < detailAtlas.cols && relXStart <= relXEnd;
            const yInside = vis.yStart >= detailAtlas.y0 && vis.yEnd < detailAtlas.y0 + detailAtlas.rows;
            if (!xInside || !yInside) {
                needRebuild = true;
            }
        }

        if (needRebuild) {
            const cols = desiredCols;
            const rows = desiredRows;
            if (!detailAtlas.canvas) {
                detailAtlas.canvas = document.createElement('canvas');
                detailAtlas.ctx = detailAtlas.canvas.getContext('2d');
            }
            if (detailAtlas.canvas.width !== cols * 256 || detailAtlas.canvas.height !== rows * 256) {
                detailAtlas.canvas.width = cols * 256;
                detailAtlas.canvas.height = rows * 256;
            }
            const midX = (vis.xStart + vis.xEnd + 1) * 0.5;
            const midY = (vis.yStart + vis.yEnd + 1) * 0.5;
            const x0 = ((Math.floor(midX - cols * 0.5) % n) + n) % n;
            const y0 = clamp(Math.floor(midY - rows * 0.5), 0, Math.max(0, n - rows));

            detailAtlas.kind = kind;
            detailAtlas.z = idealZ;
            detailAtlas.x0 = x0;
            detailAtlas.y0 = y0;
            detailAtlas.cols = cols;
            detailAtlas.rows = rows;
            detailAtlas.ctx.clearRect(0, 0, detailAtlas.canvas.width, detailAtlas.canvas.height);

            let count = 0;
            const pending = [];
            for (let dy = 0; dy < rows; dy++) {
                const ty = y0 + dy;
                for (let dx = 0; dx < cols; dx++) {
                    const tx = (x0 + dx) % n;
                    const key = `${kind}/${idealZ}/${tx}/${ty}`;
                    const cached = tileCache.get(key);
                    if (cached && cached.status === 'loaded' && cached.img) {
                        drawTileEntryToCtx(detailAtlas.ctx, cached, dx * 256, dy * 256);
                        count++;
                    } else {
                        // Pre-fill unloaded slot with upscaled parent tile (z-1..z=3) so zooming has zero abrupt drop
                        if (drawCachedParentTileFallback(detailAtlas.ctx, kind, idealZ, tx, ty, dx * 256, dy * 256)) {
                            count++;
                        }
                        let ddx = Math.abs(tx + 0.5 - vis.center.x);
                        if (ddx > n / 2) ddx = n - ddx;
                        const ddy = Math.abs(ty + 0.5 - vis.center.y);
                        const dist = Math.hypot(ddx, ddy);
                        // Fetch every tile covering the visible viewport (no artificial radius cutoff)
                        pending.push({ tx, ty, dist });
                    }
                }
            }
            detailAtlas.loadedCount = count;
            detailAtlas.dirty = true;

            pending.sort((a, b) => a.dist - b.dist);
            for (const item of pending) {
                enqueueTile(kind, idealZ, item.tx, item.ty, item.dist * 0.5);
            }
            tileQueue.sort((a, b) => a.priority - b.priority);
            pumpTileQueue();
        }
    }

    function uploadGaodeAtlasesToWebGL(kind) {
        if (!gl || !glProgram) return false;
        const baseAtlas = baseAtlases[kind];
        let baseReady = false;
        if (baseAtlas && baseAtlas.loadedCount > 0) {
            baseReady = true;
            if (uploadedBaseKind !== kind || baseAtlas.dirty) {
                gl.activeTexture(gl.TEXTURE2);
                gl.bindTexture(gl.TEXTURE_2D, glBaseTex);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, baseAtlas.canvas);
                if (baseAtlas.loadedCount >= (1 << (BASE_TILE_ZOOM * 2))) {
                    gl.generateMipmap(gl.TEXTURE_2D);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
                } else {
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                }
                uploadedBaseKind = kind;
                baseAtlas.dirty = false;
            }
        }
        gl.uniform1f(glUniforms.baseReady, baseReady ? 1.0 : 0.0);

        if (detailAtlas.canvas && detailAtlas.kind === kind && detailAtlas.z > BASE_TILE_ZOOM && detailAtlas.loadedCount > 0) {
            if (detailAtlas.dirty) {
                gl.activeTexture(gl.TEXTURE3);
                gl.bindTexture(gl.TEXTURE_2D, glDetailTex);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, detailAtlas.canvas);
                detailAtlas.dirty = false;
            }
            gl.uniform4f(glUniforms.detailRect, detailAtlas.x0, detailAtlas.y0, 1 << detailAtlas.z, detailAtlas.cols);
            gl.uniform2f(glUniforms.detailSpan, detailAtlas.cols, detailAtlas.rows);
        } else {
            gl.uniform4f(glUniforms.detailRect, 0.0, 0.0, 0.0, 0.0);
            gl.uniform2f(glUniforms.detailSpan, 8.0, 8.0);
        }

        return baseReady;
    }

    // =========================================================================
    // Viewport Geometry, Projection & Spherical Horizon Clipping
    // =========================================================================

    function computeTargetOffsetX(cssW) {
        const drawerOpen = document.body.classList.contains('drawer-open');
        if (!drawerOpen || cssW <= 768) return 0;
        const drawerTotal = 394;
        return -Math.round(drawerTotal * 0.46);
    }

    function computeGlobeLayout(cssW, cssH, offsetX) {
        const drawerOpen = document.body.classList.contains('drawer-open');
        const availW = drawerOpen && cssW > 768 ? Math.max(360, cssW - 394) : cssW;
        const availH = drawerOpen && cssW <= 768 ? Math.max(280, cssH * 0.54) : cssH;
        const baseR = Math.min(availW, availH) * 0.415;
        const radiusCss = baseR * Math.pow(2, camZoom - 2.65);
        const cxCss = cssW * 0.5 + offsetX;
        const cyCss = drawerOpen && cssW <= 768 ? availH * 0.52 : cssH * 0.5;
        return { cxCss, cyCss, radiusCss };
    }

    function makeCameraProjector(latDeg, lngDeg, cx, cy, radius) {
        const phi0 = latDeg * DEG2RAD;
        const lam0 = lngDeg * DEG2RAD;
        const cPhi = Math.cos(phi0);
        const sPhi = Math.sin(phi0);
        const cLam = Math.cos(lam0);
        const sLam = Math.sin(lam0);

        return {
            phi0,
            lam0,
            cx,
            cy,
            radius,
            vec3ToCam(ex, ey, ez) {
                const x1 = ex * cLam - ez * sLam;
                const y1 = ey;
                const z1 = ex * sLam + ez * cLam;
                const xc = x1;
                const yc = y1 * cPhi - z1 * sPhi;
                const zc = y1 * sPhi + z1 * cPhi;
                return [xc, yc, zc];
            },
            latLngToScreen(lat, lng) {
                const [ex, ey, ez] = latLngToVec3(lat, lng);
                const x1 = ex * cLam - ez * sLam;
                const z1 = ex * sLam + ez * cLam;
                const xc = x1;
                const yc = ey * cPhi - z1 * sPhi;
                const zc = ey * sPhi + z1 * cPhi;
                return {
                    x: cx + radius * xc,
                    y: cy - radius * yc,
                    zc,
                };
            },
            screenToLatLng(sx, sy) {
                const dx = (sx - cx) / radius;
                const dy = (cy - sy) / radius;
                const r2 = dx * dx + dy * dy;
                if (r2 > 1.0) return null;
                const zc = Math.sqrt(Math.max(0, 1.0 - r2));
                const x1 = dx;
                const y1 = dy * cPhi + zc * sPhi;
                const z1 = -dy * sPhi + zc * cPhi;
                const ex = x1 * cLam + z1 * sLam;
                const ey = y1;
                const ez = -x1 * sLam + z1 * cLam;
                const [lat, lng] = vec3ToLatLng(ex, ey, ez);
                return { lat, lng: normalizeLng(lng) };
            },
        };
    }

    // Clip a compact spherical polygon (< 130 deg span) to front hemisphere zc >= 0
    // following circular horizon limb arcs so polygons never bleed through back of Earth
    function clipSphericalPolygonToHorizon(latlngs, proj) {
        if (!latlngs || latlngs.length < 3) return null;

        // Densify edges along great circles (max ~1.4 deg step)
        const camVerts = [];
        const n = latlngs.length;
        let anyFront = false;
        let allFront = true;

        for (let i = 0; i < n; i++) {
            const p1 = latlngs[i];
            const p2 = latlngs[(i + 1) % n];
            const arc = AeroGeo.greatCircleArc(p1, p2, Math.max(1, Math.min(28, Math.ceil(AeroGeo.haversineKm(p1[0], p1[1], p2[0], p2[1]) / 130))));
            for (let k = 0; k < arc.length - 1; k++) {
                const [ex, ey, ez] = latLngToVec3(arc[k][0], arc[k][1]);
                const c = proj.vec3ToCam(ex, ey, ez);
                if (c[2] >= 0) anyFront = true;
                else allFront = false;
                camVerts.push(c);
            }
        }

        if (!anyFront || camVerts.length < 3) return null;

        if (allFront) {
            return camVerts.map(c => [proj.cx + proj.radius * c[0], proj.cy - proj.radius * c[1]]);
        }

        // Sutherland-Hodgman clip against zc >= 0 with circular limb interpolation
        const clipped = [];
        const m = camVerts.length;

        function intersectHorizon(a, b) {
            const t = a[2] / (a[2] - b[2]);
            let ix = a[0] + t * (b[0] - a[0]);
            let iy = a[1] + t * (b[1] - a[1]);
            const len = Math.hypot(ix, iy) || 1;
            ix /= len;
            iy /= len;
            return [ix, iy, 0];
        }

        for (let i = 0; i < m; i++) {
            const curr = camVerts[i];
            const next = camVerts[(i + 1) % m];
            const currIn = curr[2] >= 0;
            const nextIn = next[2] >= 0;

            if (currIn && nextIn) {
                clipped.push(next);
            } else if (currIn && !nextIn) {
                const exitPt = intersectHorizon(curr, next);
                exitPt.isExit = true;
                clipped.push(exitPt);
            } else if (!currIn && nextIn) {
                const entryPt = intersectHorizon(curr, next);
                entryPt.isEntry = true;
                clipped.push(entryPt);
                clipped.push(next);
            }
        }

        if (clipped.length < 3) return null;

        // Expand any [isExit -> isEntry] pair along the shorter circular limb arc
        const screenPts = [];
        for (let i = 0; i < clipped.length; i++) {
            const pt = clipped[i];
            const nxt = clipped[(i + 1) % clipped.length];
            screenPts.push([proj.cx + proj.radius * pt[0], proj.cy - proj.radius * pt[1]]);

            if (pt.isExit && nxt.isEntry) {
                const a1 = Math.atan2(pt[1], pt[0]);
                const a2 = Math.atan2(nxt[1], nxt[0]);
                let diff = a2 - a1;
                while (diff > Math.PI) diff -= 2 * Math.PI;
                while (diff < -Math.PI) diff += 2 * Math.PI;
                const steps = Math.max(2, Math.ceil(Math.abs(diff) / (4 * DEG2RAD)));
                for (let s = 1; s < steps; s++) {
                    const ang = a1 + (diff * s) / steps;
                    screenPts.push([
                        proj.cx + proj.radius * Math.cos(ang),
                        proj.cy - proj.radius * Math.sin(ang),
                    ]);
                }
            }
        }

        return screenPts.length >= 3 ? screenPts : null;
    }

    // Draw a 3D unit-sphere polyline (Float32Array [ex, ey, ez, ...]) clipped cleanly at zc >= 0
    function stroke3DPolyline(ctx, coords3D, proj) {
        const len = coords3D.length;
        if (len < 6) return;

        let prevX = 0;
        let prevY = 0;
        let prevZ = -1;
        let penDown = false;

        const cPhi = Math.cos(proj.phi0);
        const sPhi = Math.sin(proj.phi0);
        const cLam = Math.cos(proj.lam0);
        const sLam = Math.sin(proj.lam0);
        const cx = proj.cx;
        const cy = proj.cy;
        const R = proj.radius;

        for (let i = 0; i < len; i += 3) {
            const ex = coords3D[i];
            const ey = coords3D[i + 1];
            const ez = coords3D[i + 2];

            const x1 = ex * cLam - ez * sLam;
            const z1 = ex * sLam + ez * cLam;
            const xc = x1;
            const yc = ey * cPhi - z1 * sPhi;
            const zc = ey * sPhi + z1 * cPhi;

            if (zc >= 0) {
                if (!penDown) {
                    if (i > 0 && prevZ < 0) {
                        const t = prevZ / (prevZ - zc);
                        let hx = prevX + t * (xc - prevX);
                        let hy = prevY + t * (yc - prevY);
                        const hLen = Math.hypot(hx, hy) || 1;
                        ctx.moveTo(cx + R * (hx / hLen), cy - R * (hy / hLen));
                        ctx.lineTo(cx + R * xc, cy - R * yc);
                    } else {
                        ctx.moveTo(cx + R * xc, cy - R * yc);
                    }
                    penDown = true;
                } else {
                    ctx.lineTo(cx + R * xc, cy - R * yc);
                }
            } else if (penDown) {
                const t = prevZ / (prevZ - zc);
                let hx = prevX + t * (xc - prevX);
                let hy = prevY + t * (yc - prevY);
                const hLen = Math.hypot(hx, hy) || 1;
                ctx.lineTo(cx + R * (hx / hLen), cy - R * (hy / hLen));
                penDown = false;
            }

            prevX = xc;
            prevY = yc;
            prevZ = zc;
        }
    }

    // =========================================================================
    // Tactical Hatch Pattern Cache & 2D Overlay Rendering
    // =========================================================================

    function getCanvasHatchPattern(ctx, hexColor, kind, basemap, hovered, dpr) {
        const clean = normalizeHex6(hexColor);
        const styleKind = kind === 'archive' ? 'archive' : 'aero';
        const key = `${clean}|${styleKind}|${basemap}|${hovered ? 1 : 0}|${dpr.toFixed(1)}`;
        if (hatchCache.has(key)) return hatchCache.get(key);

        const baseSize = 8;
        const sz = Math.max(6, Math.round(baseSize * dpr));
        const pCanvas = document.createElement('canvas');
        pCanvas.width = sz;
        pCanvas.height = sz;
        const pctx = pCanvas.getContext('2d');

        const fillAlpha = hovered ? 0.36 : basemap === 'light' ? 0.25 : 0.20;
        const r = parseInt(clean.slice(1, 3), 16);
        const g = parseInt(clean.slice(3, 5), 16);
        const b = parseInt(clean.slice(5, 7), 16);

        pctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${fillAlpha})`;
        pctx.fillRect(0, 0, sz, sz);

        pctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${hovered ? 0.82 : basemap === 'light' ? 0.58 : 0.54})`;
        pctx.lineWidth = Math.max(1, 1.25 * dpr);
        pctx.beginPath();
        if (styleKind === 'archive') {
            pctx.moveTo(0, 0);
            pctx.lineTo(sz, sz);
        } else {
            pctx.moveTo(0, sz);
            pctx.lineTo(sz, 0);
        }
        pctx.stroke();

        const pattern = ctx.createPattern(pCanvas, 'repeat');
        hatchCache.set(key, pattern);
        return pattern;
    }

    function collectVisibleGlobeZones() {
        const list = [];

        if (Array.isArray(polygonAuto) && dict && dict.NUM > 0) {
            polygonAuto.forEach((poly, idx) => {
                if (!poly || visibleState[idx] === false || !poly._hudMeta) return;
                const m = poly._hudMeta;
                const srcMeta = getSourceMeta(m.source);
                list.push({
                    type: 'live',
                    idx,
                    id: `live-${idx}`,
                    clusterId: m.clusterId || '',
                    meta: m,
                    color: normalizeHex6(m.color),
                    kind: srcMeta.kind,
                    dash: srcMeta.dashArray ? [6, 5] : null,
                    latlngs: m.latlngs,
                    centroid: m.centroid,
                });
            });
        }

        if (typeof polygonArchive !== 'undefined' && Array.isArray(polygonArchive)) {
            polygonArchive.forEach((poly, idx) => {
                if (!poly || archiveVisibleState[idx] === false || !poly._hudMeta) return;
                const m = poly._hudMeta;
                list.push({
                    type: 'archive',
                    idx,
                    id: `arch-${idx}`,
                    clusterId: m.clusterId || '',
                    meta: m,
                    color: normalizeHex6(m.color),
                    kind: 'archive',
                    dash: [6, 5],
                    latlngs: m.latlngs,
                    centroid: m.centroid,
                });
            });
        }

        if (typeof manualNotams !== 'undefined' && Array.isArray(manualNotams)) {
            manualNotams.forEach(item => {
                if (!item || !item.polygon || manualVisibleState[item.id] === false || !item.polygon._hudMeta) return;
                const m = item.polygon._hudMeta;
                const isMarine = getSourceMeta(item.SOURCE).kind === 'marine';
                list.push({
                    type: 'manual',
                    id: item.id,
                    meta: m,
                    color: normalizeHex6(item.color),
                    kind: isMarine ? 'marine' : 'aero',
                    dash: null,
                    latlngs: m.latlngs,
                    centroid: m.centroid,
                });
            });
        }

        return list;
    }

    function isZoneHovered(z) {
        if (hoveredTarget) {
            if (hoveredTarget.type === z.type && (hoveredTarget.id === z.id || (z.idx !== undefined && hoveredTarget.idx === z.idx))) {
                return 'primary';
            }
            if (hoveredTarget.type === 'live' && z.type === 'live' && hoveredTarget.clusterId && hoveredTarget.clusterId === z.clusterId) {
                return 'sibling';
            }
        }
        if (externalHighlight) {
            if (externalHighlight.kind === 'cluster' && z.type === 'live' && z.clusterId === externalHighlight.clusterId) {
                return 'primary';
            }
            if (externalHighlight.kind === 'live' && z.type === 'live') {
                if (z.idx === externalHighlight.idx) return 'primary';
                if (externalHighlight.clusterId && z.clusterId === externalHighlight.clusterId) return 'sibling';
            }
            if (externalHighlight.kind === 'archive' && z.type === 'archive' && z.idx === externalHighlight.idx) {
                return 'primary';
            }
            if (externalHighlight.kind === 'manual' && z.type === 'manual' && z.id === externalHighlight.id) {
                return 'primary';
            }
        }
        return null;
    }

    function drawFallbackSphere2D(ctx, proj, w, h, dpr, mode) {
        ctx.save();
        ctx.fillStyle = '#040914';
        ctx.fillRect(0, 0, w, h);

        // Atmosphere outer halo
        const halo = ctx.createRadialGradient(proj.cx, proj.cy, proj.radius * 0.96, proj.cx, proj.cy, proj.radius * 1.18);
        halo.addColorStop(0, 'rgba(34, 211, 238, 0.55)');
        halo.addColorStop(0.45, 'rgba(14, 116, 204, 0.22)');
        halo.addColorStop(1, 'rgba(14, 116, 204, 0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(proj.cx, proj.cy, proj.radius * 1.18, 0, Math.PI * 2);
        ctx.fill();

        // Ocean disc
        const oceanGrad = ctx.createRadialGradient(
            proj.cx - proj.radius * 0.28,
            proj.cy - proj.radius * 0.28,
            proj.radius * 0.08,
            proj.cx,
            proj.cy,
            proj.radius
        );
        if (mode === 'light') {
            oceanGrad.addColorStop(0, '#c8e6fc');
            oceanGrad.addColorStop(1, '#8cc5f2');
        } else if (mode === 'satellite') {
            oceanGrad.addColorStop(0, '#0d2b52');
            oceanGrad.addColorStop(1, '#061428');
        } else {
            oceanGrad.addColorStop(0, '#0a203d');
            oceanGrad.addColorStop(1, '#050e1d');
        }
        ctx.fillStyle = oceanGrad;
        ctx.beginPath();
        ctx.arc(proj.cx, proj.cy, proj.radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    function drawRoundedPill(ctx, x, y, w, h, r) {
        const rad = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + rad, y);
        ctx.arcTo(x + w, y, x + w, y + h, rad);
        ctx.arcTo(x + w, y + h, x, y + h, rad);
        ctx.arcTo(x, y + h, x, y, rad);
        ctx.arcTo(x, y, x + w, y, rad);
        ctx.closePath();
    }

    function renderGlobeScene(targetGlCanvas, target2DCanvas, cssW, cssH, dpr, recordHits = true) {
        const pixW = Math.max(1, Math.round(cssW * dpr));
        const pixH = Math.max(1, Math.round(cssH * dpr));
        const { cxCss, cyCss, radiusCss } = computeGlobeLayout(cssW, cssH, currentOffsetX);
        const cx = cxCss * dpr;
        const cy = cyCss * dpr;
        const radius = radiusCss * dpr;
        const modeStr = currentBasemapMode || 'dark';
        const modeInt = modeStr === 'light' ? 1 : modeStr === 'satellite' ? 2 : 0;

        // 1. Render WebGL analytical sphere + stars + atmosphere + Gaode Web Mercator tiles
        const tileKind = modeStr === 'satellite' ? 'sat' : 'vec';
        let webglDrawn = false;
        let gaodeActive = false;
        if (gl && glProgram && targetGlCanvas === glCanvas) {
            ensureBaseAtlasTiles(tileKind);
            syncDetailPatch(tileKind, cssW, cssH, cxCss, cyCss, radiusCss, dpr);
            if (glCanvas.width !== pixW || glCanvas.height !== pixH) {
                glCanvas.width = pixW;
                glCanvas.height = pixH;
            }
            gl.viewport(0, 0, pixW, pixH);
            gl.useProgram(glProgram);
            gaodeActive = uploadGaodeAtlasesToWebGL(tileKind);
            gl.uniform2f(glUniforms.res, pixW, pixH);
            gl.uniform2f(glUniforms.centerPx, cx, cy);
            gl.uniform1f(glUniforms.radius, radius);
            gl.uniform2f(glUniforms.camAngles, camLat * DEG2RAD, camLng * DEG2RAD);
            gl.uniform1i(glUniforms.mode, modeInt);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            webglDrawn = true;
        }

        // 2. Prepare 2D Retina Vector Overlay Canvas
        if (target2DCanvas.width !== pixW || target2DCanvas.height !== pixH) {
            target2DCanvas.width = pixW;
            target2DCanvas.height = pixH;
        }
        const ctx = target2DCanvas.getContext('2d');
        ctx.clearRect(0, 0, pixW, pixH);

        const proj = makeCameraProjector(camLat, camLng, cx, cy, radius);

        if (!webglDrawn) {
            drawFallbackSphere2D(ctx, proj, pixW, pixH, dpr, modeStr);
        }

        // 3. Draw 15-degree Graticule Grid (clipped cleanly to sphere disc)
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius + 0.5 * dpr, 0, Math.PI * 2);
        ctx.clip();

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        ctx.beginPath();
        for (const g of graticuleLines3D) {
            if (!g.major) stroke3DPolyline(ctx, g.coords, proj);
        }
        ctx.strokeStyle =
            modeStr === 'light'
                ? (gaodeActive ? 'rgba(2, 132, 199, 0.09)' : 'rgba(2, 132, 199, 0.13)')
                : modeStr === 'satellite'
                    ? 'rgba(226, 232, 240, 0.08)'
                    : (gaodeActive ? 'rgba(56, 189, 248, 0.08)' : 'rgba(56, 189, 248, 0.11)');
        ctx.lineWidth = 0.85 * dpr;
        ctx.stroke();

        // Equator & Prime/Antimeridian accent
        ctx.beginPath();
        for (const g of graticuleLines3D) {
            if (g.major) stroke3DPolyline(ctx, g.coords, proj);
        }
        ctx.strokeStyle =
            modeStr === 'light'
                ? (gaodeActive ? 'rgba(2, 132, 199, 0.18)' : 'rgba(2, 132, 199, 0.28)')
                : modeStr === 'satellite'
                    ? 'rgba(125, 211, 252, 0.18)'
                    : (gaodeActive ? 'rgba(34, 211, 238, 0.18)' : 'rgba(34, 211, 238, 0.25)');
        ctx.lineWidth = 1.1 * dpr;
        ctx.stroke();

        // 4. Offline-only physical coastlines fallback (NEVER draw Natural Earth political borders)
        if (!gaodeActive && coastlineArcs3D.length > 0) {
            ctx.beginPath();
            for (let i = 0; i < coastlineArcs3D.length; i++) {
                stroke3DPolyline(ctx, coastlineArcs3D[i], proj);
            }
            ctx.strokeStyle =
                modeStr === 'light'
                    ? 'rgba(51, 65, 85, 0.68)'
                    : modeStr === 'satellite'
                        ? 'rgba(241, 245, 249, 0.32)'
                        : 'rgba(56, 189, 248, 0.56)';
            ctx.lineWidth = 1.08 * dpr;
            ctx.stroke();
        }

        ctx.restore();

        // Crisp subtle rim ring around Earth horizon
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.strokeStyle =
            modeStr === 'light'
                ? 'rgba(14, 165, 233, 0.42)'
                : 'rgba(103, 232, 249, 0.48)';
        ctx.lineWidth = 1.2 * dpr;
        ctx.stroke();
        ctx.restore();

        // 5. Fallback reference labels (only when Gaode tiles are unavailable / offline)
        if (!gaodeActive) {
            ctx.save();
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            for (const lbl of GEO_LABELS) {
                if (camZoom < lbl.minZoom) continue;
                const p = proj.latLngToScreen(lbl.lat, lbl.lng);
                if (p.zc <= 0.24) continue;
                const fade = clamp((p.zc - 0.24) / 0.32, 0, 1);

                if (lbl.kind === 'ocean' || lbl.kind === 'sea') {
                    const fSize = (lbl.kind === 'ocean' ? 11.5 : 10.2) * dpr;
                    ctx.font = `500 ${fSize}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
                    ctx.fillStyle =
                        modeStr === 'light'
                            ? `rgba(3, 105, 161, ${(0.45 * fade).toFixed(2)})`
                            : `rgba(125, 211, 252, ${(0.34 * fade).toFixed(2)})`;
                    ctx.fillText(lbl.name, p.x, p.y);
                } else if (lbl.kind === 'fir') {
                    const fSize = 10 * dpr;
                    ctx.font = `600 ${fSize}px ui-monospace, "SF Mono", "PingFang SC", sans-serif`;
                    ctx.fillStyle =
                        modeStr === 'light'
                            ? `rgba(15, 23, 42, ${(0.58 * fade).toFixed(2)})`
                            : `rgba(186, 230, 253, ${(0.58 * fade).toFixed(2)})`;
                    if (modeStr !== 'light') {
                        ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
                        ctx.shadowBlur = 4 * dpr;
                    }
                    ctx.fillText(lbl.name, p.x, p.y);
                    ctx.shadowBlur = 0;
                } else {
                    const fSize = 11.5 * dpr;
                    ctx.font = `600 ${fSize}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
                    ctx.fillStyle =
                        modeStr === 'light'
                            ? `rgba(30, 41, 59, ${(0.66 * fade).toFixed(2)})`
                            : `rgba(226, 232, 240, ${(0.58 * fade).toFixed(2)})`;
                    if (modeStr !== 'light') {
                        ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
                        ctx.shadowBlur = 4 * dpr;
                    }
                    ctx.fillText(lbl.name, p.x, p.y);
                    ctx.shadowBlur = 0;
                }
            }
            ctx.restore();
        }

        // 6. Tactical Drop Zones (Spherical Back-Face Culled + Hatch + Compact Beacons)
        const visibleZones = collectVisibleGlobeZones();
        const hitZones = [];

        for (const z of visibleZones) {
            const hoverMode = isZoneHovered(z);
            const screenPoly = clipSphericalPolygonToHorizon(z.latlngs, proj);
            if (!screenPoly) continue;

            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const [sx, sy] of screenPoly) {
                if (sx < minX) minX = sx;
                if (sx > maxX) maxX = sx;
                if (sy < minY) minY = sy;
                if (sy > maxY) maxY = sy;
            }
            const spanPx = Math.max(maxX - minX, maxY - minY);

            ctx.save();
            ctx.beginPath();
            for (let i = 0; i < screenPoly.length; i++) {
                if (i === 0) ctx.moveTo(screenPoly[i][0], screenPoly[i][1]);
                else ctx.lineTo(screenPoly[i][0], screenPoly[i][1]);
            }
            ctx.closePath();

            ctx.fillStyle = getCanvasHatchPattern(ctx, z.color, z.kind, modeStr, Boolean(hoverMode), dpr);
            ctx.fill();

            if (z.dash) {
                ctx.setLineDash(z.dash.map(v => v * dpr));
            }
            ctx.strokeStyle = z.color;
            ctx.lineWidth = (hoverMode === 'primary' ? 3.2 : hoverMode === 'sibling' ? 2.5 : 1.9) * dpr;
            if (modeStr !== 'light' || hoverMode) {
                ctx.shadowColor = z.color;
                ctx.shadowBlur = (hoverMode ? 11 : 4) * dpr;
            }
            ctx.stroke();
            ctx.restore();

            // Orbital Target Reticle Beacon when compact drop zone (< 16 CSS px) at orbital scale
            let centerScr = null;
            if (z.centroid) {
                const cp = proj.latLngToScreen(z.centroid[0], z.centroid[1]);
                if (cp.zc >= 0) centerScr = cp;
            }
            if (centerScr && spanPx < 16 * dpr) {
                ctx.save();
                const ringR = (hoverMode ? 8.5 : 6.0) * dpr;
                ctx.beginPath();
                ctx.arc(centerScr.x, centerScr.y, ringR, 0, Math.PI * 2);
                ctx.strokeStyle = z.color;
                ctx.lineWidth = 1.4 * dpr;
                ctx.globalAlpha = hoverMode ? 0.98 : 0.82;
                if (modeStr !== 'light') {
                    ctx.shadowColor = z.color;
                    ctx.shadowBlur = 7 * dpr;
                }
                ctx.stroke();

                ctx.beginPath();
                ctx.arc(centerScr.x, centerScr.y, 2.3 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#ffffff';
                ctx.fill();
                ctx.restore();
            }

            // Show floating code callout when hovered
            if (hoverMode === 'primary' && centerScr) {
                ctx.save();
                const tagText = `${z.meta.code}${z.meta.fir ? ' · ' + z.meta.fir : ''}`;
                ctx.font = `700 ${10.5 * dpr}px ui-monospace, "SF Mono", Menlo, monospace`;
                const tw = ctx.measureText(tagText).width;
                const pw = tw + 12 * dpr;
                const ph = 18 * dpr;
                const px = centerScr.x - pw / 2;
                const py = Math.min(minY, centerScr.y - 10 * dpr) - ph - 5 * dpr;
                drawRoundedPill(ctx, px, py, pw, ph, 5 * dpr);
                ctx.fillStyle = 'rgba(9, 14, 26, 0.92)';
                ctx.fill();
                ctx.strokeStyle = z.color;
                ctx.lineWidth = 1.2 * dpr;
                ctx.stroke();
                ctx.fillStyle = '#f8fafc';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(tagText, centerScr.x, py + ph / 2 + 0.5 * dpr);
                ctx.restore();
            }

            if (recordHits) {
                hitZones.push({
                    ...z,
                    screenPoly,
                    centerScr,
                    bbox: { minX, maxX, minY, maxY },
                });
            }
        }

        // 7. Launch sites and recovery landing zones (using original icons centered on target)
        const sitesToDraw = [];
        LAUNCH_SITES_DATA.forEach(s => {
            if (s.id === 'wc' || s.id === 'hncs') return;
            sitesToDraw.push({
                id: s.id,
                lat: s.lat,
                lng: s.lng,
                icon: s.icon || '/statics/launch.png',
                size: 22,
                data: s,
                isLanding: false,
            });
        });
        const wc = LAUNCH_SITES_DATA.find(s => s.id === 'wc');
        const hncs = LAUNCH_SITES_DATA.find(s => s.id === 'hncs');
        if (wc && hncs) {
            sitesToDraw.push({
                id: 'hainan_merged',
                lat: (wc.lat + hncs.lat) / 2,
                lng: (wc.lng + hncs.lng) / 2,
                icon: '/statics/launch.png',
                size: 22,
                data: wc,
                mergedHainan: { wc, hncs },
                isLanding: false,
            });
        }
        if (camZoom >= 3.0) {
            LANDING_ZONES_DATA.forEach(lz => {
                sitesToDraw.push({
                    id: lz.id,
                    lat: lz.lat,
                    lng: lz.lng,
                    icon: lz.icon || '/statics/land1.png',
                    size: 20,
                    data: lz,
                    isLanding: true,
                });
            });
        }

        const hitSites = [];
        for (const site of sitesToDraw) {
            const sp = proj.latLngToScreen(site.lat, site.lng);
            if (sp.zc <= 0.06) continue;
            const alpha = clamp((sp.zc - 0.06) / 0.18, 0.25, 1.0);
            const isHov = hoveredTarget?.type === 'site' && hoveredTarget.id === site.id;
            const sz = (site.size * (isHov ? 1.15 : 1.0)) * dpr;
            const iconImg = getSiteIconImage(site.icon);

            ctx.save();
            ctx.globalAlpha = alpha;
            if (iconImg) {
                if (site.isLanding && modeStr === 'dark') {
                    ctx.filter = 'invert(1)';
                }
                ctx.drawImage(iconImg, sp.x - sz / 2, sp.y - sz / 2, sz, sz);
            } else {
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 6 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#22d3ee';
                ctx.fill();
            }
            ctx.restore();

            if (recordHits) {
                hitSites.push({
                    ...site,
                    x: sp.x,
                    y: sp.y,
                    r: (site.size * 0.5 + 4) * dpr,
                });
            }
        }

        // 8. WGS84 Geodesic Measurement Overlay (coexists seamlessly with 3D Globe)
        drawGlobeMeasurementOverlay(ctx, proj, pixW, pixH, dpr, modeStr);

        if (recordHits) {
            frameHitZones = hitZones;
            frameHitSites = hitSites;
        }

        // Update orbital altitude readout & popup anchor position
        if (recordHits) {
            updateAltitudeReadout();
            updatePopupPosition(proj, dpr);
        }
    }

    function drawGlobeMeasurementOverlay(ctx, proj, pixW, pixH, dpr, modeStr) {
        if (!window.HudRuler || typeof window.HudRuler.getRenderData !== 'function') return;
        const data = window.HudRuler.getRenderData();
        if (!data || !data.open) return;

        function ptsToVec3Array(pts) {
            if (!pts || pts.length < 2) return null;
            const out = [];
            for (let i = 0; i < pts.length; i++) {
                const lat = typeof pts[i].lat === 'number' ? pts[i].lat : pts[i][0];
                const lng = typeof pts[i].lng === 'number' ? pts[i].lng : pts[i][1];
                out.push(...latLngToVec3(lat, lng));
            }
            return new Float32Array(out);
        }

        function strokeSegment(seg, isPreview) {
            const coords = ptsToVec3Array(seg.pts);
            if (!coords) return;
            ctx.save();
            ctx.beginPath();
            ctx.arc(proj.cx, proj.cy, proj.radius + 1 * dpr, 0, Math.PI * 2);
            ctx.clip();

            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            if (isPreview) ctx.setLineDash([6 * dpr, 5 * dpr]);

            // Subtle dark casing so bright lines remain readable on both light vector and satellite
            ctx.beginPath();
            stroke3DPolyline(ctx, coords, proj);
            ctx.strokeStyle = modeStr === 'light' ? 'rgba(255, 255, 255, 0.82)' : 'rgba(2, 6, 23, 0.78)';
            ctx.lineWidth = (isPreview ? 4.0 : 4.6) * dpr;
            ctx.stroke();

            ctx.beginPath();
            stroke3DPolyline(ctx, coords, proj);
            ctx.strokeStyle = seg.color || '#22d3ee';
            ctx.lineWidth = (isPreview ? 2.1 : 2.6) * dpr;
            ctx.stroke();
            ctx.restore();
        }

        // Committed & preview geodesic arcs
        for (const seg of data.segments || []) strokeSegment(seg, false);
        for (const seg of data.previewSegments || []) strokeSegment(seg, true);

        // Route vertices (dual-contrast dots matching 2D .measure-point)
        const drawnNodes = new Set();
        for (const route of data.routes || []) {
            for (const node of route) {
                if (drawnNodes.has(node) || node === data.editingNode) continue;
                drawnNodes.add(node);
                const sp = proj.latLngToScreen(node.value.lat, node.value.lng);
                if (sp.zc < 0.01) continue;
                ctx.save();
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 5.2 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#0f172a';
                ctx.fill();
                ctx.lineWidth = 1.6 * dpr;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();

                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 2.8 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#ffffff';
                ctx.fill();
                ctx.restore();
            }
        }

        // Editing node (amber highlight)
        if (data.editingValue) {
            const sp = proj.latLngToScreen(data.editingValue.lat, data.editingValue.lng);
            if (sp.zc >= 0.01) {
                ctx.save();
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 6.2 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#f59e0b';
                ctx.fill();
                ctx.lineWidth = 2 * dpr;
                ctx.strokeStyle = '#0f172a';
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 8 * dpr, 0, Math.PI * 2);
                ctx.lineWidth = 1.4 * dpr;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();
                ctx.restore();
            }
        }

        // High-contrast dual-ring + crosshair snap target reticle (matching 2D .measure-target)
        if (data.snapTarget) {
            const sp = proj.latLngToScreen(data.snapTarget.lat, data.snapTarget.lng);
            if (sp.zc >= 0.01) {
                ctx.save();
                // Outer dark halo
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 11 * dpr, 0, Math.PI * 2);
                ctx.strokeStyle = 'rgba(2, 6, 23, 0.92)';
                ctx.lineWidth = 3.2 * dpr;
                ctx.stroke();
                // Inner bright white ring
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, 9.2 * dpr, 0, Math.PI * 2);
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 2.0 * dpr;
                ctx.stroke();
                // Crosshair ticks (dark outline + white core)
                const arm = 6 * dpr;
                ctx.beginPath();
                ctx.moveTo(sp.x - arm, sp.y);
                ctx.lineTo(sp.x + arm, sp.y);
                ctx.moveTo(sp.x, sp.y - arm);
                ctx.lineTo(sp.x, sp.y + arm);
                ctx.strokeStyle = 'rgba(2, 6, 23, 0.95)';
                ctx.lineWidth = 3.2 * dpr;
                ctx.stroke();
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 1.4 * dpr;
                ctx.stroke();
                ctx.restore();
            }
        }

        // Segment distance/azimuth pill labels with simple collision avoidance
        const allLabelSegs = [...(data.segments || []), ...(data.previewSegments || [])];
        if (allLabelSegs.length > 0) {
            const placed = [];
            ctx.save();
            ctx.font = `600 ${11 * dpr}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const padX = 8 * dpr;
            const pillH = 21 * dpr;
            const isLight = modeStr === 'light';

            for (const seg of allLabelSegs) {
                if (!seg.anchor || !seg.label) continue;
                const sp = proj.latLngToScreen(seg.anchor.lat, seg.anchor.lng);
                if (sp.zc < 0.04) continue;
                if (sp.x < -60 * dpr || sp.x > pixW + 60 * dpr || sp.y < -30 * dpr || sp.y > pixH + 30 * dpr) continue;

                const tw = ctx.measureText(seg.label).width;
                const pillW = tw + padX * 2;
                const left = clamp(sp.x - pillW / 2, 6 * dpr, pixW - pillW - 6 * dpr);
                let top = sp.y - pillH - 6 * dpr;

                for (let slot = 0; slot <= placed.length * 2 + 1; slot++) {
                    const offset = (6 + Math.floor(slot / 2) * (pillH / dpr + 4)) * dpr;
                    const candTop = slot % 2 ? sp.y + offset : sp.y - offset - pillH;
                    if (candTop < 6 * dpr || candTop + pillH > pixH - 6 * dpr) continue;
                    const collides = placed.some(
                        r =>
                            left < r.right + 3 * dpr &&
                            left + pillW > r.left - 3 * dpr &&
                            candTop < r.bottom + 3 * dpr &&
                            candTop + pillH > r.top - 3 * dpr
                    );
                    if (!collides) {
                        top = candTop;
                        break;
                    }
                }
                placed.push({ left, right: left + pillW, top, bottom: top + pillH });

                drawRoundedPill(ctx, left, top, pillW, pillH, 6 * dpr);
                ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.94)' : 'rgba(9, 14, 26, 0.90)';
                ctx.fill();
                ctx.strokeStyle = seg.color || '#22d3ee';
                ctx.lineWidth = 1.3 * dpr;
                ctx.stroke();

                ctx.fillStyle = isLight ? '#0f172a' : '#f8fafc';
                ctx.fillText(seg.label, left + pillW / 2, top + pillH / 2 + 0.5 * dpr);
            }
            ctx.restore();
        }
    }

    function updateAltitudeReadout() {
        if (!altBadgeEl) return;
        // Approximate orbital camera altitude for tactical HUD feel
        const altKm = Math.round(14800 * Math.pow(2, 2.5 - camZoom));
        altBadgeEl.textContent = `3D GLOBE · ALT ${altKm.toLocaleString('en-US')} km`;
    }

    function requestRender() {
        if (!isActive || renderQueued) return;
        renderQueued = true;
        requestAnimationFrame(() => {
            renderQueued = false;
            if (!isActive || !viewportEl || !overlayCanvas) return;
            const cssW = viewportEl.clientWidth || window.innerWidth;
            const cssH = viewportEl.clientHeight || window.innerHeight;
            targetOffsetX = computeTargetOffsetX(cssW);
            if (Math.abs(targetOffsetX - currentOffsetX) > 0.6) {
                currentOffsetX += (targetOffsetX - currentOffsetX) * 0.24;
                requestRender();
            } else {
                currentOffsetX = targetOffsetX;
            }
            const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
            renderGlobeScene(glCanvas, overlayCanvas, cssW, cssH, dpr, true);
        });
    }

    // =========================================================================
    // 3D Floating HUD Detail Popup (Drop Zones & Launch Sites)
    // =========================================================================

    function getGlobeNoticeKey(meta, fallback = '') {
        if (!meta) return fallback;
        if (meta.id) return `notice:${meta.id}`;
        const scope = meta.isArchive ? 'archive' : 'live';
        if (typeof meta.index === 'number') return `notice:${scope}:${meta.index}`;
        return `notice:${scope}:${meta.code || fallback}`;
    }

    function closeSingleGlobePopup(entry) {
        if (!entry) return;
        const idx = openGlobePopups.indexOf(entry);
        if (idx >= 0) openGlobePopups.splice(idx, 1);
        if (entry.anchorEl && entry.anchorEl.parentNode) {
            entry.anchorEl.parentNode.removeChild(entry.anchorEl);
        }
        if (popupHost && openGlobePopups.length === 0) {
            popupHost.style.display = 'none';
        }
    }

    function closeUnpinnedGlobePopups() {
        const remaining = [];
        for (const entry of openGlobePopups) {
            if (entry.pinned) {
                remaining.push(entry);
            } else if (entry.anchorEl && entry.anchorEl.parentNode) {
                entry.anchorEl.parentNode.removeChild(entry.anchorEl);
            }
        }
        openGlobePopups = remaining;
        if (popupHost && openGlobePopups.length === 0) {
            popupHost.style.display = 'none';
        }
    }

    function syncGlobePopupsNow() {
        if (!viewportEl || openGlobePopups.length === 0) return;
        const cssW = viewportEl.clientWidth || window.innerWidth;
        const cssH = viewportEl.clientHeight || window.innerHeight;
        const { cxCss, cyCss, radiusCss } = computeGlobeLayout(cssW, cssH, currentOffsetX);
        const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
        updatePopupPosition(proj, 1);
    }

    function openGlobePopup(lat, lng, html, meta = null, popupKey = null) {
        if (!popupHost) return;
        closeUnpinnedGlobePopups();

        const key = popupKey || (meta ? getGlobeNoticeKey(meta) : `site:${lat.toFixed(4)},${lng.toFixed(4)}`);
        const existing = openGlobePopups.find(p => p.key === key);
        if (existing) {
            existing.lat = lat;
            existing.lng = lng;
            existing.anchorEl.style.zIndex = String(++globePopupZCounter);
            syncGlobePopupsNow();
            requestRender();
            return;
        }

        const anchorEl = document.createElement('div');
        anchorEl.className = 'globe-popup-anchor';
        anchorEl.style.zIndex = String(++globePopupZCounter);

        const hasInlineClose = html.includes('data-close-popup');
        anchorEl.innerHTML = `
            <div class="globe-popup-wrapper hud-map-popup">
                ${hasInlineClose ? '' : '<button type="button" class="globe-popup-close" aria-label="关闭详情">×</button>'}
                <div class="globe-popup-body">${html}</div>
                <div class="globe-popup-tip"></div>
            </div>
        `;
        const wrapperEl = anchorEl.querySelector('.globe-popup-wrapper');

        popupHost.style.display = 'block';
        popupHost.appendChild(anchorEl);

        const entry = { key, lat, lng, meta, pinned: false, anchorEl, wrapperEl };
        openGlobePopups.push(entry);

        wrapperEl?.addEventListener('pointerdown', () => {
            anchorEl.style.zIndex = String(++globePopupZCounter);
        });

        const closeBtn = anchorEl.querySelector('[data-close-popup], .globe-popup-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', ev => {
                ev.stopPropagation();
                closeSingleGlobePopup(entry);
            });
        }

        const pinBtn = anchorEl.querySelector('[data-pin]');
        if (pinBtn) {
            pinBtn.addEventListener('click', ev => {
                ev.stopPropagation();
                entry.pinned = !entry.pinned;
                pinBtn.setAttribute('aria-pressed', String(entry.pinned));
                const label = entry.pinned ? '取消固定' : '固定弹窗';
                pinBtn.title = label;
                pinBtn.setAttribute('aria-label', label);
            });
        }

        if (meta && wrapperEl) {
            wireNoticeActions(wrapperEl, meta, () => {
                syncGlobePopupsNow();
                requestRender();
            });
        }

        syncGlobePopupsNow();
        requestRender();
    }

    function closeGlobePopup() {
        openGlobePopups = [];
        if (popupHost) {
            popupHost.style.display = 'none';
            popupHost.innerHTML = '';
        }
    }

    function updatePopupPosition(proj, dpr) {
        if (!popupHost || openGlobePopups.length === 0) return;
        for (const entry of openGlobePopups) {
            const p = proj.latLngToScreen(entry.lat, entry.lng);
            if (p.zc < 0.02) {
                entry.anchorEl.classList.add('is-hidden-backface');
                continue;
            }
            entry.anchorEl.classList.remove('is-hidden-backface');
            const cssX = p.x / dpr;
            const cssY = p.y / dpr;
            const w = entry.wrapperEl ? entry.wrapperEl.offsetWidth : 0;
            const h = entry.wrapperEl ? entry.wrapperEl.offsetHeight : 0;
            const leftPx = Math.round(cssX - w / 2);
            const topPx = Math.round(cssY - 12 - h);
            entry.anchorEl.style.transform = `translate3d(${leftPx}px, ${topPx}px, 0)`;
        }
    }

    // =========================================================================
    // Hit Testing, Cursor DMS Readout & Inertia Drag Interaction
    // =========================================================================

    function pointInPolygon2D(x, y, poly) {
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i][0], yi = poly[i][1];
            const xj = poly[j][0], yj = poly[j][1];
            const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
            if (intersect) inside = !inside;
        }
        return inside;
    }

    function hitTestAtClientPoint(clientX, clientY) {
        if (!overlayCanvas) return null;
        const rect = overlayCanvas.getBoundingClientRect();
        const dpr = overlayCanvas.width / Math.max(1, rect.width);
        const px = (clientX - rect.left) * dpr;
        const py = (clientY - rect.top) * dpr;

        // 1. Check launch/landing site pins first (topmost)
        for (let i = frameHitSites.length - 1; i >= 0; i--) {
            const s = frameHitSites[i];
            if (Math.hypot(px - s.x, py - s.y) <= s.r) {
                return { type: 'site', id: s.id, site: s };
            }
        }

        // 2. Check drop zone polygons & compact orbital reticles
        for (let i = frameHitZones.length - 1; i >= 0; i--) {
            const z = frameHitZones[i];
            if (z.centerScr && Math.hypot(px - z.centerScr.x, py - z.centerScr.y) <= 10 * dpr) {
                return z;
            }
            if (px >= z.bbox.minX - 4 * dpr && px <= z.bbox.maxX + 4 * dpr && py >= z.bbox.minY - 4 * dpr && py <= z.bbox.maxY + 4 * dpr) {
                if (pointInPolygon2D(px, py, z.screenPoly)) {
                    return z;
                }
            }
        }
        return null;
    }

    function syncCursorReadoutFromGlobe(clientX, clientY) {
        const decEl = document.getElementById('coordDec');
        if (!decEl || !viewportEl) return null;

        const rect = viewportEl.getBoundingClientRect();
        const sx = clientX - rect.left;
        const sy = clientY - rect.top;
        const { cxCss, cyCss, radiusCss } = computeGlobeLayout(rect.width, rect.height, currentOffsetX);
        const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
        const hitGeo = proj.screenToLatLng(sx, sy);

        if (hitGeo) {
            lastCursorLatLng = L.latLng(hitGeo.lat, hitGeo.lng);
            decEl.textContent = AeroGeo.formatDecimal(hitGeo.lat, hitGeo.lng);
            return hitGeo;
        }
        return null;
    }

    function applyHoverLinkage(hit) {
        const prevKey = hoveredTarget ? `${hoveredTarget.type}:${hoveredTarget.id}` : '';
        const nextKey = hit ? `${hit.type}:${hit.id}` : '';
        if (prevKey === nextKey) return;

        // Clear previous sidebar linkage
        if (hoveredTarget) {
            if (hoveredTarget.type === 'live' && typeof hoverUnhighlightNotam === 'function') {
                hoverUnhighlightNotam(hoveredTarget.idx);
            } else if (hoveredTarget.type === 'archive' && typeof hoverUnhighlightArchiveNotam === 'function') {
                hoverUnhighlightArchiveNotam(hoveredTarget.idx);
            } else if (hoveredTarget.type === 'manual' && typeof hoverUnhighlightManual === 'function') {
                hoverUnhighlightManual(hoveredTarget.id);
            }
        }

        hoveredTarget = hit;
        if (overlayCanvas) {
            overlayCanvas.style.cursor = hit ? 'pointer' : pointerDownInfo ? 'grabbing' : 'grab';
        }

        if (hit) {
            if (hit.type === 'live' && typeof hoverHighlightNotam === 'function') {
                hoverHighlightNotam(hit.idx, true);
            } else if (hit.type === 'archive' && typeof hoverHighlightArchiveNotam === 'function') {
                hoverHighlightArchiveNotam(hit.idx);
            } else if (hit.type === 'manual' && typeof hoverHighlightManual === 'function') {
                hoverHighlightManual(hit.id);
            }
        }

        requestRender();
    }

    function cancelCameraAnimations() {
        if (inertiaRaf) {
            cancelAnimationFrame(inertiaRaf);
            inertiaRaf = 0;
        }
        if (flyAnim) {
            cancelAnimationFrame(flyAnim.raf);
            flyAnim = null;
        }
        velLat = 0;
        velLng = 0;
    }

    function startInertiaLoop() {
        if (inertiaRaf) cancelAnimationFrame(inertiaRaf);
        function step() {
            if (!isActive || pointerDownInfo) {
                inertiaRaf = 0;
                return;
            }
            velLat *= 0.91;
            velLng *= 0.91;
            if (Math.abs(velLat) < 0.015 && Math.abs(velLng) < 0.015) {
                inertiaRaf = 0;
                return;
            }
            camLat = clamp(camLat + velLat, -82, 82);
            camLng = normalizeLng(camLng + velLng);
            requestRender();
            inertiaRaf = requestAnimationFrame(step);
        }
        inertiaRaf = requestAnimationFrame(step);
    }

    function flyToGlobe(targetLat, targetLng, targetZoom = null, durationMs = 680, onComplete = null) {
        cancelCameraAnimations();
        const vStart = latLngToVec3(camLat, camLng);
        const vEnd = latLngToVec3(clamp(targetLat, -82, 82), normalizeLng(targetLng));
        const zStart = camZoom;
        const zEnd = targetZoom !== null ? clamp(targetZoom, GLOBE_MIN_ZOOM, GLOBE_MAX_ZOOM) : camZoom;

        const dot = clamp(vStart[0] * vEnd[0] + vStart[1] * vEnd[1] + vStart[2] * vEnd[2], -1, 1);
        const omega = Math.acos(dot);
        const sinOmega = Math.sin(omega);
        const startTs = performance.now();

        function tick(now) {
            const rawT = clamp((now - startTs) / Math.max(1, durationMs), 0, 1);
            // Smooth quintic ease-out
            const ease = 1 - Math.pow(1 - rawT, 3.4);

            if (omega > 1e-4) {
                const a = Math.sin((1 - ease) * omega) / sinOmega;
                const b = Math.sin(ease * omega) / sinOmega;
                const [lat, lng] = vec3ToLatLng(
                    a * vStart[0] + b * vEnd[0],
                    a * vStart[1] + b * vEnd[1],
                    a * vStart[2] + b * vEnd[2]
                );
                camLat = clamp(lat, -82, 82);
                camLng = normalizeLng(lng);
            } else {
                camLat = clamp(targetLat, -82, 82);
                camLng = normalizeLng(targetLng);
            }

            camZoom = zStart + (zEnd - zStart) * ease;
            requestRender();

            if (rawT < 1) {
                flyAnim.raf = requestAnimationFrame(tick);
            } else {
                flyAnim = null;
                if (typeof onComplete === 'function') onComplete();
            }
        }

        flyAnim = { raf: requestAnimationFrame(tick) };
    }

    // =========================================================================
    // Seamless Bidirectional 2D <-> 3D Transitions (Google Earth Experience)
    // =========================================================================

    function syncDockButtonState() {
        const btn = document.getElementById('btnToggleGlobe');
        if (btn) {
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-pressed', String(isActive));
        }
        document.body.setAttribute('data-view-mode', isActive ? 'globe' : '2d');
    }

    function enterGlobe(options = {}) {
        if (!viewportEl) initDOM();
        ensureAssetsLoaded();

        if (map) map.closePopup();

        const center2D = map ? map.getCenter() : { lat: 24.0, lng: 112.0 };
        const startLat = typeof options.lat === 'number' ? options.lat : center2D.lat;
        const startLng = typeof options.lng === 'number' ? options.lng : center2D.lng;

        if (!isActive) {
            isActive = true;
            isTransitioning = true;
            camLat = clamp(center2D.lat, -82, 82);
            camLng = normalizeLng(center2D.lng);
            camZoom = typeof options.initialZoom === 'number' ? options.initialZoom : 3.22;

            const cssW = window.innerWidth;
            currentOffsetX = computeTargetOffsetX(cssW);
            targetOffsetX = currentOffsetX;

            viewportEl.style.display = 'block';
            syncDockButtonState();
            requestRender();

            requestAnimationFrame(() => {
                viewportEl.classList.add('is-visible');
            });
            setTimeout(() => {
                isTransitioning = false;
            }, 340);
        }

        const destZoom = typeof options.zoom === 'number' ? options.zoom : 2.65;
        const dur = typeof options.durationMs === 'number' ? options.durationMs : 560;
        flyToGlobe(startLat, startLng, destZoom, dur);

        if (options.toast) {
            showNotification(options.toast, 'info', 1800);
        }
    }

    function exitGlobe(options = {}) {
        if (!isActive || isTransitioning) return;
        isTransitioning = true;
        cancelCameraAnimations();
        closeGlobePopup();
        applyHoverLinkage(null);

        const targetLat = clamp(typeof options.lat === 'number' ? options.lat : camLat, -82, 82);
        const targetLng = normalizeLng(typeof options.lng === 'number' ? options.lng : camLng);
        const target2DZoom = typeof options.zoom2D === 'number' ? Math.max(4, options.zoom2D) : 4.5;

        // Pre-position 2D Leaflet map underneath so tiles are aligned & ready with zero black flash
        if (map) {
            map.invalidateSize({ animate: false });
            if (options.bounds) {
                map.fitBounds(options.bounds, Object.assign({}, options.fitOptions || {}, { animate: false }));
            } else {
                map.setView([targetLat, targetLng], Math.round(target2DZoom), { animate: false });
            }
        }

        // Brief orbital dive animation into target before crossfade out
        flyToGlobe(targetLat, targetLng, 4.15, options.quick ? 200 : 300, () => {
            viewportEl.classList.remove('is-visible');
            isActive = false;
            syncDockButtonState();

            setTimeout(() => {
                if (!isActive && viewportEl) {
                    viewportEl.style.display = 'none';
                }
                isTransitioning = false;
                if (map) {
                    map.invalidateSize({ animate: false });
                    const c2d = map.getCenter();
                    const decEl = document.getElementById('coordDec');
                    if (decEl) decEl.textContent = AeroGeo.formatDecimal(c2d.lat, c2d.lng);
                    if (typeof options.onEntered2D === 'function') {
                        options.onEntered2D();
                    }
                    if (window.HudRuler && window.HudRuler.isOpen && window.HudRuler.isOpen()) {
                        window.HudRuler.refreshStyle();
                    }
                }
            }, 260);
        });

        if (options.toast) {
            showNotification(options.toast, 'info', 1600);
        }
    }

    function enterFromWheelOut() {
        const now = performance.now();
        if (isActive || isTransitioning || now < wheelCooldownUntil) return;
        wheelCooldownUntil = now + 520;
        const c = map ? map.getCenter() : { lat: 24, lng: 112 };
        enterGlobe({
            lat: c.lat,
            lng: c.lng,
            initialZoom: 3.25,
            zoom: 2.75,
            durationMs: 460,
            toast: '已切入 3D 地球视图（向内滚轮或按 G 切回 2D 地图）',
        });
    }

    function diveTo2DBounds(bounds, fitOptions = {}, onEntered2D = null) {
        if (!bounds || !bounds.isValid || !bounds.isValid()) {
            exitGlobe({ onEntered2D });
            return;
        }
        const center = bounds.getCenter();
        exitGlobe({
            lat: center.lat,
            lng: center.lng,
            bounds,
            fitOptions,
            onEntered2D,
        });
    }

    function flyToZoneExtent(extent) {
        if (!extent || !isActive) return;
        const targetZoom = clamp(extent.idealGlobeZoom || 2.45, 1.85, 3.6);
        flyToGlobe(extent.centerLat, extent.centerLng, targetZoom, 680);
    }

    function focusPolygon(poly, openPopup = false) {
        if (!poly || !isActive) return;
        const meta = poly._hudMeta || null;
        const pts = meta && Array.isArray(meta.latlngs) && meta.latlngs.length > 0 ? meta.latlngs : null;
        let lat = camLat;
        let lng = camLng;
        let targetZoom = Math.max(camZoom, 3.1);
        if (pts) {
            const extent = AeroGeo.computeZoneExtent(pts);
            lat = extent.centerLat;
            lng = extent.centerLng;
            targetZoom = clamp(extent.idealGlobeZoom || 3.1, 2.2, 3.85);
        } else if (poly.getBounds && poly.getBounds().isValid()) {
            const c = poly.getBounds().getCenter();
            lat = c.lat;
            lng = c.lng;
        }
        flyToGlobe(lat, lng, targetZoom, 620, () => {
            if (openPopup && meta && isActive) {
                const anchor = Array.isArray(meta.centroid) ? meta.centroid : [lat, lng];
                openGlobePopup(
                    anchor[0],
                    anchor[1],
                    buildHudPopupHtml(meta, `globe-focus-${meta.code || 'notice'}`, true),
                    meta,
                    getGlobeNoticeKey(meta)
                );
            }
        });
    }

    async function fitAllVisibleZones(opts = {}) {
        const zones = collectVisibleGlobeZones();
        if (zones.length === 0) return;
        const allPts = [];
        zones.forEach(z => {
            if (Array.isArray(z.latlngs)) allPts.push(...z.latlngs);
            else if (z.centroid) allPts.push(z.centroid);
        });
        if (allPts.length === 0) return;
        const info = AeroGeo.computeZoneExtent(allPts);
        if (opts.immediate) {
            cancelCameraAnimations();
            camLat = clamp(info.centerLat, -82, 82);
            camLng = normalizeLng(info.centerLng);
            camZoom = clamp(info.idealGlobeZoom, 1.85, 3.2);
            requestRender();
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        } else {
            flyToGlobe(info.centerLat, info.centerLng, clamp(info.idealGlobeZoom, 1.85, 3.2), 620);
        }
    }

    // =========================================================================
    // Supersampled High-DPI Image Export for 3D Globe Mode
    // =========================================================================

    async function renderExportCanvas(scale = 2, onProgress = null) {
        await ensureAssetsLoaded();
        if (onProgress) onProgress(25);

        const cssW = (viewportEl && viewportEl.clientWidth) || window.innerWidth;
        const cssH = (viewportEl && viewportEl.clientHeight) || window.innerHeight;
        const outW = Math.max(1, Math.round(cssW * scale));
        const outH = Math.max(1, Math.round(cssH * scale));

        const composite = document.createElement('canvas');
        composite.width = outW;
        composite.height = outH;
        const cctx = composite.getContext('2d');

        const temp2D = document.createElement('canvas');
        temp2D.width = outW;
        temp2D.height = outH;

        // Render WebGL sphere at full supersampled resolution & copy onto composite
        if (gl && glProgram && glCanvas) {
            const prevW = glCanvas.width;
            const prevH = glCanvas.height;
            renderGlobeScene(glCanvas, temp2D, cssW, cssH, scale, false);
            if (onProgress) onProgress(70);
            cctx.drawImage(glCanvas, 0, 0, outW, outH);
            cctx.drawImage(temp2D, 0, 0, outW, outH);

            // Restore live display canvas resolution immediately
            glCanvas.width = prevW;
            glCanvas.height = prevH;
            requestRender();
        } else {
            renderGlobeScene(null, temp2D, cssW, cssH, scale, false);
            if (onProgress) onProgress(70);
            cctx.drawImage(temp2D, 0, 0, outW, outH);
        }

        if (onProgress) onProgress(95);
        return composite;
    }

    // =========================================================================
    // DOM Construction & Event Wiring
    // =========================================================================

    function bindGlobeEvents() {
        if (!overlayCanvas || !viewportEl) return;

        overlayCanvas.addEventListener('pointerdown', e => {
            if (!isActive || (window.isCustomSelecting && window.isCustomSelecting())) return;
            if (e.button !== 0 && e.pointerType !== 'touch') return;

            if (e.pointerType === 'touch') {
                activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
                if (activeTouchPointers.size === 2) {
                    const pts = Array.from(activeTouchPointers.values());
                    pinchLastDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                    pointerDownInfo = null;
                    cancelCameraAnimations();
                    return;
                }
            }

            cancelCameraAnimations();
            pointerDownInfo = {
                id: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                lastX: e.clientX,
                lastY: e.clientY,
                moved: false,
            };
            lastMoveTs = performance.now();
            overlayCanvas.style.cursor = 'grabbing';
            if (overlayCanvas.setPointerCapture) {
                try {
                    overlayCanvas.setPointerCapture(e.pointerId);
                } catch (_err) {
                    // ignore
                }
            }
        });

        overlayCanvas.addEventListener('pointermove', e => {
            if (!isActive || (window.isCustomSelecting && window.isCustomSelecting())) return;

            if (e.pointerType === 'touch' && activeTouchPointers.has(e.pointerId)) {
                activeTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
                if (activeTouchPointers.size === 2) {
                    const pts = Array.from(activeTouchPointers.values());
                    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                    if (pinchLastDist > 10 && dist > 10) {
                        const delta = Math.log2(dist / pinchLastDist) * 1.15;
                        camZoom = clamp(camZoom + delta, GLOBE_MIN_ZOOM, GLOBE_MAX_ZOOM);
                        requestRender();
                    }
                    pinchLastDist = dist;
                    return;
                }
            }

            if (pointerDownInfo && e.pointerId === pointerDownInfo.id) {
                const dx = e.clientX - pointerDownInfo.lastX;
                const dy = e.clientY - pointerDownInfo.lastY;
                pointerDownInfo.lastX = e.clientX;
                pointerDownInfo.lastY = e.clientY;

                if (Math.hypot(e.clientX - pointerDownInfo.startX, e.clientY - pointerDownInfo.startY) > 4) {
                    pointerDownInfo.moved = true;
                }

                const rect = viewportEl.getBoundingClientRect();
                const { radiusCss } = computeGlobeLayout(rect.width, rect.height, currentOffsetX);
                const degPerPx = clamp((RAD2DEG / Math.max(80, radiusCss)) * 0.96, 0.04, 0.55);

                const dLng = -dx * degPerPx / Math.max(0.32, Math.cos(camLat * DEG2RAD));
                const dLat = dy * degPerPx;

                camLat = clamp(camLat + dLat, -82, 82);
                camLng = normalizeLng(camLng + dLng);

                const now = performance.now();
                const dt = Math.max(8, now - lastMoveTs);
                lastMoveTs = now;
                const scale16 = 16 / dt;
                velLat = velLat * 0.55 + dLat * scale16 * 0.45;
                velLng = velLng * 0.55 + dLng * scale16 * 0.45;

                syncCursorReadoutFromGlobe(e.clientX, e.clientY);
                requestRender();
                return;
            }

            syncCursorReadoutFromGlobe(e.clientX, e.clientY);
            const rulerBusy = Boolean(window.HudRuler && (window.HudRuler.isPicking?.() || window.HudRuler.isEditing?.()));
            if (!rulerBusy) {
                const hit = hitTestAtClientPoint(e.clientX, e.clientY);
                applyHoverLinkage(hit);
            } else {
                applyHoverLinkage(null);
            }
        });

        function endDrag(e) {
            if (e.pointerType === 'touch') {
                activeTouchPointers.delete(e.pointerId);
                if (activeTouchPointers.size < 2) pinchLastDist = 0;
            }
            if (!pointerDownInfo || e.pointerId !== pointerDownInfo.id) return;
            const wasMoved = pointerDownInfo.moved;
            if (overlayCanvas.hasPointerCapture && overlayCanvas.hasPointerCapture(e.pointerId)) {
                overlayCanvas.releasePointerCapture(e.pointerId);
            }
            pointerDownInfo = null;
            overlayCanvas.style.cursor = hoveredTarget ? 'pointer' : 'grab';

            if (!wasMoved) {
                const rulerBusy = Boolean(window.HudRuler && (window.HudRuler.isPicking?.() || window.HudRuler.isEditing?.()));
                if (rulerBusy) {
                    return;
                }
                const hit = hitTestAtClientPoint(e.clientX, e.clientY);
                if (hit) {
                    if (hit.type === 'site') {
                        const s = hit.site;
                        if (s.mergedHainan) {
                            const { wc, hncs } = s.mergedHainan;
                            openGlobePopup(s.lat, s.lng, buildHainanMergedPopupHtml(wc, hncs), null, 'site:hainan-merged');
                        } else {
                            openGlobePopup(s.lat, s.lng, buildSitePopupHtml(s.data), null, `site:${s.id || s.data?.id || s.lat}`);
                        }
                    } else if (hit.meta) {
                        const anchor = hit.centroid || [camLat, camLng];
                        openGlobePopup(
                            anchor[0],
                            anchor[1],
                            buildHudPopupHtml(hit.meta, `globe-${hit.id}`, true),
                            hit.meta,
                            getGlobeNoticeKey(hit.meta, `globe-${hit.id}`)
                        );
                    }
                } else {
                    closeUnpinnedGlobePopups();
                }
            } else if (performance.now() - lastMoveTs < 90) {
                startInertiaLoop();
            }
        }

        overlayCanvas.addEventListener('pointerup', endDrag);
        overlayCanvas.addEventListener('pointercancel', endDrag);

        overlayCanvas.addEventListener('pointerleave', () => {
            if (!pointerDownInfo) {
                applyHoverLinkage(null);
            }
        });

        // Double-click on 3D sphere -> zoom in toward clicked coordinate (unless picking measurement points)
        overlayCanvas.addEventListener('dblclick', e => {
            if (!isActive || isTransitioning) return;
            if (window.HudRuler && (window.HudRuler.isPicking?.() || window.HudRuler.isEditing?.())) return;
            e.preventDefault();
            const geo = syncCursorReadoutFromGlobe(e.clientX, e.clientY);
            if (geo) {
                flyToGlobe(geo.lat, geo.lng, Math.min(GLOBE_MAX_ZOOM, camZoom + 0.65), 360);
            }
        });

        // Smooth wheel zoom in 3D Globe (stays in 3D Globe; no auto-switch to 2D)
        viewportEl.addEventListener(
            'wheel',
            e => {
                if (!isActive || isTransitioning) return;
                if (e.target && e.target.closest && e.target.closest('.globe-popup-wrapper')) return;
                e.preventDefault();
                e.stopPropagation();

                const now = performance.now();
                if (now < wheelCooldownUntil) return;

                cancelCameraAnimations();
                const delta = clamp(-e.deltaY * 0.0018, -0.34, 0.34);
                if (Math.abs(delta) < 1e-4) return;

                const cursorGeo = syncCursorReadoutFromGlobe(e.clientX, e.clientY);
                const nextZoom = camZoom + delta;

                // Gently steer toward cursor point on sphere when zooming in (only while zoom can increase)
                if (delta > 0 && cursorGeo && camZoom < GLOBE_MAX_ZOOM - 1e-4) {
                    const pull = clamp(delta * 0.28, 0, 0.14);
                    camLat = clamp(camLat + (cursorGeo.lat - camLat) * pull, -82, 82);
                    camLng = normalizeLng(camLng + normalizeLng(cursorGeo.lng - camLng) * pull);
                }

                camZoom = clamp(nextZoom, GLOBE_MIN_ZOOM, GLOBE_MAX_ZOOM);
                requestRender();
            },
            { passive: false }
        );

        window.addEventListener('resize', () => {
            if (isActive) requestRender();
        });
    }

    function initDOM() {
        if (viewportEl) return;
        const root = document.getElementById('appRoot') || document.body;

        viewportEl = document.createElement('div');
        viewportEl.id = 'globeViewport';
        viewportEl.className = 'globe-viewport';
        viewportEl.style.display = 'none';
        viewportEl.setAttribute('aria-label', '3D 地球态势画布');

        glCanvas = document.createElement('canvas');
        glCanvas.id = 'globeGlCanvas';
        glCanvas.className = 'globe-gl-canvas';

        overlayCanvas = document.createElement('canvas');
        overlayCanvas.id = 'globeOverlayCanvas';
        overlayCanvas.className = 'globe-overlay-canvas';
        overlayCtx = overlayCanvas.getContext('2d');

        popupHost = document.createElement('div');
        popupHost.id = 'globePopupHost';
        popupHost.className = 'globe-popup-host';
        popupHost.style.display = 'none';

        const controls = document.createElement('div');
        controls.id = 'globeControls';
        controls.className = 'globe-controls';
        controls.innerHTML = `
            <div class="globe-ctrl-bar hud-glass">
                <button type="button" id="btnGlobeZoomIn" class="globe-ctrl-btn" title="放大" aria-label="放大">+</button>
                <button type="button" id="btnGlobeZoomOut" class="globe-ctrl-btn" title="缩小" aria-label="缩小">−</button>
                <button type="button" id="btnGlobeResetView" class="globe-ctrl-btn globe-ctrl-reset" title="重置视角" aria-label="重置视角">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="12 2 19 21 12 17 5 21 12 2"/>
                    </svg>
                </button>
            </div>
            <div id="globeAltBadge" class="globe-alt-badge mono-num">3D GLOBE · ALT 13,400 km</div>
        `;

        viewportEl.appendChild(glCanvas);
        viewportEl.appendChild(overlayCanvas);
        viewportEl.appendChild(popupHost);
        viewportEl.appendChild(controls);

        const allmap = document.getElementById('allmap');
        if (allmap && allmap.nextSibling) {
            root.insertBefore(viewportEl, allmap.nextSibling);
        } else {
            root.appendChild(viewportEl);
        }

        altBadgeEl = document.getElementById('globeAltBadge');

        initWebGL();
        bindGlobeEvents();
        if (window.HudRuler && typeof window.HudRuler.bindGlobeSurface === 'function') {
            window.HudRuler.bindGlobeSurface(viewportEl);
        }
        map.on('layeradd layerremove', ev => {
            const { layer, type } = ev;
            if (!layer.isNotam) return;
            if (type === 'layerremove' && layer._hudMeta && openGlobePopups.length > 0) {
                openGlobePopups
                    .filter(p => p.meta === layer._hudMeta)
                    .forEach(p => closeSingleGlobePopup(p));
            }
            requestRender();
        });

        document.getElementById('btnGlobeZoomIn')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            flyToGlobe(camLat, camLng, Math.min(GLOBE_MAX_ZOOM, camZoom + 0.45), 260);
        });

        document.getElementById('btnGlobeZoomOut')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            flyToGlobe(camLat, camLng, Math.max(GLOBE_MIN_ZOOM, camZoom - 0.45), 260);
        });

        document.getElementById('btnGlobeResetView')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            flyToGlobe(18.0, 110.0, 2.55, 520);
        });
    }

    function toggleGlobe(forceState) {
        const wantGlobe = typeof forceState === 'boolean' ? forceState : !isActive;
        if (wantGlobe === isActive) return;
        if (wantGlobe) {
            const c = map ? map.getCenter() : { lat: 24.0, lng: 112.0 };
            enterGlobe({
                lat: c.lat,
                lng: c.lng,
                initialZoom: 3.2,
                zoom: 2.58,
                durationMs: 560,
                toast: '已切换至：3D 地球视图 (快捷键 G)',
            });
        } else {
            exitGlobe({
                zoom2D: 4.5,
                toast: '已切换至：2D 地图视图 (快捷键 G)',
            });
        }
    }

    window.GlobeView = {
        init: initDOM,
        isActive: () => isActive,
        toggle: toggleGlobe,
        enter: enterGlobe,
        exit: exitGlobe,
        enterFromWheelOut,
        flyTo: flyToGlobe,
        flyToZoneExtent,
        focusPolygon,
        diveTo2DBounds,
        fitAllVisibleZones,
        requestRender,
        renderExportCanvas,
        closePopup: closeGlobePopup,
        setExternalHighlight(info) {
            externalHighlight = info;
            if (isActive) requestRender();
        },
        getCameraState: () => ({
            active: isActive,
            lat: camLat,
            lng: camLng,
            zoom: camZoom,
        }),
        screenToLatLng(containerX, containerY) {
            if (!viewportEl) return null;
            const w = viewportEl.clientWidth || window.innerWidth;
            const h = viewportEl.clientHeight || window.innerHeight;
            const { cxCss, cyCss, radiusCss } = computeGlobeLayout(w, h, currentOffsetX);
            const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
            return proj.screenToLatLng(containerX, containerY);
        },
        latLngToScreen(lat, lng) {
            if (!viewportEl) return null;
            const w = viewportEl.clientWidth || window.innerWidth;
            const h = viewportEl.clientHeight || window.innerHeight;
            const { cxCss, cyCss, radiusCss } = computeGlobeLayout(w, h, currentOffsetX);
            const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
            return proj.latLngToScreen(lat, lng);
        },
        getViewportEl: () => viewportEl,
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            initDOM();
            // Warm offline vector & satellite assets idle in background so first switch is 0ms instant
            setTimeout(ensureAssetsLoaded, 120);
        });
    } else {
        initDOM();
        setTimeout(ensureAssetsLoaded, 120);
    }
})();
