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

function mapIconHtml(name) {
    return `<svg class="map-icon" aria-hidden="true"><use href="/statics/map-icons.svg#${name}"></use></svg>`;
}

function buildHudPopupHtml(meta, uid, allowPin = false) {
    const srcMeta = getSourceMeta(meta.isArchive ? 'ARCHIVE' : meta.source);
    const windows = AeroGeo.parseUtcWindows(meta.time);
    const winState = AeroGeo.evaluateWindowState(windows);

    let timeBlockHtml = '<div class="hud-time-box">未标注生效时间</div>';
    if (windows.length > 0) {
        const primary = winState.activeOrNextWin || windows[0];
        let altHtml = '';
        if (windows.length > 1) {
            const altItems = windows
                .slice(1)
                .map((w, idx) => `<div class="alternate-time-item mono-num">#${idx + 2} ${escapeHtmlSafe(w.bjtCompact)}</div>`)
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
                <div class="hud-time-main mono-num">${escapeHtmlSafe(primary.bjtCompact)}</div>
                ${altHtml}
            </div>
        `;
    } else if (meta.time && meta.time !== 'null') {
        timeBlockHtml = `<div class="hud-time-box mono-num">${escapeHtmlSafe(meta.time)}</div>`;
    }

    const isMarine = srcMeta.kind === 'marine';
    const firValue = meta.fir || (isMarine ? '' : '未知');
    const firLabel = isMarine ? '发布海事机构' : '飞航情报区';
    const envTitle = meta.geometryType === 'circle'
        ? '圆心半径'
        : meta.geometryType === 'sector'
            ? '扇形参数'
            : '范围尺度';
    const envVal = meta.envelopeLabel || `${meta.lengthKm}×${meta.widthKm}km`;
    const centerInfoHtml = meta.geometryType === 'circle' && Array.isArray(meta.center)
        ? `<div class="hud-time-utc mono-num" style="margin-top:4px;">圆心坐标：${AeroGeo.formatDecimal(meta.center[0], meta.center[1])}</div>`
        : '';

    const infoCells = [];
    if (firValue) {
        infoCells.push(`
            <div class="hud-stat-cell">
                <div class="hud-stat-label">${firLabel}</div>
                <div class="hud-stat-val mono-num">${escapeHtmlSafe(firValue)}</div>
            </div>
        `);
    }
    if (envVal && envVal !== '0×0km') {
        infoCells.push(`
            <div class="hud-stat-cell">
                <div class="hud-stat-label">${envTitle}</div>
                <div class="hud-stat-val mono-num">${escapeHtmlSafe(envVal)}</div>
            </div>
        `);
    }
    const infoGridHtml = infoCells.length > 0
        ? `<div class="hud-popup-grid hud-popup-grid-${infoCells.length}">${infoCells.join('')}</div>`
        : '';

    const copyNoun = isMarine ? '海警' : '航警';
    const headActions = `
        <div class="popup-head-actions">
            <button type="button" class="popup-icon-btn" data-copy-kind="raw" title="复制原始${copyNoun}" aria-label="复制原始${copyNoun}" ${meta.rawMessage ? '' : 'disabled'}>
                ${mapIconHtml('copy')}
            </button>
            ${allowPin ? `<button type="button" class="popup-icon-btn" data-pin title="固定弹窗" aria-label="固定弹窗" aria-pressed="false">${mapIconHtml('bookmark')}</button>` : ''}
            ${allowPin ? `<button type="button" class="popup-icon-btn popup-close-btn" data-close-popup title="关闭弹窗" aria-label="关闭弹窗">${mapIconHtml('x')}</button>` : ''}
        </div>
    `;

    return `
        <div class="hud-popup-card">
            <div class="hud-popup-head">
                <div class="hud-popup-title-group">
                    <span class="hud-popup-code mono-num">
                        <span class="hud-popup-swatch" style="background:${meta.color}; box-shadow:0 0 8px ${meta.color};"></span>
                        ${escapeHtmlSafe(meta.code)}
                    </span>
                    <span class="src-pill ${srcMeta.pillClass}">${srcMeta.label}</span>
                </div>
                ${headActions}
            </div>

            <div class="hud-popup-section">
                <div class="hud-sec-label">
                    <span>生效时间窗口</span>
                    ${srcMeta.url ? `<a href="${srcMeta.url}" target="_blank" rel="noopener">数据源 ↗</a>` : ''}
                </div>
                ${timeBlockHtml}
                ${centerInfoHtml}
                ${infoGridHtml}
            </div>

            <pre class="notam-original" hidden tabindex="0">${escapeHtmlSafe(meta.rawMessage || '')}</pre>
            <div class="hud-popup-actions">
                <button type="button" class="hud-copy-btn" data-view-raw ${meta.rawMessage ? '' : 'disabled'}>查看原始${copyNoun}</button>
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
    const srcMeta = getSourceMeta(meta.isArchive ? 'ARCHIVE' : meta.source);
    const copyNoun = srcMeta.kind === 'marine' ? '海警' : '航警';
    if (view && raw) {
        view.onclick = () => {
            raw.hidden = !raw.hidden;
            el.querySelector('.hud-popup-card').classList.toggle('viewing-original', !raw.hidden);
            view.textContent = raw.hidden ? `查看原始${copyNoun}` : '返回';
            onResize();
        };
    }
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
            onResize();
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
        closeButton: false,
        closeOnClick: false,
    });
    const popup = layer.getPopup();
    function dismiss() {
        if (popup.options.autoClose) layer.closePopup();
    }
    layer.on('popupopen', () => {
        const el = popup.getElement();
        const pin = el.querySelector('[data-pin]');
        const closeBtn = el.querySelector('[data-close-popup]');
        if (pin) {
            pin.onclick = ev => {
                ev.stopPropagation();
                popup.options.autoClose = !popup.options.autoClose;
                const pinned = !popup.options.autoClose;
                pin.setAttribute('aria-pressed', String(pinned));
                const label = pinned ? '取消固定' : '固定弹窗';
                pin.title = label;
                pin.setAttribute('aria-label', label);
            };
        }
        if (closeBtn) {
            closeBtn.onclick = ev => {
                ev.stopPropagation();
                layer.closePopup();
            };
        }
        wireNoticeActions(el, meta, () => popup.update());
        map.on('preclick', dismiss);
    });
    layer.on('popupclose', () => {
        map.off('preclick', dismiss);
        popup.options.autoClose = true;
        content.innerHTML = buildHudPopupHtml(meta, uid, true);
    });
}
