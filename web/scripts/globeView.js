// ==========================================================================
// NOTAMS · Google Earth-Style Interactive 3D Tactical Globe View (Offline)
// WebGL Analytical Ray-Sphere + Rayleigh Halo + Retina Vector Tactical HUD
// 100% Local Assets (Natural Earth 1:50m TopoJSON + NASA Blue Marble 2K)
// ==========================================================================

(function () {
    const DEG2RAD = Math.PI / 180;
    const RAD2DEG = 180 / Math.PI;

    const GLOBE_MIN_ZOOM = 1.65;
    const GLOBE_MAX_ZOOM = 4.35;
    const HANDOFF_TO_2D_ZOOM = 4.2;
    const ENTER_FROM_2D_ZOOM = 3.2;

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

    // Inertia drag state
    let pointerDownInfo = null;
    let velLat = 0;
    let velLng = 0;
    let lastMoveTs = 0;
    let inertiaRaf = 0;

    // Camera fly animation state
    let flyAnim = null;
    let renderQueued = false;
    let wheelCooldownUntil = 0;

    // Vector & Texture Assets
    let assetsLoaded = false;
    let assetsLoading = false;
    let coastlineArcs3D = []; // Array of Float32Array [ex, ey, ez, ...]
    let borderArcs3D = [];    // Array of Float32Array [ex, ey, ez, ...]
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
    let glQuadBuf = null;

    // Cached hatch patterns & interactive hit targets
    const hatchCache = new Map();
    let frameHitZones = [];
    let frameHitSites = [];
    let hoveredTarget = null; // { type: 'live'|'archive'|'manual'|'site', idx, id, clusterId }
    let externalHighlight = null; // { kind: 'zone'|'cluster'|'archive'|'manual', idx, id, clusterId }
    let activePopupAnchor = null; // { lat, lng, html, meta, uid }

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

        const borderIdxSet = new Set();
        function collectCountryArcs(geom) {
            if (!geom) return;
            if (geom.type === 'GeometryCollection') {
                (geom.geometries || []).forEach(collectCountryArcs);
            } else if (geom.type === 'Polygon') {
                (geom.arcs || []).forEach(ringArcs => {
                    ringArcs.forEach(a => {
                        const absIdx = a >= 0 ? a : ~a;
                        if (!coastlineIdxSet.has(absIdx)) borderIdxSet.add(absIdx);
                    });
                });
            } else if (geom.type === 'MultiPolygon') {
                (geom.arcs || []).forEach(polyArcs => {
                    polyArcs.forEach(ringArcs => {
                        ringArcs.forEach(a => {
                            const absIdx = a >= 0 ? a : ~a;
                            if (!coastlineIdxSet.has(absIdx)) borderIdxSet.add(absIdx);
                        });
                    });
                });
            }
        }

        collectCountryArcs(topo.objects?.countries);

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
        borderArcs3D = Array.from(borderIdxSet).map(idx => arcToFloat32(decodedArcs[idx]));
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
            uniform sampler2D u_landMask;
            uniform sampler2D u_satTex;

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
                if (mode == 1) {
                    float h1 = exp(-dist * 14.0) * 0.30;
                    float h2 = exp(-dist * 38.0) * 0.22;
                    return vec3(0.18, 0.58, 0.92) * h1 + vec3(0.45, 0.76, 0.98) * h2;
                }
                float h1 = exp(-dist * 12.5) * 0.56;
                float h2 = exp(-dist * 36.0) * 0.48;
                float h3 = exp(-dist * 90.0) * 0.35;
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

                if (u_mode == 1) {
                    // Light Vector Basemap Sphere
                    vec3 ocean = mix(vec3(0.60, 0.81, 0.96), vec3(0.78, 0.90, 0.99), 0.35 + 0.65 * diff);
                    vec3 cont = mix(vec3(0.925, 0.945, 0.968), vec3(0.985, 0.990, 0.996), 0.38 + 0.62 * diff);
                    vec3 col = mix(ocean, cont, land);
                    col += vec3(1.0) * spec * 0.14;
                    col = mix(col, vec3(0.38, 0.72, 0.96), fresnel * 0.34);
                    return col;
                }

                if (u_mode == 2) {
                    // Satellite Blue Marble Sphere + Ocean Specular + Rayleigh Rim
                    vec3 sat = u_satReady > 0.5
                        ? texture2D(u_satTex, uv).rgb
                        : mix(vec3(0.04, 0.14, 0.30), vec3(0.14, 0.28, 0.16), land);
                    // Subtle contrast & orbital sunlight balance (keep far side clearly readable)
                    sat = pow(sat, vec3(0.95)) * (0.48 + 0.64 * diff);
                    sat += vec3(0.84, 0.92, 1.0) * spec * 0.28;
                    sat += vec3(0.18, 0.58, 1.0) * fresnel * 0.62;
                    return sat;
                }

                // Dark Deep-Space Tactical Sphere (Default)
                vec3 oceanDark = mix(vec3(0.018, 0.052, 0.114), vec3(0.036, 0.104, 0.208), 0.30 + 0.70 * diff);
                vec3 landDark = mix(vec3(0.046, 0.078, 0.140), vec3(0.076, 0.128, 0.220), 0.28 + 0.72 * diff);
                vec3 base = mix(oceanDark, landDark, land);
                base += vec3(0.14, 0.52, 0.82) * spec * 0.14;
                base += vec3(0.14, 0.68, 0.98) * fresnel * 0.64;
                return base;
            }

            void main() {
                vec2 screenPos = vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y);
                vec2 dxy = vec2((screenPos.x - u_centerPx.x) / u_radius, (u_centerPx.y - screenPos.y) / u_radius);
                float r2 = dot(dxy, dxy);
                float r = sqrt(r2);

                vec3 spaceBg;
                if (u_mode == 1) {
                    vec2 uv = (screenPos - u_centerPx) / max(u_res.y, 1.0);
                    spaceBg = mix(vec3(0.915, 0.945, 0.980), vec3(0.845, 0.898, 0.958), clamp(length(uv) * 0.95, 0.0, 1.0));
                } else {
                    spaceBg = starfield(screenPos, u_camAngles);
                }

                float haloDist = max(0.0, r - 1.0);
                vec3 outerCol = spaceBg + atmosphereHalo(haloDist, u_mode);
                if (u_mode == 1) {
                    outerCol = clamp(outerCol, 0.0, 1.0);
                }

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
            landMask: gl.getUniformLocation(glProgram, 'u_landMask'),
            satTex: gl.getUniformLocation(glProgram, 'u_satTex'),
        };

        // Initialize 1x1 placeholder textures so texture units 0 & 1 are always complete
        glLandTex = createPlaceholderTex(0, [0, 0, 0, 255]);
        glSatTex = createPlaceholderTex(1, [12, 34, 68, 255]);
        gl.uniform1i(glUniforms.landMask, 0);
        gl.uniform1i(glUniforms.satTex, 1);
        gl.uniform1f(glUniforms.landReady, 0.0);
        gl.uniform1f(glUniforms.satReady, 0.0);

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
            latLngToScreen(lat, lng, radialScale = 1.0) {
                const [ex, ey, ez] = latLngToVec3(lat, lng);
                const x1 = ex * cLam - ez * sLam;
                const z1 = ex * sLam + ez * cLam;
                const xc = x1 * radialScale;
                const yc = (ey * cPhi - z1 * sPhi) * radialScale;
                const zc = (ey * sPhi + z1 * cPhi) * radialScale;
                return {
                    x: cx + radius * xc,
                    y: cy - radius * yc,
                    xc,
                    yc,
                    zc,
                    visible: zc >= 0 || xc * xc + yc * yc >= 1.0,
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
        const key = `${clean}|${kind}|${basemap}|${hovered ? 1 : 0}|${dpr.toFixed(1)}`;
        if (hatchCache.has(key)) return hatchCache.get(key);

        const baseSize = kind === 'marine' ? 10 : 8;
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
        pctx.lineWidth = Math.max(1, (kind === 'marine' ? 1.5 : 1.25) * dpr);
        pctx.beginPath();
        if (kind === 'archive') {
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
                    dash: srcMeta.dashArray ? [8, 4, 2, 4] : null,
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
                const isMarine = item.SOURCE === 'MSA_NAV';
                list.push({
                    type: 'manual',
                    id: item.id,
                    clusterId: item.baseCode || '',
                    meta: m,
                    color: normalizeHex6(item.color),
                    kind: isMarine ? 'marine' : 'aero',
                    dash: isMarine ? [8, 4, 2, 4] : null,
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

    function collectTrajectoryCorridors() {
        if (!trajectoryVisible) return [];
        const groups = [];

        if (dict && dict.CLASSIFY && dict.NUM > 0) {
            const codeToIdx = {};
            dict.CODE.forEach((c, idx) => { codeToIdx[c] = idx; });
            for (const [groupKey, codes] of Object.entries(dict.CLASSIFY)) {
                const centroids = [];
                for (const c of codes) {
                    const idx = codeToIdx[c];
                    if (idx === undefined || visibleState[idx] === false) continue;
                    const poly = polygonAuto[idx];
                    if (poly?._hudMeta?.centroid) centroids.push(poly._hudMeta.centroid);
                }
                if (centroids.length >= 2) {
                    groups.push({
                        id: groupKey,
                        centroids,
                        color: normalizeHex6(groupColors[groupKey] || '#22d3ee'),
                    });
                }
            }
        }

        if (typeof archiveDict !== 'undefined' && archiveDict?.CLASSIFY && archiveDict.NUM > 0) {
            const codeToIdx = {};
            archiveDict.CODE.forEach((c, idx) => { codeToIdx[c] = idx; });
            for (const [groupKey, codes] of Object.entries(archiveDict.CLASSIFY)) {
                const centroids = [];
                for (const c of codes) {
                    const idx = codeToIdx[c];
                    if (idx === undefined || archiveVisibleState[idx] === false) continue;
                    const poly = polygonArchive[idx];
                    if (poly?._hudMeta?.centroid) centroids.push(poly._hudMeta.centroid);
                }
                if (centroids.length >= 2) {
                    groups.push({
                        id: `arch-${groupKey}`,
                        centroids,
                        color: normalizeHex6(archiveGroupColors[groupKey] || '#a78bfa'),
                    });
                }
            }
        }

        if (typeof manualNotams !== 'undefined' && Array.isArray(manualNotams) && manualNotams.length >= 2) {
            const byBase = {};
            manualNotams.forEach(item => {
                if (manualVisibleState[item.id] === false || !item.polygon || !item.baseCode) return;
                byBase[item.baseCode] = byBase[item.baseCode] || { color: normalizeHex6(item.color), centroids: [] };
                if (item.metrics?.centroid) byBase[item.baseCode].centroids.push(item.metrics.centroid);
            });
            Object.entries(byBase).forEach(([k, grp]) => {
                if (grp.centroids.length >= 2) {
                    groups.push({ id: k, centroids: grp.centroids, color: grp.color });
                }
            });
        }

        return groups;
    }

    function drawFallbackSphere2D(ctx, proj, w, h, dpr, mode) {
        ctx.save();
        if (mode === 'light') {
            const bgGrad = ctx.createRadialGradient(proj.cx, proj.cy, proj.radius * 0.2, proj.cx, proj.cy, Math.max(w, h) * 0.75);
            bgGrad.addColorStop(0, '#eaf1f9');
            bgGrad.addColorStop(1, '#d5e3f3');
            ctx.fillStyle = bgGrad;
            ctx.fillRect(0, 0, w, h);
        } else {
            ctx.fillStyle = '#040914';
            ctx.fillRect(0, 0, w, h);
        }

        // Atmosphere outer halo
        const halo = ctx.createRadialGradient(proj.cx, proj.cy, proj.radius * 0.96, proj.cx, proj.cy, proj.radius * 1.18);
        if (mode === 'light') {
            halo.addColorStop(0, 'rgba(56, 189, 248, 0.32)');
            halo.addColorStop(1, 'rgba(56, 189, 248, 0)');
        } else {
            halo.addColorStop(0, 'rgba(34, 211, 238, 0.55)');
            halo.addColorStop(0.45, 'rgba(14, 116, 204, 0.22)');
            halo.addColorStop(1, 'rgba(14, 116, 204, 0)');
        }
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

        // 1. Render WebGL analytical sphere + stars + atmosphere
        let webglDrawn = false;
        if (gl && glProgram && targetGlCanvas === glCanvas) {
            if (glCanvas.width !== pixW || glCanvas.height !== pixH) {
                glCanvas.width = pixW;
                glCanvas.height = pixH;
            }
            gl.viewport(0, 0, pixW, pixH);
            gl.useProgram(glProgram);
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
                ? 'rgba(2, 132, 199, 0.13)'
                : modeStr === 'satellite'
                    ? 'rgba(226, 232, 240, 0.09)'
                    : 'rgba(56, 189, 248, 0.11)';
        ctx.lineWidth = 0.85 * dpr;
        ctx.stroke();

        // Equator & Prime/Antimeridian accent
        ctx.beginPath();
        for (const g of graticuleLines3D) {
            if (g.major) stroke3DPolyline(ctx, g.coords, proj);
        }
        ctx.strokeStyle =
            modeStr === 'light'
                ? 'rgba(2, 132, 199, 0.28)'
                : modeStr === 'satellite'
                    ? 'rgba(125, 211, 252, 0.24)'
                    : 'rgba(34, 211, 238, 0.25)';
        ctx.lineWidth = 1.15 * dpr;
        ctx.stroke();

        // 4. Country Borders & Continental Coastlines (1:50m Vector)
        if (borderArcs3D.length > 0) {
            ctx.beginPath();
            for (let i = 0; i < borderArcs3D.length; i++) {
                stroke3DPolyline(ctx, borderArcs3D[i], proj);
            }
            ctx.strokeStyle =
                modeStr === 'light'
                    ? 'rgba(100, 116, 139, 0.42)'
                    : modeStr === 'satellite'
                        ? 'rgba(226, 232, 240, 0.24)'
                        : 'rgba(148, 163, 184, 0.26)';
            ctx.lineWidth = 0.8 * dpr;
            ctx.stroke();
        }

        if (coastlineArcs3D.length > 0) {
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

        // 5. Chinese Geopolitical & Ocean Reference Labels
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

        // Precompute visible launch/landing site screen positions & label boxes so trajectory badges avoid them
        const sitesToDraw = [];
        if (sitesVisible) {
            LAUNCH_SITES_DATA.forEach(s => {
                if (s.id === 'wc' || s.id === 'hncs') return;
                sitesToDraw.push({
                    id: s.id,
                    label: s.shortName,
                    lat: s.lat,
                    lng: s.lng,
                    kind: s.seaPort ? 'seaport' : 'launch',
                    data: s,
                    isLanding: false,
                });
            });
            const wc = LAUNCH_SITES_DATA.find(s => s.id === 'wc');
            const hncs = LAUNCH_SITES_DATA.find(s => s.id === 'hncs');
            if (wc && hncs) {
                sitesToDraw.push({
                    id: 'hainan_merged',
                    label: '文昌发射场群',
                    lat: (wc.lat + hncs.lat) / 2,
                    lng: (wc.lng + hncs.lng) / 2,
                    kind: 'launch',
                    data: wc,
                    mergedHainan: { wc, hncs },
                    isLanding: false,
                });
            }
            if (camZoom >= 3.35) {
                LANDING_ZONES_DATA.forEach(lz => {
                    sitesToDraw.push({
                        id: lz.id,
                        label: lz.shortName,
                        lat: lz.lat,
                        lng: lz.lng,
                        kind: 'landing',
                        data: lz,
                        isLanding: true,
                    });
                });
            }
        }

        const badgeBoxes = [];
        for (const s of sitesToDraw) {
            const sp = proj.latLngToScreen(s.lat, s.lng, 1.0);
            if (sp.zc <= 0.06) continue;
            s._sp = sp;
            const estW = (s.label.length * 11 + 14) * dpr;
            badgeBoxes.push({
                x: sp.x - estW / 2,
                y: sp.y - 12 * dpr,
                w: estW,
                h: 42 * dpr,
            });
        }

        // 7. 3D Stereoscopic Great-Circle Trajectory Arcs + AZ/Distance Capsules
        const corridors = collectTrajectoryCorridors();

        for (const corr of corridors) {
            const nearest = AeroGeo.findNearestLaunchSite(corr.centroids);
            const ordered = corr.centroids.slice();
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
                if (distKm < 15 || distKm > 14000) continue;

                const steps = Math.max(28, Math.min(84, Math.ceil(distKm / 75)));
                const arcPts = AeroGeo.greatCircleArc(p1, p2, steps);

                // 7a. Subtle surface ground-track shadow on r = 1.0
                ctx.save();
                ctx.beginPath();
                let surfPen = false;
                for (let k = 0; k < arcPts.length; k++) {
                    const sp = proj.latLngToScreen(arcPts[k][0], arcPts[k][1], 1.0);
                    if (sp.zc >= 0) {
                        if (!surfPen) {
                            ctx.moveTo(sp.x, sp.y);
                            surfPen = true;
                        } else {
                            ctx.lineTo(sp.x, sp.y);
                        }
                    } else {
                        surfPen = false;
                    }
                }
                ctx.setLineDash([4 * dpr, 6 * dpr]);
                ctx.strokeStyle = corr.color;
                ctx.globalAlpha = modeStr === 'light' ? 0.30 : 0.24;
                ctx.lineWidth = 1.2 * dpr;
                ctx.stroke();
                ctx.restore();

                // 7b. 3D Lofted Ballistic Trajectory Arc above the sphere
                const loftPeak = clamp(distKm / 26000, 0.015, 0.115);
                ctx.save();
                ctx.beginPath();
                let loftPen = false;
                let midScreen = null;
                let midDir = null;
                const midIdx = Math.floor(arcPts.length / 2);

                for (let k = 0; k < arcPts.length; k++) {
                    const t = k / (arcPts.length - 1);
                    const rScale = 1.0 + loftPeak * Math.sin(Math.PI * t);
                    const lp = proj.latLngToScreen(arcPts[k][0], arcPts[k][1], rScale);
                    if (lp.visible) {
                        if (!loftPen) {
                            ctx.moveTo(lp.x, lp.y);
                            loftPen = true;
                        } else {
                            ctx.lineTo(lp.x, lp.y);
                        }
                        if (k === midIdx) {
                            midScreen = lp;
                            const nextLp = proj.latLngToScreen(
                                arcPts[Math.min(arcPts.length - 1, k + 1)][0],
                                arcPts[Math.min(arcPts.length - 1, k + 1)][1],
                                1.0 + loftPeak * Math.sin(Math.PI * ((k + 1) / (arcPts.length - 1)))
                            );
                            midDir = Math.atan2(nextLp.y - lp.y, nextLp.x - lp.x);
                        }
                    } else {
                        loftPen = false;
                    }
                }

                const isBoostLeg = i === 0 && Boolean(originSite);
                ctx.setLineDash([6 * dpr, 5 * dpr]);
                ctx.strokeStyle = corr.color;
                ctx.globalAlpha = isBoostLeg ? 0.72 : 0.94;
                ctx.lineWidth = (isBoostLeg ? 1.8 : 2.3) * dpr;
                if (modeStr !== 'light') {
                    ctx.shadowColor = corr.color;
                    ctx.shadowBlur = 6 * dpr;
                }
                ctx.stroke();
                ctx.restore();

                // Directional chevron arrow at midpoint
                if (midScreen && midDir !== null && distKm >= 220) {
                    ctx.save();
                    ctx.translate(midScreen.x, midScreen.y);
                    ctx.rotate(midDir);
                    ctx.beginPath();
                    ctx.moveTo(5 * dpr, 0);
                    ctx.lineTo(-4 * dpr, -3.5 * dpr);
                    ctx.lineTo(-2 * dpr, 0);
                    ctx.lineTo(-4 * dpr, 3.5 * dpr);
                    ctx.closePath();
                    ctx.fillStyle = corr.color;
                    ctx.fill();
                    ctx.restore();
                }

                // AZ & Range Capsule Badge on inter-zone ballistic legs (skip boost leg & <110km micro-hops)
                if (midScreen && (!originSite || i >= 1) && distKm >= 110) {
                    const az = Math.round(AeroGeo.initialBearingDeg(p1[0], p1[1], p2[0], p2[1]));
                    const badgeStr = `AZ ${String(az).padStart(3, '0')}° · ${Math.round(distKm)}km`;
                    ctx.save();
                    ctx.font = `600 ${9.8 * dpr}px ui-monospace, "SF Mono", Menlo, monospace`;
                    const tw = ctx.measureText(badgeStr).width;
                    const bw = tw + 12 * dpr;
                    const bh = 17 * dpr;
                    let bx = midScreen.x - bw / 2;
                    let by = midScreen.y - bh / 2 - 10 * dpr;

                    const overlapsAny = (tx, ty) =>
                        badgeBoxes.some(
                            prev =>
                                tx < prev.x + prev.w + 5 * dpr &&
                                tx + bw > prev.x - 5 * dpr &&
                                ty < prev.y + prev.h + 5 * dpr &&
                                ty + bh > prev.y - 5 * dpr
                        );

                    if (overlapsAny(bx, by)) {
                        const candidates = [
                            [midScreen.x + 12 * dpr, midScreen.y - bh / 2],
                            [midScreen.x - bw - 12 * dpr, midScreen.y - bh / 2],
                            [midScreen.x - bw / 2, midScreen.y + 12 * dpr],
                            [midScreen.x + 14 * dpr, midScreen.y + 14 * dpr],
                        ];
                        for (const [cxTry, cyTry] of candidates) {
                            if (!overlapsAny(cxTry, cyTry)) {
                                bx = cxTry;
                                by = cyTry;
                                break;
                            }
                        }
                    }
                    badgeBoxes.push({ x: bx, y: by, w: bw, h: bh });

                    drawRoundedPill(ctx, bx, by, bw, bh, 9 * dpr);
                    ctx.fillStyle = 'rgba(8, 13, 24, 0.86)';
                    ctx.fill();
                    ctx.strokeStyle = corr.color;
                    ctx.globalAlpha = 0.65;
                    ctx.lineWidth = 1.0 * dpr;
                    ctx.stroke();
                    ctx.globalAlpha = 1.0;
                    ctx.fillStyle = '#e0f2fe';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(badgeStr, bx + bw / 2, by + bh / 2 + 0.5 * dpr);
                    ctx.restore();
                }
            }
        }

        // 8. Launch Sites & Recovery Landing Zones Vector Pins
        const hitSites = [];
        if (sitesVisible) {
            for (const site of sitesToDraw) {
                const sp = site._sp || proj.latLngToScreen(site.lat, site.lng, 1.0);
                if (sp.zc <= 0.06) continue;
                const alpha = clamp((sp.zc - 0.06) / 0.18, 0.25, 1.0);
                const isHov = hoveredTarget?.type === 'site' && hoveredTarget.id === site.id;
                const accent = site.kind === 'landing' ? '#34d399' : site.kind === 'seaport' ? '#38bdf8' : '#22d3ee';
                const pinR = (isHov ? 11.5 : 9.8) * dpr;

                ctx.save();
                ctx.globalAlpha = alpha;

                // Outer tactical badge disc
                ctx.beginPath();
                ctx.arc(sp.x, sp.y, pinR, 0, Math.PI * 2);
                ctx.fillStyle = 'rgba(8, 13, 24, 0.88)';
                ctx.fill();
                ctx.strokeStyle = accent;
                ctx.lineWidth = (isHov ? 1.9 : 1.4) * dpr;
                if (isHov) {
                    ctx.shadowColor = accent;
                    ctx.shadowBlur = 8 * dpr;
                }
                ctx.stroke();
                ctx.shadowBlur = 0;

                // Inner rocket delta or landing reticle
                if (site.kind === 'landing') {
                    ctx.beginPath();
                    ctx.arc(sp.x, sp.y, 3.2 * dpr, 0, Math.PI * 2);
                    ctx.strokeStyle = accent;
                    ctx.lineWidth = 1.3 * dpr;
                    ctx.stroke();
                } else {
                    ctx.beginPath();
                    ctx.moveTo(sp.x, sp.y - 5.2 * dpr);
                    ctx.lineTo(sp.x + 3.4 * dpr, sp.y + 4.2 * dpr);
                    ctx.lineTo(sp.x, sp.y + 2.2 * dpr);
                    ctx.lineTo(sp.x - 3.4 * dpr, sp.y + 4.2 * dpr);
                    ctx.closePath();
                    ctx.fillStyle = '#f8fafc';
                    ctx.fill();
                }

                // Label pill below pin
                ctx.font = `600 ${9.8 * dpr}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
                const lw = ctx.measureText(site.label).width + 9 * dpr;
                const lh = 15 * dpr;
                const lx = sp.x - lw / 2;
                const ly = sp.y + pinR + 2.5 * dpr;
                drawRoundedPill(ctx, lx, ly, lw, lh, 4 * dpr);
                ctx.fillStyle = 'rgba(8, 13, 24, 0.84)';
                ctx.fill();
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
                ctx.lineWidth = 0.9 * dpr;
                ctx.stroke();
                ctx.fillStyle = '#e2e8f0';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(site.label, sp.x, ly + lh / 2 + 0.4 * dpr);
                ctx.restore();

                if (recordHits) {
                    hitSites.push({
                        ...site,
                        x: sp.x,
                        y: sp.y,
                        r: pinR + 4 * dpr,
                    });
                }
            }
        }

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

    function openGlobePopup(lat, lng, html, meta = null) {
        if (!popupHost) return;
        activePopupAnchor = { lat, lng, html, meta };
        popupHost.innerHTML = `
            <div class="globe-popup-wrapper hud-map-popup">
                <button type="button" class="globe-popup-close" aria-label="关闭详情">×</button>
                <div class="globe-popup-body">${html}</div>
                <div class="globe-popup-tip"></div>
            </div>
        `;
        popupHost.style.display = 'block';

        popupHost.querySelector('.globe-popup-close')?.addEventListener('click', ev => {
            ev.stopPropagation();
            closeGlobePopup();
        });

        if (meta) {
            popupHost.querySelectorAll('.hud-copy-btn').forEach(btn => {
                btn.onclick = ev => {
                    ev.stopPropagation();
                    const kind = btn.dataset.copyKind;
                    if (kind === 'raw') handleCopy(meta.rawMessage || meta.coordinates, '原始报文');
                    else if (kind === 'coords') handleCopy(meta.coordinates, '标准坐标串');
                    else if (kind === 'geojson') handleCopy(AeroGeo.buildGeoJSON(meta), 'GeoJSON');
                };
            });

            const altBtn = popupHost.querySelector('.toggle-alternate-btn');
            if (altBtn) {
                altBtn.onclick = ev => {
                    ev.stopPropagation();
                    const box = popupHost.querySelector(`#${altBtn.dataset.altTarget}`);
                    if (!box) return;
                    const hidden = box.style.display === 'none';
                    box.style.display = hidden ? 'flex' : 'none';
                    const cnt = box.querySelectorAll('.alternate-time-item').length;
                    altBtn.textContent = hidden ? '收起备用窗口 ▴' : `展开 ${cnt} 个备用窗口 ▾`;
                };
            }
        }

        requestRender();
    }

    function closeGlobePopup() {
        activePopupAnchor = null;
        if (popupHost) {
            popupHost.style.display = 'none';
            popupHost.innerHTML = '';
        }
    }

    function updatePopupPosition(proj, dpr) {
        if (!popupHost || !activePopupAnchor) return;
        const p = proj.latLngToScreen(activePopupAnchor.lat, activePopupAnchor.lng, 1.0);
        if (p.zc < 0.02) {
            popupHost.style.opacity = '0';
            popupHost.style.pointerEvents = 'none';
            return;
        }
        popupHost.style.opacity = '1';
        popupHost.style.pointerEvents = 'auto';
        const cssX = p.x / dpr;
        const cssY = p.y / dpr;
        popupHost.style.transform = `translate3d(${Math.round(cssX)}px, ${Math.round(cssY - 12)}px, 0)`;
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
        const dmsEl = document.getElementById('coordDms');
        const decEl = document.getElementById('coordDec');
        const tagEl = document.getElementById('coordModeTag');
        if (!dmsEl || !decEl || !viewportEl) return;

        const rect = viewportEl.getBoundingClientRect();
        const sx = clientX - rect.left;
        const sy = clientY - rect.top;
        const { cxCss, cyCss, radiusCss } = computeGlobeLayout(rect.width, rect.height, currentOffsetX);
        const proj = makeCameraProjector(camLat, camLng, cxCss, cyCss, radiusCss);
        const hitGeo = proj.screenToLatLng(sx, sy);

        if (hitGeo) {
            lastCursorLatLng = L.latLng(hitGeo.lat, hitGeo.lng);
            if (tagEl) tagEl.textContent = '3D';
            dmsEl.textContent = AeroGeo.formatDMS(hitGeo.lat, hitGeo.lng);
            decEl.textContent = AeroGeo.formatDecimal(hitGeo.lat, hitGeo.lng);
            return hitGeo;
        } else {
            lastCursorLatLng = L.latLng(camLat, camLng);
            if (tagEl) tagEl.textContent = 'CTR';
            dmsEl.textContent = AeroGeo.formatDMS(camLat, camLng);
            decEl.textContent = AeroGeo.formatDecimal(camLat, camLng);
            return null;
        }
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

        if (window.HudRuler && window.HudRuler.isOpen && window.HudRuler.isOpen()) {
            window.HudRuler.close();
        }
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
                    const tagEl = document.getElementById('coordModeTag');
                    const dmsEl = document.getElementById('coordDms');
                    const decEl = document.getElementById('coordDec');
                    if (tagEl) tagEl.textContent = 'CTR';
                    if (dmsEl) dmsEl.textContent = AeroGeo.formatDMS(c2d.lat, c2d.lng);
                    if (decEl) decEl.textContent = AeroGeo.formatDecimal(c2d.lat, c2d.lng);
                    if (typeof options.onEntered2D === 'function') {
                        options.onEntered2D();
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
            toast: '已自动切入 3D 地球视图（向内滚轮或按 G 切回 2D 航图）',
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

    function flyToCorridor(corridorInfo) {
        if (!corridorInfo) return;
        const targetZoom = clamp(corridorInfo.idealGlobeZoom || 2.45, 1.85, 3.15);
        if (!isActive) {
            enterGlobe({
                lat: corridorInfo.centerLat,
                lng: corridorInfo.centerLng,
                initialZoom: 3.18,
                zoom: targetZoom,
                durationMs: 680,
            });
        } else {
            flyToGlobe(corridorInfo.centerLat, corridorInfo.centerLng, targetZoom, 680);
        }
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
        const info = AeroGeo.computeCorridorSpan(allPts);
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
            if (e.button !== 0) return;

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
            const hit = hitTestAtClientPoint(e.clientX, e.clientY);
            applyHoverLinkage(hit);
        });

        function endDrag(e) {
            if (!pointerDownInfo || e.pointerId !== pointerDownInfo.id) return;
            const wasMoved = pointerDownInfo.moved;
            if (overlayCanvas.hasPointerCapture && overlayCanvas.hasPointerCapture(e.pointerId)) {
                overlayCanvas.releasePointerCapture(e.pointerId);
            }
            pointerDownInfo = null;
            overlayCanvas.style.cursor = hoveredTarget ? 'pointer' : 'grab';

            if (!wasMoved) {
                const hit = hitTestAtClientPoint(e.clientX, e.clientY);
                if (hit) {
                    if (hit.type === 'site') {
                        const s = hit.site;
                        if (s.mergedHainan) {
                            const { wc, hncs } = s.mergedHainan;
                            const html = `
                                <div class="hud-popup-card">
                                    <div class="hud-popup-head">
                                        <span class="hud-popup-code">文昌航天发射场群</span>
                                        <span class="src-pill src-faa">国家 + 商业双场区</span>
                                    </div>
                                    <div class="hud-popup-section">
                                        <div class="hud-sec-label">
                                            <span>WSLS &amp; HCSLS · 双击球面可拉近查看工位</span>
                                            <a href="${wc.url}" target="_blank" rel="noopener">文昌百科 ↗</a>
                                        </div>
                                        <div class="hud-time-box">
                                            <div><b>文昌航天发射场：</b>${wc.desc}</div>
                                            <div style="margin-top:5px;"><b>海南商业航天发射场：</b>${hncs.desc}</div>
                                            <div class="hud-time-utc mono-num">中心：${AeroGeo.formatDMS(s.lat, s.lng)}</div>
                                        </div>
                                    </div>
                                </div>`;
                            openGlobePopup(s.lat, s.lng, html, null);
                        } else {
                            openGlobePopup(s.lat, s.lng, buildSitePopupHtml(s.data, s.isLanding), null);
                        }
                    } else if (hit.meta) {
                        const anchor = hit.centroid || [camLat, camLng];
                        openGlobePopup(anchor[0], anchor[1], buildHudPopupHtml(hit.meta, `globe-${hit.id}`), hit.meta);
                    }
                } else {
                    closeGlobePopup();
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

        // Double-click on 3D sphere -> dive smoothly into 2D chart at clicked coordinate
        overlayCanvas.addEventListener('dblclick', e => {
            if (!isActive || isTransitioning) return;
            e.preventDefault();
            const geo = syncCursorReadoutFromGlobe(e.clientX, e.clientY);
            if (geo) {
                exitGlobe({
                    lat: geo.lat,
                    lng: geo.lng,
                    zoom2D: 5,
                    toast: '已无缝拉近切回 2D 航图细节视图',
                });
            }
        });

        // Smooth wheel zoom in 3D Globe + automatic handoff to 2D at zoom >= 4.2
        viewportEl.addEventListener(
            'wheel',
            e => {
                if (!isActive || isTransitioning) return;
                if (e.target && popupHost && popupHost.contains(e.target)) return;
                e.preventDefault();
                e.stopPropagation();

                const now = performance.now();
                if (now < wheelCooldownUntil) return;

                cancelCameraAnimations();
                const delta = clamp(-e.deltaY * 0.0018, -0.34, 0.34);
                if (Math.abs(delta) < 1e-4) return;

                const cursorGeo = syncCursorReadoutFromGlobe(e.clientX, e.clientY);
                const nextZoom = camZoom + delta;

                // Zooming inward past near-earth threshold -> seamless handoff to 2D chart
                if (delta > 0 && nextZoom >= HANDOFF_TO_2D_ZOOM) {
                    wheelCooldownUntil = now + 520;
                    const handoffLat = cursorGeo ? camLat + (cursorGeo.lat - camLat) * 0.35 : camLat;
                    const handoffLng = cursorGeo ? normalizeLng(camLng + normalizeLng(cursorGeo.lng - camLng) * 0.35) : camLng;
                    exitGlobe({
                        lat: handoffLat,
                        lng: handoffLng,
                        zoom2D: 4,
                        quick: true,
                        toast: '已拉近切回 2D 航图视图',
                    });
                    return;
                }

                // Gently steer toward cursor point on sphere when zooming in (Google Earth feel)
                if (delta > 0 && cursorGeo) {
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
                <button type="button" id="btnGlobeZoomIn" class="globe-ctrl-btn" title="放大地球（贴近地表自动切回 2D 航图）" aria-label="放大">+</button>
                <button type="button" id="btnGlobeZoomOut" class="globe-ctrl-btn" title="缩小拉远至深空轨道视角" aria-label="缩小">−</button>
                <button type="button" id="btnGlobeResetView" class="globe-ctrl-btn globe-ctrl-reset" title="重置亚太发射走廊标准地球视角" aria-label="重置视角">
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

        document.getElementById('btnGlobeZoomIn')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            if (camZoom + 0.45 >= HANDOFF_TO_2D_ZOOM) {
                exitGlobe({ zoom2D: 4, toast: '已拉近切回 2D 航图视图' });
            } else {
                flyToGlobe(camLat, camLng, camZoom + 0.45, 260);
            }
        });

        document.getElementById('btnGlobeZoomOut')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            flyToGlobe(camLat, camLng, Math.max(GLOBE_MIN_ZOOM, camZoom - 0.45), 260);
        });

        document.getElementById('btnGlobeResetView')?.addEventListener('click', () => {
            if (!isActive || isTransitioning) return;
            flyToGlobe(18.0, 110.0, 2.55, 520);
        });

        // Attach 2D low-zoom wheel-out & "-" button listeners on Leaflet container
        if (allmap) {
            allmap.addEventListener(
                'wheel',
                e => {
                    if (isActive || isTransitioning || !map) return;
                    if (window.isCustomSelecting && window.isCustomSelecting()) return;
                    if (e.deltaY > 0 && map.getZoom() <= ENTER_FROM_2D_ZOOM) {
                        e.preventDefault();
                        e.stopPropagation();
                        enterFromWheelOut();
                    }
                },
                { passive: false, capture: true }
            );
        }

        const zoomOutBtn = document.querySelector('.leaflet-control-zoom-out');
        zoomOutBtn?.addEventListener(
            'click',
            e => {
                if (!isActive && !isTransitioning && map && map.getZoom() <= ENTER_FROM_2D_ZOOM) {
                    e.preventDefault();
                    e.stopPropagation();
                    enterFromWheelOut();
                }
            },
            true
        );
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
                toast: '已切换至：3D 地球态势视图 (快捷键 G)',
            });
        } else {
            exitGlobe({
                zoom2D: 4.5,
                toast: '已切换至：2D 航图态势视图 (快捷键 G)',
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
        flyToCorridor,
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
