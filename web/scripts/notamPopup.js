function mapIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.classList.add('map-icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '/statics/map-icons.svg#' + name);
    svg.append(use);
    return svg;
}

function mapButton(label, icon, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(mapIcon(icon));
    button.addEventListener('click', action);
    return button;
}

function buildHudPopupHtml(meta, uid, allowPin = false) {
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
                ${allowPin ? '<button class="hud-copy-btn" data-pin type="button" aria-pressed="false">固定弹窗</button>' : ''}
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

            <pre class="notam-original" hidden tabindex="0">${escapeHtmlSafe(meta.rawMessage || '')}</pre>
            <div class="hud-popup-actions">
                <button type="button" class="hud-copy-btn" data-view-raw ${meta.rawMessage ? '' : 'disabled'}>查看原始航警</button>
                <button type="button" class="hud-copy-btn" data-copy-kind="raw" aria-label="复制原始航警">复制原文</button>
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

function wireNoticeActions(el, meta, onResize) {
    const raw = el.querySelector('.notam-original');
    const view = el.querySelector('[data-view-raw]');
    view.onclick = () => {
        raw.hidden = !raw.hidden;
        el.querySelector('.hud-popup-card').classList.toggle('viewing-original', !raw.hidden);
        view.textContent = raw.hidden ? '查看原始航警' : '返回';
        onResize();
    };
    L.DomEvent.disableScrollPropagation(el);
    el.querySelectorAll('[data-copy-kind]').forEach(btn => {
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
            const box = el.querySelector('.alternate-times');
            if (!box) return;
            const hidden = box.style.display === 'none';
            box.style.display = hidden ? 'flex' : 'none';
            const cnt = box.querySelectorAll('.alternate-time-item').length;
            altBtn.textContent = hidden ? '收起备用窗口 ▴' : `展开 ${cnt} 个备用窗口 ▾`;
        };
    }
}

function bindHudPopupEvents(layer, meta, uid) {
    const content = document.createElement('div');
    content.innerHTML = buildHudPopupHtml(meta, uid, true);
    layer.bindPopup(content, {
        ...getHudPopupAutoPanPadding(),
        maxWidth: 340,
        className: 'hud-map-popup',
        closeOnClick: false,
    });
    const popup = layer.getPopup();
    function dismiss() {
        if (popup.options.autoClose) layer.closePopup();
    }
    layer.on('popupopen', () => {
        const el = popup.getElement();
        const pin = el.querySelector('[data-pin]');
        const close = el.querySelector('.leaflet-popup-close-button');
        close?.setAttribute('aria-label', '关闭弹窗');
        pin.onclick = () => {
            popup.options.autoClose = !popup.options.autoClose;
            pin.setAttribute('aria-pressed', String(!popup.options.autoClose));
            pin.textContent = popup.options.autoClose ? '固定弹窗' : '取消固定';
        };
        wireNoticeActions(el, meta, () => popup.update());
        map.on('preclick', dismiss);
    });
    layer.on('popupclose', () => {
        map.off('preclick', dismiss);
        popup.options.autoClose = true;
        content.innerHTML = buildHudPopupHtml(meta, uid, true);
    });
}
