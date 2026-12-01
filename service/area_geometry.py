"""Parse published boundaries and manually pasted coordinates into map geometry."""

import html
import math
import re
import unicodedata


def _coordinate_pair(*, manual=False):
    def component(width):
        degrees = rf'\d{{{width}}}'
        ddm = rf'\d{{1,{width}}}[-°]\s*\d{{1,2}}(?:-\d{{1,2}}(?:\.\d+)?|\.\d+)?'
        sym_dms = rf"""\d{{1,{width}}}\s*[°度]\s*\d{{1,2}}(?:\.\d+)?\s*[′'分](?:\s*\d{{1,2}}(?:\.\d+)?\s*(?:′′|[″"秒]))?"""
        dms = degrees + r'\s*\d{2}(?:\s*\d{2}(?:\.\d+)?)?'
        forms = [sym_dms, ddm, dms]
        if manual:
            # Keep the older manual forms, including compact decimal DMS and bare degrees.
            forms.extend((degrees + r'\d{2,}(?:\.\d+)?', degrees))
        return '(?:' + '|'.join(forms) + ')'

    lat, lon = component(2), component(3)
    separator = r'[\s,/;、-]*' if manual else r'[\s,/;、]*'
    prefix = rf'([NS])\s*({lat}){separator}([EW])\s*({lon})'
    suffix = rf'({lat})\s*([NS]){separator}({lon})\s*([EW])'
    if manual:
        # Compact pasted lists may have no delimiter between consecutive points.
        return re.compile(rf'{prefix}(?!\d|\.\d)|(?<!\d){suffix}')
    return re.compile(rf'(?<!\d)(?:{prefix}|{suffix})(?!\d|\.\d)')


PUBLISHED_COORDINATE = _coordinate_pair()
_MANUAL_COORDINATE = _coordinate_pair(manual=True)
_NOTICE_OR_ROUTE_ID = re.compile(
    r'\b(?:[A-Z]\d{4}|(?:HYDROLANT|HYDROPAC|HYDROARC|NAVAREA\s+[IVX]+)\s+\d+)/\d{2}\b'
    r'|\b(?:RTE|ROUTE|AIRWAY)S?\s+[A-Z]{1,3}\d{1,3}[A-Z]?\b'
)
# Each matched vertex becomes @n@. Inspect the complete coordinate run around
# these markers. Prose and sentence boundaries end the run.
_COORDINATE_RUN = re.compile(
    r'''(?:@\d+@|(?<![A-Z])(?:[NSEW]|X+)(?![A-Z])|\b(?:TO|AND)\b|[\d\s,;:/、°'′"″度分秒?_*–—-]'''
    r'|(?<=[\d?_X])\.(?=[\d?_X]))+'
)
_VERTEX_REMAINDER = re.compile(r'[?_*X]|^(?=[\s\S]*\d)[\s\S]*(?<![A-Z])[NSEW](?![A-Z])')
_ORPHAN_NUMBER = re.compile(r'@\d+@\s*(?:[–—、/-]|TO\b)\s*\d|\d{4,}\s*(?:[–—、/-]|\bTO)\s*@\d+@')
_INVALID_COORDINATE = '区域边界中有无效坐标，请核对每个顶点的经纬度。'
_INCOMPLETE_POLYGON = '区域几何不完整，每个多边形至少需要 3 个不同顶点。'
_POINT = re.compile(r'@(\d+)@')
_CENTRE = r'CENT(?:ER|RE)(?:ED|D)?\s*(?:(?:AT|ON)\s*)?(?:POSITION\s*)?'
_RADIUS = r'(?P<radius>\d+(?:\.\d+)?)\s*(?P<unit>NM|KM|M|海里|公里|千米|米)(?![A-Z])'
_CIRCLES = (
    re.compile(rf'{_CENTRE}@(?P<point>\d+)@[\s,]*(?:WITH\s+)?(?:A\s+)?RADIUS\s*(?:OF\s*)?{_RADIUS}'),
    re.compile(rf'{_RADIUS}\s+RADIUS\s+(?:OF\s+)?(?:{_CENTRE})?@(?P<point>\d+)@'),
    re.compile(rf'@(?P<point>\d+)@\s*(?:为|作)中心[\s,]*{_RADIUS}\s*(?:为|作)半径\s*(?:的)?圆'),
)
_UNITS = {'NM': 1852, 'KM': 1000, 'M': 1, '海里': 1852, '公里': 1000, '千米': 1000, '米': 1}
_EARTH_RADIUS_METERS = 6_371_008.8
_AREA_LABEL = re.compile(
    r'\b(?:AREA|ZONE)\s+(?!IS\b)[A-Z0-9]+(?:\s*[:.)]|(?=\s+(?:IS\s+)?(?:BOUND(?:ED)?\s+BY|DEFINED\s+BY|WITHIN|WI)\b))'
    r'|(?:区域|落区)\s*[一二三四五六七八九十\d]+\s*[:、.]'
)
_CURVED_BOUNDARY = re.compile(r'\b(?:ARC|SECTOR)\b|PARTS? OF A CIRCLE|扇形')
_CIRCLE_BOUNDARY = re.compile(r'\b(?:CIRCLE|RADIUS)\b|半径')
_UNSUPPORTED_CURVE = '无法完整解析报文中的圆、扇形或圆弧边界，请核对原文中的圆心、半径和范围。'

