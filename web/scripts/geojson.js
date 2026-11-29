// Split a published ring at a meridian. A concave ring can yield several disjoint pieces.
function clipRingAtMeridian(ring, meridian, keepWest) {
    const inside = point => keepWest ? point[0] <= meridian : point[0] >= meridian;
    const outside = ring.findIndex(point => !inside(point));
    if (outside < 0) return [ring];
    const chains = [];
    const ends = [];
    let chain = [], previous = ring[outside];
    for (let step = 1; step <= ring.length; step++) {
        const point = ring[(outside + step) % ring.length];
        if (inside(previous) !== inside(point)) {
            const fraction = (meridian - previous[0]) / (point[0] - previous[0]);
            chain.push([meridian, previous[1] + fraction * (point[1] - previous[1])]);
        }
        if (inside(point)) {
            chain.push(point);
        } else if (chain.length) {
            if (chain.some(p => p[0] !== meridian)) {
                const id = chains.length;
                ends.push({id, atStart: true, lat: chain[0][1]},
                    {id, atStart: false, lat: chain[chain.length - 1][1]});
                chains.push(chain);
            }
            chain = [];
        }
        previous = point;
    }
    // Consecutive crossings bound the intervals inside the polygon along the cut.
    const crossings = ends.slice().sort((a, b) => a.lat - b.lat);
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
