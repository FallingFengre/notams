// Enhanced leaflet-image with high-DPI supersampling, basemap CSS filter baking,
// tactical polygon hatch patterns, dashArray strokes, and vector SVG divIcon rendering.
(function () {
    'use strict';

    function parseDashArray(dashStr) {
        if (!dashStr) return [];
        if (Array.isArray(dashStr)) return dashStr.map(Number).filter(n => !isNaN(n));
        return String(dashStr)
            .split(/[\s,]+/)
            .map(Number)
            .filter(n => !isNaN(n) && n >= 0);
    }

    function createHatchPattern(ctx, color, alpha) {
        var pCanvas = document.createElement('canvas');
        pCanvas.width = 10;
        pCanvas.height = 10;
        var pCtx = pCanvas.getContext('2d');

        pCtx.fillStyle = color;
        pCtx.globalAlpha = Math.max(0.08, (alpha || 0.24) * 0.65);
        pCtx.fillRect(0, 0, 10, 10);

        pCtx.strokeStyle = color;
        pCtx.globalAlpha = Math.min(0.65, (alpha || 0.24) * 1.45);
        pCtx.lineWidth = 1.1;
        pCtx.beginPath();
        pCtx.moveTo(-2, 10);
        pCtx.lineTo(10, -2);
        pCtx.moveTo(0, 12);
        pCtx.lineTo(12, 0);
        pCtx.stroke();

        return ctx.createPattern(pCanvas, 'repeat');
    }

    function leafletImageEnhanced(map, callback, options) {
        options = options || {};
        var scale = options.scale || window.devicePixelRatio || 1;
        var tileFilter = options.tileFilter || '';
        var bgColor = options.bgColor || '#070d18';

        var dimensions = map.getSize();
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(dimensions.x * scale));
        canvas.height = Math.max(1, Math.round(dimensions.y * scale));
        var ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);

        // Fill base canvas background so dark/light modes never show transparent gaps
        ctx.save();
        ctx.fillStyle = bgColor;
        ctx.fillRect(0, 0, dimensions.x, dimensions.y);
        ctx.restore();

        var tileLayers = [];
        var pathLayers = [];
        var markerLayers = [];

        map.eachLayer(function (layer) {
            if (layer instanceof L.TileLayer) {
                tileLayers.push({ type: 'tile', layer: layer });
            } else if (layer instanceof L.Path) {
                pathLayers.push({ type: 'path', layer: layer });
            } else if (layer instanceof L.Marker) {
                markerLayers.push({ type: 'marker', layer: layer });
            }
        });

        var layers = tileLayers.concat(pathLayers, markerLayers);
        var completed = 0;
        var total = layers.length;

        if (total === 0) {
            callback(null, canvas);
            return;
        }

        function drawTileLayer(layerInfo, done) {
            var layer = layerInfo.layer;
            var tileCanvas = document.createElement('canvas');
            tileCanvas.width = canvas.width;
            tileCanvas.height = canvas.height;
            var tileCtx = tileCanvas.getContext('2d');
            tileCtx.scale(scale, scale);

            if (tileFilter && 'filter' in tileCtx) {
                try {
                    tileCtx.filter = tileFilter;
                } catch (_e) {
                    // Ignore unsupported filter strings on legacy engines
                }
            }

            var bounds = map.getPixelBounds();
            var tileZoom = layer._tileZoom;
            if (tileZoom == null) {
                done();
                return;
            }
            // Leaflet scales its native tile grid when the view is zoomed out or overzoomed.
            var tileSize = layer.getTileSize().multiplyBy(map.getZoomScale(map.getZoom(), tileZoom));

            var tileBounds = L.bounds(
                bounds.min.unscaleBy(tileSize).floor(),
                bounds.max.unscaleBy(tileSize).ceil().subtract([1, 1])
            );

            var tiles = [];
            for (var j = tileBounds.min.y; j <= tileBounds.max.y; j++) {
                for (var i = tileBounds.min.x; i <= tileBounds.max.x; i++) {
                    var coords = L.point(i, j);
                    coords.z = tileZoom;
                    if (layer._isValidTile(coords)) tiles.push(coords);
                }
            }

            var loadedTiles = 0;
            var totalTiles = tiles.length;

            if (totalTiles === 0) {
                done();
                return;
            }

            function finishTiles() {
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.globalAlpha = layer.options.opacity !== undefined ? layer.options.opacity : 1;
                ctx.drawImage(tileCanvas, 0, 0);
                ctx.restore();
                done();
            }

            tiles.forEach(function (tilePoint) {
                var url = layer.getTileUrl(layer._wrapCoords(tilePoint));
                var img = new Image();
                img.crossOrigin = 'anonymous';
                var tilePos = tilePoint.scaleBy(tileSize).subtract(bounds.min);

                img.onload = function () {
                    tileCtx.drawImage(img, tilePos.x, tilePos.y, tileSize.x, tileSize.y);
                    loadedTiles++;
                    if (loadedTiles === totalTiles) finishTiles();
                };

                img.onerror = function () {
                    loadedTiles++;
                    if (loadedTiles === totalTiles) finishTiles();
                };

                img.src = url;
            });
        }

        function drawPathLayer(layerInfo, done) {
            var layer = layerInfo.layer;
            if (layer.options && layer.options.opacity === 0 && layer.options.fillOpacity === 0) {
                done();
                return;
            }

            var isPolygon = layer instanceof L.Polygon;
            var isPolyline = layer instanceof L.Polyline && !isPolygon;

            if (layer instanceof L.Circle || layer instanceof L.CircleMarker) {
                var centerLatLng = layer.getLatLng();
                var center = map.latLngToContainerPoint(centerLatLng);
                var radius = layer._radius;
                if (!(radius > 0)) {
                    if (layer instanceof L.Circle) {
                        var meters = layer.getRadius();
                        var dLat = (meters / 6371008.8) * (180 / Math.PI);
                        var northPt = map.latLngToContainerPoint([centerLatLng.lat + dLat, centerLatLng.lng]);
                        radius = Math.max(1, Math.abs(center.y - northPt.y));
                    } else {
                        radius = layer.getRadius() || 4;
                    }
                }

                var circColor = layer.options.fillColor || layer.options.color || '#22d3ee';
                ctx.save();
                ctx.beginPath();
                ctx.arc(center.x, center.y, radius, 0, Math.PI * 2);
                if (layer.options.fill !== false) {
                    var circAlpha = layer.options.fillOpacity !== undefined ? layer.options.fillOpacity : 0.25;
                    var circHatch = layer instanceof L.Circle ? createHatchPattern(ctx, circColor, circAlpha) : null;
                    ctx.globalAlpha = circHatch ? 1 : circAlpha;
                    ctx.fillStyle = circHatch || circColor;
                    ctx.fill();
                }
                ctx.globalAlpha = layer.options.opacity !== undefined ? layer.options.opacity : 1;
                ctx.strokeStyle = layer.options.color || circColor;
                ctx.lineWidth = layer.options.weight || 2;
                var circDash = parseDashArray(layer.options.dashArray);
                if (circDash.length > 0) ctx.setLineDash(circDash);
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.restore();
                done();
                return;
            }

            if (!isPolygon && !isPolyline) {
                done();
                return;
            }

            var latlngs = layer.getLatLngs();
            while (Array.isArray(latlngs[0]) && !(latlngs[0] instanceof L.LatLng)) {
                latlngs = latlngs[0];
            }
            if (!latlngs || latlngs.length < 2) {
                done();
                return;
            }

            ctx.save();
            ctx.beginPath();
            latlngs.forEach(function (latlng, idx) {
                var pt = map.latLngToContainerPoint(latlng);
                if (idx === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
            });
            if (isPolygon) {
                ctx.closePath();
            }

            var baseColor = layer.options.fillColor || layer.options.color || '#22d3ee';
            if (isPolygon && layer.options.fill !== false) {
                var fillAlpha = layer.options.fillOpacity !== undefined ? layer.options.fillOpacity : 0.25;
                var hatch = createHatchPattern(ctx, baseColor, fillAlpha);
                ctx.globalAlpha = 1;
                ctx.fillStyle = hatch || baseColor;
                ctx.fill();
            }

            var strokeAlpha = layer.options.opacity !== undefined ? layer.options.opacity : 1;
            if (strokeAlpha > 0 && layer.options.stroke !== false) {
                ctx.globalAlpha = strokeAlpha;
                ctx.strokeStyle = layer.options.color || baseColor;
                ctx.lineWidth = layer.options.weight || 2;
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                var dash = parseDashArray(layer.options.dashArray);
                if (dash.length > 0) {
                    ctx.setLineDash(dash);
                }
                ctx.stroke();
                ctx.setLineDash([]);
            }
            ctx.restore();
            done();
        }

        function drawMarkerLayer(layerInfo, done) {
            var marker = layerInfo.layer;
            var el = marker._icon;
            if (!el) {
                done();
                return;
            }

            var pixelPoint = map.latLngToContainerPoint(marker.getLatLng());
            var icon = marker.options.icon;
            var size = (icon && icon.options && icon.options.iconSize) || [28, 28];
            var anchor = (icon && icon.options && icon.options.iconAnchor) || [size[0] / 2, size[1] / 2];

            // Case 1: Standard <img> marker icon
            if (el.tagName === 'IMG' && el.src) {
                var img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = function () {
                    ctx.drawImage(img, pixelPoint.x - anchor[0], pixelPoint.y - anchor[1], size[0], size[1]);
                    done();
                };
                img.onerror = function () { done(); };
                img.src = el.src;
                return;
            }

            // Case 2: Vector SVG inside L.divIcon (launch sites / landing zones)
            var svgEl = el.querySelector && el.querySelector('svg');
            var labelEl = el.querySelector && el.querySelector('.site-pin-label');
            if (svgEl) {
                try {
                    var clone = svgEl.cloneNode(true);
                    if (!clone.getAttribute('xmlns')) {
                        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                    }
                    var xml = new XMLSerializer().serializeToString(clone);
                    var svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
                    var svgImg = new Image();
                    svgImg.onload = function () {
                        var w = 26, h = 26;
                        ctx.save();
                        ctx.drawImage(svgImg, pixelPoint.x - w / 2, pixelPoint.y - h / 2, w, h);
                        if (labelEl && labelEl.textContent) {
                            var txt = labelEl.textContent.trim();
                            ctx.font = '600 10px -apple-system, "PingFang SC", sans-serif';
                            var tw = ctx.measureText(txt).width;
                            var bx = pixelPoint.x - tw / 2 - 5;
                            var by = pixelPoint.y + h / 2 + 1;
                            ctx.fillStyle = 'rgba(8, 13, 24, 0.84)';
                            ctx.fillRect(bx, by, tw + 10, 15);
                            ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
                            ctx.lineWidth = 1;
                            ctx.strokeRect(bx, by, tw + 10, 15);
                            ctx.fillStyle = '#e2e8f0';
                            ctx.textBaseline = 'middle';
                            ctx.fillText(txt, pixelPoint.x - tw / 2, by + 7.5);
                        }
                        ctx.restore();
                        done();
                    };
                    svgImg.onerror = function () { done(); };
                    svgImg.src = svgUrl;
                    return;
                } catch (_err) {
                    done();
                    return;
                }
            }

            done();
        }

        function processLayer(index) {
            if (index >= layers.length) {
                callback(null, canvas);
                return;
            }
            var layerInfo = layers[index];
            var doneFn = function () {
                completed++;
                if (options.onProgress) {
                    options.onProgress(Math.round((completed / total) * 100));
                }
                processLayer(index + 1);
            };

            if (layerInfo.type === 'tile') drawTileLayer(layerInfo, doneFn);
            else if (layerInfo.type === 'path') drawPathLayer(layerInfo, doneFn);
            else if (layerInfo.type === 'marker') drawMarkerLayer(layerInfo, doneFn);
            else doneFn();
        }

        processLayer(0);
    }

    if (typeof window !== 'undefined') {
        window.leafletImageEnhanced = leafletImageEnhanced;
    }
})();