_DIRECTION = r'(?P<direction>COUNTER[ -]?CLOCKWISE|ANTI[ -]?CLOCKWISE|CLOCKWISE)'
_SECTOR = re.compile(
    rf'(?:SECTOR|PARTS? OF A CIRCLE)[^@]*?{_CENTRE}@(?P<center>\d+)@'
    rf'[^@]*?RADIUS\s*(?:OF\s*)?{_RADIUS}\s+(?:FROM|FM)\s+(?P<start>\d+(?:\.\d+)?)'
    rf'\s*(?:DEG(?:REES?)?|°)?\s+TO\s+(?P<end>\d+(?:\.\d+)?)\s*(?:DEG(?:REES?)?|°)\s*{_DIRECTION}'
)
_ARC = re.compile(
    rf'{_DIRECTION}\s+(?:(?:VIA|ON)\s+)?(?:A\s+)?{_RADIUS}\s+ARC\s+'
    rf'{_CENTRE}@(?P<center>\d+)@\s*[,;]?\s*TO\s+@(?P<end>\d+)@'
)

# General Chinese maritime / aviation curved area attribute patterns (clause-order independent)
_ZH_UNIT = r'(?:NM|KM|M|海里|公里|千米|米)(?![A-Z])'
_ZH_CENTER = re.compile(
    r'(?:以|自|从|围绕)?(?:点|位置)?\s*@(?P<pt1>\d+)@\s*(?:为|作)(?:圆心|中心)'
    r'|(?:圆心|中心)(?:为|在|位于|[:：])?\s*@(?P<pt2>\d+)@'
)
_ZH_RADIUS_RANGE = re.compile(
    rf'(?:以|其)?\s*半径(?:为|从|自|在)?\s*(?P<rin>\d+(?:\.\d+)?)\s*(?P<uin>{_ZH_UNIT})?'
    rf'\s*(?:至|到|[-—~])\s*(?P<rout>\d+(?:\.\d+)?)\s*(?P<uout>{_ZH_UNIT})'
)
_ZH_RADIUS = re.compile(
    rf'(?:以|其)?\s*半径(?:为|约)?\s*(?P<r1>\d+(?:\.\d+)?)\s*(?P<u1>{_ZH_UNIT})'
    rf'|(?P<r2>\d+(?:\.\d+)?)\s*(?P<u2>{_ZH_UNIT})\s*(?:为|作)半径'
)
_ZH_BEARING = re.compile(
    r'(?:(?P<dir1>逆时针|顺时针)\s*)?(?:真)?方位(?:角)?(?:为|在|从|自|由)?\s*'
    r'(?:(?P<dir2>逆时针|顺时针)\s*)?(?P<start>\d+(?:\.\d+)?)\s*(?:度|°)?\s*'
    r'(?:至|到|[-—~])\s*(?P<end>\d+(?:\.\d+)?)\s*(?:度|°)(?:\s*(?P<dir3>逆时针|顺时针))?'
)
_ZH_BEARING_IMPLICIT = re.compile(
    r'(?:(?P<dir1>逆时针|顺时针)\s*)?(?:从|自|由)\s*(?P<start>\d+(?:\.\d+)?)\s*(?:度|°)\s*'
    r'(?:至|到|[-—~])\s*(?P<end>\d+(?:\.\d+)?)\s*(?:度|°)(?:\s*(?P<dir3>逆时针|顺时针))?'
)
_ZH_SHAPE_TAIL = re.compile(
    r'^(?:[\s,，、]*(?:的)?(?P<kind>圆形|扇形|圆弧|弧形|圆)?(?:的)?(?:海域|水域|区域|禁航区|禁飞区|范围|圆)+(?:内)?'
    r'|[\s,，、]*(?:的)?(?P<kind2>圆形|扇形|圆弧|弧形|圆)(?:内)?)'
)
_ZH_SENTENCE_BREAK = re.compile(r'[。！？\n]')
_ZH_SHAPE_BREAK = re.compile(r'[；;]|(?:圆形|扇形|圆水域|圆海域|圆区域)(?:的)?(?:海域|水域|区域|范围)?(?:内)?|(?:\bAND\b|以及|和|与|及|另)')


