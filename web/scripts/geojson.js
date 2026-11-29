// Split a published ring at a meridian. A concave ring can yield several disjoint pieces.
function clipRingAtMeridian(ring, meridian, keepWest) {
    const depth = point => keepWest ? meridian - point[0] : point[0] - meridian;
    const outside = ring.findIndex(point => depth(point) < 0);
    if (outside < 0) return [ring];
    function intersection(outer, inner) {
        if (outer[0] === meridian) return outer;
        const fraction = (meridian - outer[0]) / (inner[0] - outer[0]);
        return [meridian, outer[1] + fraction * (inner[1] - outer[1])];
    }
    function endpoint(id, atStart, cut, inner) {
        return {id, atStart, lat: cut[1], slope: (inner[1] - cut[1]) / depth(inner)};
    }
    const chains = [];
    const ends = [];
    let chain = [], previous = ring[outside];
    for (let step = 1; step <= ring.length; step++) {
        const point = ring[(outside + step) % ring.length];
        // Build chains strictly on this side. Pairing their ends adds exactly the
        // occupied parts of the meridian, including any published edge along it.
        if (depth(point) > 0) {
            if (!chain.length) chain.push(intersection(previous, point));
            chain.push(point);
        } else if (chain.length) {
            const cut = intersection(point, previous);
            chain.push(cut);
            const id = chains.length;
            ends.push(endpoint(id, true, chain[0], chain[1]), endpoint(id, false, cut, previous));
            chains.push(chain);
            chain = [];
        }
        previous = point;
    }
    // At a shared tangent vertex, order edges as seen just inside the cut.
    const crossings = ends.slice().sort((a, b) => a.lat - b.lat || a.slope - b.slope);
    for (let i = 0; i < crossings.length; i += 2) {
        crossings[i].next = crossings[i + 1];
        crossings[i + 1].next = crossings[i];
    }
    const pieces = [], used = new Set();
    for (const first of ends) {
        if (used.has(first.id)) continue;
        const piece = [];
        let end = first;
        while (!used.has(end.id)) {
            used.add(end.id);
            piece.push(...(end.atStart ? chains[end.id] : chains[end.id].slice().reverse()));
            const opposite = ends[2 * end.id + (end.atStart ? 1 : 0)];
            end = opposite.next;
        }
        pieces.push(piece);
    }
    return pieces;
}

function boundaryGeoJSON(latlngs) {
    const ring = continuousPoints(latlngs).map(p => [p.lng, p.lat]);
    const polygons = [];
    if (ring.length > 2) {
        const longitudes = ring.map(p => p[0]);
        const firstWorld = Math.floor((Math.min(...longitudes) + 180) / 360);
        const lastWorld = Math.floor((Math.max(...longitudes) + 180) / 360);
        for (let world = firstWorld; world <= lastWorld; world++) {
            const offset = 360 * world;
            const pieces = clipRingAtMeridian(ring, offset - 180, false)
                .flatMap(part => clipRingAtMeridian(part, offset + 180, true));
            for (const part of pieces) {
                const rounded = part.map(([lon, lat]) => [Number((lon - offset).toFixed(6)), Number(lat.toFixed(6))]);
                const vertices = rounded.filter((p, i) => !i || p[0] !== rounded[i-1][0] || p[1] !== rounded[i-1][1]);
                if (vertices.length < 3) continue;
                const [x, y] = vertices[0], last = vertices[vertices.length - 1];
                if (x !== last[0] || y !== last[1]) vertices.push([x, y]);
                const area = vertices.slice(1).reduce((sum, p, i) => sum + vertices[i][0] * p[1] - p[0] * vertices[i][1], 0);
                if (area !== 0) polygons.push([area > 0 ? vertices : vertices.reverse()]);
            }
        }
    }
    return polygons.length > 1 ? {type: 'MultiPolygon', coordinates: polygons}
        : {type: 'Polygon', coordinates: polygons[0] || []};
}
