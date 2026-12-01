// Optional 2D coordinate tooltip and graticule; the HUD owns the ruler.
(function installMapTools() {
    const container = map.getContainer();
    const control = L.control({position: 'bottomright'});
    const panel = L.DomUtil.create('div', 'map-tools');
    control.onAdd = () => panel;
    control.addTo(map);
    L.DomEvent.disableClickPropagation(panel);
    L.DomEvent.disableScrollPropagation(panel);
    const toolbar = L.DomUtil.create('div', 'map-tools-bar', panel);
    const coords = L.DomUtil.create('output', 'map-coordinate-tooltip', container);
    coords.hidden = true;
    let coordsOn = false;
    let grid = null;
    function toggle(label, icon, change) {
        const button = mapButton(label, icon, () => {
            const on = button.getAttribute('aria-pressed') === 'false';
            button.setAttribute('aria-pressed', String(on));
            change(on);
        });
        button.setAttribute('aria-pressed', 'false');
        toolbar.append(button);
    }
    toggle('显示经纬度', 'crosshair', on => {
        coordsOn = on;
        coords.hidden = true;
    });
    toggle('显示经纬网', 'grid-3x3', on => {
        if (on) grid = addGraticule();
        else grid.remove();
    });
    function updateCoords(p, e, touch) {
        if (!coordsOn) return;
        const {lat, lng} = p.wrap();
        coords.textContent = Math.abs(lat).toFixed(5) + '°' + (lat < 0 ? 'S' : 'N') + '  ' +
            Math.abs(lng).toFixed(5) + '°' + (lng < 0 ? 'W' : 'E');
        coords.hidden = false;
        coords.classList.toggle('touch-coordinates', !!touch);
        if (touch) {
            coords.style.left = coords.style.top = '';
            return;
        }
        const at = map.mouseEventToContainerPoint(e), size = map.getSize();
        const x = at.x + 16 + coords.offsetWidth > size.x ? at.x - coords.offsetWidth - 12 : at.x + 16;
        const y = at.y + 16 + coords.offsetHeight > size.y ? at.y - coords.offsetHeight - 12 : at.y + 16;
        coords.style.left = Math.max(3, x) + 'px';
        coords.style.top = Math.max(3, y) + 'px';
    }
    function track(e) {
        if (!coordsOn || e.target.closest('.leaflet-control, .leaflet-popup')) return;
        updateCoords(map.mouseEventToLatLng(e), e, e.pointerType === 'touch');
    }
    container.addEventListener('pointermove', track, true);
    container.addEventListener('pointerdown', track, true);
    container.addEventListener('pointerleave', () => {
        if (!coords.classList.contains('touch-coordinates')) coords.hidden = true;
    });
})();

// One passive canvas per overlay; coalesce drag, resize and data events in one frame.
function viewportCanvas(name, zIndex, paint) {
    const pane = map.getPane(name) || map.createPane(name);
    pane.style.zIndex = zIndex;
    pane.style.pointerEvents = 'none';
    const canvas = L.DomUtil.create('canvas', 'leaflet-zoom-hide', pane);
    let frame;
    function draw() {
        frame = null;
        const {x: w, y: h} = map.getSize();
        if (!w || !h) return;
        const scale = window.devicePixelRatio || 1;
        const width = Math.round(w * scale), height = Math.round(h * scale);
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
            canvas.style.width = w + 'px';
            canvas.style.height = h + 'px';
        }
        L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
        const ctx = canvas.getContext('2d');
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, w, h);
        paint(ctx, w, h);
    }
    function refresh() { if (frame == null) frame = requestAnimationFrame(draw); }
    map.on('move zoomend resize basemapchange', refresh);
    draw();
    return {refresh, remove() {
        cancelAnimationFrame(frame);
        map.off('move zoomend resize basemapchange', refresh);
        canvas.remove();
    }};
}

function addGraticule() {
    return viewportCanvas('graticule', 330, (ctx, w, h) => {
        const isDark = typeof currentBasemapMode !== 'undefined' && currentBasemapMode !== 'light';
        const bounds = map.getBounds();
        const stepFor = span => {
            const base = 10 ** Math.floor(Math.log10(Math.max(span, 0.000001)));
            return [1, 2, 5, 10].find(n => n * base >= span) * base;
        };
        const line = (x, y, x2, y2, label, tx, ty) => {
            ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x2, y2);
            ctx.strokeStyle = isDark ? 'rgba(148, 210, 255, 0.36)' : 'rgba(34, 61, 82, 0.5)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.strokeStyle = isDark ? 'rgba(6, 11, 20, 0.92)' : '#fff';
            ctx.lineWidth = 3;
            ctx.strokeText(label, tx, ty);
            ctx.fillStyle = isDark ? '#e2e8f0' : '#233d50';
            ctx.fillText(label, tx, ty);
        };
        ctx.font = '12px sans-serif'; ctx.lineJoin = 'round';
        const latStep = stepFor((bounds.getNorth() - bounds.getSouth()) * 95 / h);
        const lngStep = stepFor((bounds.getEast() - bounds.getWest()) * 120 / w);
        for (let i = Math.ceil(bounds.getWest() / lngStep); i <= Math.floor(bounds.getEast() / lngStep); i++) {
            const p = L.latLng(0, i * lngStep);
            const x = map.latLngToContainerPoint(p).x;
            const lng = +p.wrap().lng.toFixed(6);
            line(x, 0, x, h, `${Math.abs(lng)}°${lng < 0 ? 'W' : 'E'}`, x + 4, h - 30);
        }
        for (let i = Math.ceil(bounds.getSouth() / latStep); i <= Math.floor(bounds.getNorth() / latStep); i++) {
            const lat = +(i * latStep).toFixed(6);
            if (Math.abs(lat) > 85) continue;
            const y = map.latLngToContainerPoint([lat, 0]).y;
            line(0, y, w, y, `${Math.abs(lat)}°${lat < 0 ? 'S' : 'N'}`, 5, y - 4);
        }
    });
}