def browser_boundary_rules():
    """Give the offline manual drawer the same boundary grammar as the API."""
    def js(pattern):
        return pattern.pattern.replace('(?P<', '(?<')

    return {
        'areaLabel': js(_AREA_LABEL), 'coordinate': js(_MANUAL_COORDINATE), 'curved': js(_CURVED_BOUNDARY),
        'coordinateRun': js(_COORDINATE_RUN), 'vertexRemainder': js(_VERTEX_REMAINDER),
        'orphanNumber': js(_ORPHAN_NUMBER), 'coordinateError': _INVALID_COORDINATE,
        'noticeOrRouteId': js(_NOTICE_OR_ROUTE_ID),
        'polygonError': _INCOMPLETE_POLYGON,
        'sector': js(_SECTOR), 'arc': js(_ARC), 'circle': js(_CIRCLE_BOUNDARY),
        'circles': [js(pattern) for pattern in _CIRCLES], 'units': _UNITS, 'curveError': _UNSUPPORTED_CURVE,
        'zhCenter': js(_ZH_CENTER), 'zhRadiusRange': js(_ZH_RADIUS_RANGE), 'zhRadius': js(_ZH_RADIUS),
        'zhBearing': js(_ZH_BEARING), 'zhBearingImplicit': js(_ZH_BEARING_IMPLICIT),
        'zhShapeTail': js(_ZH_SHAPE_TAIL), 'zhSentenceBreak': js(_ZH_SENTENCE_BREAK),
        'zhShapeBreak': js(_ZH_SHAPE_BREAK),
    }

def _degrees(token, width):
    token = ''.join(token.split())
    if re.search(r"[′'分]", token):
        degree, minutes, *rest = re.findall(r'\d+(?:\.\d+)?', token)
        seconds = float(rest[0]) if rest else 0
    elif '-' in token or '°' in token:
        parts = re.split(r'[-°]', token)
        degree = parts[0]
        minutes = parts[1] if len(parts) > 1 and parts[1] else 0
        seconds = float(parts[2]) if len(parts) > 2 and parts[2] else 0
    else:
        degree, rest = token[:width], token[width:]
        if len(rest.partition('.')[0]) > 2:
            minutes, seconds = rest[:2], float(rest[2:])
        else:
            minutes, seconds = rest or 0, 0
    degree, minutes = int(degree), float(minutes)
    limit = 90 if width == 2 else 180
    if minutes >= 60 or seconds >= 60 or degree > limit or (degree == limit and (minutes or seconds)):
        raise ValueError('Invalid coordinate')
    return degree + minutes / 60 + seconds / 3600


def _compact(point, minutes_only=False):
    parts = []
    for value, width, positive, negative in zip(point, (2, 3), 'NE', 'SW'):
        degree, remainder = divmod(round(abs(value) * 3600), 3600)
        minute, second = divmod(remainder, 60)
        parts.append(f'{positive if value >= 0 else negative}{degree:0{width}d}{minute:02d}')
        if not minutes_only:
            parts.append(f'{second:02d}')
    return ''.join(parts)


def _destination(center, distance, bearing):
    lat, lon = map(math.radians, center)
    angle = distance / _EARTH_RADIUS_METERS
    bearing = math.radians(bearing)
    new_lat = math.asin(math.sin(lat) * math.cos(angle) + math.cos(lat) * math.sin(angle) * math.cos(bearing))
    new_lon = lon + math.atan2(
        math.sin(bearing) * math.sin(angle) * math.cos(lat),
        math.cos(angle) - math.sin(lat) * math.sin(new_lat),
    )
    return math.degrees(new_lat), (math.degrees(new_lon) + 180) % 360 - 180


