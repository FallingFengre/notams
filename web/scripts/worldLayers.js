// Wrap individual published boundaries and landmarks across repeated map worlds.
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
                if (owner.isNotam && popup) {
                    owner.openPopup(event.latlng);
                } else if (popup) {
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