def _bearing(center, point):
    lat, lon = map(math.radians, center)
    target_lat, target_lon = map(math.radians, point)
    delta = target_lon - lon
    return math.degrees(
        math.atan2(
            math.sin(delta) * math.cos(target_lat),
            math.cos(lat) * math.sin(target_lat) - math.sin(lat) * math.cos(target_lat) * math.cos(delta),
        )
    ) % 360


def _arc_vertices(center, radius, start, end, direction):
    sign = 1 if direction == 'CLOCKWISE' else -1
    sweep = (sign * (end - start)) % 360
    steps = max(1, math.ceil(sweep / 5))
    return [_destination(center, radius, start + sign * sweep * i / steps) for i in range(steps + 1)]


def _build_circle_geometry(center, radius):
    if not 0 < radius < math.pi * _EARTH_RADIUS_METERS:
        return None
    boundary = [_compact(_destination(center, radius, angle)) for angle in range(0, 360, 5)]
    return {
        'type': 'circle',
        'center': center,
        'radiusMeters': radius,
        'coordinates': '-'.join(boundary),
    }


def _build_sector_geometry(center, radius, start, end, direction, inner_radius=0):
    if not (
        0 < radius < math.pi * _EARTH_RADIUS_METERS
        and 0 <= inner_radius < radius
        and 0 <= start <= 360
        and 0 <= end <= 360
        and start % 360 != end % 360
    ):
        return None
    outer_arc = _arc_vertices(center, radius, start, end, direction)
    if inner_radius > 0:
        inner_arc = list(reversed(_arc_vertices(center, inner_radius, start, end, direction)))
        vertices = [*outer_arc, *inner_arc]
        key_vertices = [outer_arc[0], outer_arc[-1], inner_arc[0], inner_arc[-1]]
    else:
        vertices = [center, *outer_arc]
        key_vertices = [center, outer_arc[0], outer_arc[-1]]
    geom = {
        'type': 'sector',
        'center': center,
        'radiusMeters': radius,
        'startBearing': start,
        'endBearing': end,
        'direction': direction,
        'points': vertices,
        'vertices': key_vertices,
        'coordinates': '-'.join(map(_compact, vertices)),
    }
    if inner_radius > 0:
        geom['innerRadiusMeters'] = inner_radius
    return geom


def _overlaps(start, end, occupied):
    return any(start < o_end and end > o_start for o_start, o_end in occupied)


def _extract_chinese_curved_spans(section, points, occupied):
    """Extract Chinese circles and sectors in any clause order, including multi-shape sentences."""
    tokens = []
    token_spans = []

    def add_tokens(pattern, kind):
        for m in pattern.finditer(section):
            s, e = m.start(), m.end()
            if _overlaps(s, e, occupied) or _overlaps(s, e, token_spans):
                continue
            token_spans.append((s, e))
            tokens.append((s, e, kind, m))

    add_tokens(_ZH_CENTER, 'center')
    add_tokens(_ZH_RADIUS_RANGE, 'radius_range')
    add_tokens(_ZH_RADIUS, 'radius')
    add_tokens(_ZH_BEARING, 'bearing')
    if '扇形' in section:
        add_tokens(_ZH_BEARING_IMPLICIT, 'bearing')

    if not tokens:
        return []
    tokens.sort(key=lambda item: item[0])

    # Group consecutive attribute tokens into individual curved-shape specs.
    groups = []
    cur = None
    for s, e, kind, m in tokens:
        attr_key = 'radius' if kind == 'radius_range' else kind
        start_new = False
        if cur is None:
            start_new = True
        else:
            gap = section[cur['end']:s]
            has_complete = 'center' in cur['attrs'] and 'radius' in cur['attrs']
            if (
                attr_key in cur['attrs']
                or _ZH_SENTENCE_BREAK.search(gap)
                or _POINT.search(gap)
                or (has_complete and _ZH_SHAPE_BREAK.search(gap))
                or len(gap.strip()) > 36
            ):
                start_new = True
        if start_new:
            cur = {'start': s, 'end': e, 'attrs': {attr_key: (kind, m)}}
            groups.append(cur)
        else:
            cur['end'] = e
            cur['attrs'][attr_key] = (kind, m)

    results = []
    last_center = None
    last_end = 0
    for grp in groups:
        # Extend end over optional trailing shape noun ("的圆形海域内" / "的扇形的海域")
        tail_m = _ZH_SHAPE_TAIL.match(section[grp['end']:])
        tail_kind = ''
        end_pos = grp['end']
        if tail_m and tail_m.group(0):
            tail_kind = tail_m.group('kind') or tail_m.group('kind2') or ''
            end_pos += tail_m.end()
        span_text = section[grp['start']:end_pos]

        attrs = grp['attrs']
        center = None
        if 'center' in attrs:
            cm = attrs['center'][1]
            pt_idx = int(cm.group('pt1') if cm.group('pt1') is not None else cm.group('pt2'))
            center = points[pt_idx]
        elif last_center is not None:
            gap_from_prev = section[last_end:grp['start']]
            if not _ZH_SENTENCE_BREAK.search(gap_from_prev) and not _POINT.search(gap_from_prev):
                center = last_center

        if center is None or 'radius' not in attrs:
            continue

        r_kind, rm = attrs['radius']
        inner_radius = 0.0
        if r_kind == 'radius_range':
            u_out = rm.group('uout')
            u_in = rm.group('uin') or u_out
            inner_radius = float(rm.group('rin')) * _UNITS[u_in]
            radius = float(rm.group('rout')) * _UNITS[u_out]
        else:
            r_val = rm.group('r1') if rm.group('r1') is not None else rm.group('r2')
            r_unit = rm.group('u1') if rm.group('u1') is not None else rm.group('u2')
            radius = float(r_val) * _UNITS[r_unit]

        geom = None
        if 'bearing' in attrs:
            bm = attrs['bearing'][1]
            start_b = float(bm.group('start'))
            end_b = float(bm.group('end'))
            dir_tok = bm.group('dir1') or bm.groupdict().get('dir2') or bm.group('dir3') or ''
            direction = 'COUNTERCLOCKWISE' if '逆时针' in dir_tok else 'CLOCKWISE'
            geom = _build_sector_geometry(center, radius, start_b, end_b, direction, inner_radius=inner_radius)
        elif tail_kind != '扇形' and '扇形' not in span_text and inner_radius == 0:
            geom = _build_circle_geometry(center, radius)

        if geom:
            results.append((grp['start'], end_pos, geom))
            last_center = center
            last_end = end_pos

    return results


def _extract_curved_spans(section, points):
    """Extract English sectors/arcs/circles and Chinese circles/sectors as non-overlapping spans."""
    spans = []
    occupied = []

    # 1. Explicit English sectors (allow multiple sectors or sector + circle in one section)
    for m in _SECTOR.finditer(section):
        if _overlaps(m.start(), m.end(), occupied):
            continue
        center = points[int(m['center'])]
        radius = float(m['radius']) * _UNITS[m['unit']]
        geom = _build_sector_geometry(center, radius, float(m['start']), float(m['end']), m['direction'])
        if geom:
            spans.append((m.start(), m.end(), geom))
            occupied.append((m.start(), m.end()))

    # 2. Explicit English arcPath (consumes whole section when single ARC connects before/after vertices)
    arc = _ARC.search(section)
    if arc and not spans and len(re.findall(r'\bARC\b', section)) == 1:
        before = [points[int(i)] for i in _POINT.findall(section[:arc.start()])]
        after = [points[int(i)] for i in _POINT.findall(section[arc.end():])]
        center, end = points[int(arc['center'])], points[int(arc['end'])]
        radius = float(arc['radius']) * _UNITS[arc['unit']]
        if before and 0 < radius < math.pi * _EARTH_RADIUS_METERS and before[-1] != end:
            curve = _arc_vertices(
                center, radius, _bearing(center, before[-1]), _bearing(center, end), arc['direction']
            )
            vertices = [*before, *curve[1:-1], end, *after]
            if len(set(vertices)) >= 3:
                geom = {
                    'type': 'arcPath',
                    'center': center,
                    'radiusMeters': radius,
                    'direction': arc['direction'],
                    'points': vertices,
                    'vertices': [*before, end, *after],
                    'coordinates': '-'.join(map(_compact, vertices)),
                }
                return [(0, len(section), geom)]

    # 3. English circle patterns
    for pattern in _CIRCLES[:2]:
        for m in pattern.finditer(section):
            if _overlaps(m.start(), m.end(), occupied):
                continue
            center = points[int(m['point'])]
            radius = float(m['radius']) * _UNITS[m['unit']]
            geom = _build_circle_geometry(center, radius)
            if geom:
                spans.append((m.start(), m.end(), geom))
                occupied.append((m.start(), m.end()))

    # 4. General Chinese circles & sectors (any clause order, single or multi-shape)
    for start_pos, end_pos, geom in _extract_chinese_curved_spans(section, points, occupied):
        spans.append((start_pos, end_pos, geom))
        occupied.append((start_pos, end_pos))

    spans.sort(key=lambda item: item[0])
    return spans


def _polygon_areas(text, points, labels, strict):
    groups = [[]]
    end = 0
    for token in _POINT.finditer(text):
        gap = re.sub(r'\s+', '', text[end:token.start()])
        if len(gap) > 20 and groups[-1]:
            groups.append([])
        groups[-1].append(int(token[1]))
        end = token.end()
    for group in groups:
        vertices = [points[index] for index in group]
        if strict and vertices and len(set(vertices)) < 3:
            raise ValueError(_INCOMPLETE_POLYGON)
        if len(set(vertices)) >= 3:
            yield {
                'type': 'polygon',
                'points': vertices,
                'coordinates': '-'.join(labels[index] for index in group),
            }


def boundary_sections(text):
    """Keep only the published boundary text, separating explicitly named areas."""
    text = unicodedata.normalize('NFKC', html.unescape(text)).upper()
    text = text.replace('北纬', ' N').replace('南纬', ' S').replace('东经', ' E').replace('西经', ' W')
    text = re.sub(r'\{[^}]*\}|%[^%]*%|@', ' ', text)
    body = re.search(r'(?<![A-Z0-9])E\)\s*(.*?)(?=\s+[FG]\)|\s+CREATED:|\Z)', text, re.S)
    if body:
        text = body[1]
    elif re.search(r'\bQ\)', text):
        return []
    return _AREA_LABEL.split(text)


def parse_areas(text, *, strict=False):
    """Return areas in the order described, preserving the published vertex order."""
    points, labels = [], []

    def tokenize(match):
        ns, lat, ew, lon = match.groups()[:4]
        if ns is None:
            lat, ns, lon, ew = match.groups()[4:]
        try:
            point = (
                _degrees(lat, 2) * (-1 if ns == 'S' else 1),
                _degrees(lon, 3) * (-1 if ew == 'W' else 1),
            )
        except ValueError:
            return ' INVALID_COORDINATE '
        minutes_only = len(''.join(lat.split())) == 4 and len(''.join(lon.split())) == 5
        points.append(point)
        labels.append(_compact(point, minutes_only))
        return f'@{len(points) - 1}@'

    coordinate = _MANUAL_COORDINATE if strict else PUBLISHED_COORDINATE
    areas = []
    for index, boundary in enumerate(boundary_sections(text)):
        area_count = len(areas)
        if strict:
            boundary = _NOTICE_OR_ROUTE_ID.sub('|', boundary)
        section = coordinate.sub(tokenize, boundary)
        if 'INVALID_COORDINATE' in section:
            if strict:
                raise ValueError(_INVALID_COORDINATE)
            continue
        if strict:
            for run in _COORDINATE_RUN.finditer(section):
                if _POINT.search(run[0]) and (_ORPHAN_NUMBER.search(run[0])
                                              or _VERTEX_REMAINDER.search(_POINT.sub('', run[0]))):
                    raise ValueError(_INVALID_COORDINATE)

        curved_spans = _extract_curved_spans(section, points)

        # Check remaining text outside matched curved spans for unsupported/incomplete curved specs
        remainder_parts = []
        cursor = 0
        for s_pos, e_pos, _geom in curved_spans:
            remainder_parts.append(section[cursor:s_pos])
            cursor = e_pos
        remainder_parts.append(section[cursor:])
        remainder_text = ' '.join(remainder_parts)

        if _CURVED_BOUNDARY.search(remainder_text) or (not curved_spans and _CIRCLE_BOUNDARY.search(remainder_text)):
            if strict:
                raise ValueError(_UNSUPPORTED_CURVE)
            # In non-strict mode, still keep any valid curved shapes already extracted!
            for _s_pos, _e_pos, geom in curved_spans:
                areas.append(geom)
            continue

        end = 0
        for s_pos, e_pos, geom in curved_spans:
            if s_pos < end:
                continue
            areas.extend(_polygon_areas(section[end:s_pos], points, labels, strict))
            areas.append(geom)
            end = e_pos
        areas.extend(_polygon_areas(section[end:], points, labels, strict))
        # The preamble can contain only metadata. Every explicit area must draw.
        if strict and index and len(areas) == area_count:
            raise ValueError(_INCOMPLETE_POLYGON + ' 请核对是否含有无效坐标。')
    return areas
