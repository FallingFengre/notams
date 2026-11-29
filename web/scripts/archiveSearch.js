// ==========================================================================
// NOTAMS · Embedded Historical Archive Tab, Quick Dates & FIR Boundary Preview
// ==========================================================================

var archiveDict = null;
var polygonArchive = [];
var archiveGroupColors = {};
var customArchiveGroupColors = {};
var archiveVisibleState = {};
var currentRegionOverlay = null;
var regionOverlayTimer = null;

const ICAO_REGIONS = {
    internal: {
        name: '中国内陆及近海情报区',
        bounds: [[45, 96], [45, 134], [18, 134], [18, 96]],
        center: [33.5, 110.5],
        showPoly: false,
    },
    ZJSA: {
        name: 'ZJSA · 三亚飞行情报区',
        bounds: [[20.5, 107.5], [20.5, 117.5], [16.75, 114.0], [10.5, 114.0], [14.5, 112.0], [17.44, 108.7]],
        center: [17.2, 112.0],
        showPoly: true,
    },
    RPHI: {
        name: 'RPHI · 马尼拉飞行情报区',
        bounds: [[21.031, 117.539], [16.75, 113.979], [10.475, 113.979], [4.071, 119.956], [4.071, 132.48], [6.914, 130.019], [20.949, 130.019]],
        center: [13.5, 122.6],
        showPoly: true,
    },
    VVTS: {
        name: 'VVTS · 胡志明飞行情报区',
        bounds: [[17.443, 108.706], [14.486, 112.002], [14.486, 114.001], [10.518, 113.979], [7.001, 108.003], [8.829, 102.532]],
        center: [11.9, 109.8],
        showPoly: true,
    },
    RJJJ: {
        name: 'RJJJ · 福冈飞行情报区',
        bounds: [[20.99, 121.458], [23.552, 124.007], [29.982, 124.051], [29.982, 125.326], [42.995, 146.815], [27.009, 154.989], [21.032, 154.989]],
        center: [26.5, 134.0],
        showPoly: true,
    },
    KZAK: {
        name: 'KZAK · 奥克兰洋区 (西太平洋)',
        bounds: [[21.032, 154.989], [3.76, 179.96], [3.585, 133.105], [7.433, 129.941], [21.028, 130.029]],
        center: [13.4, 148.0],
        showPoly: true,
    },
    VCCF: {
        name: 'VCCF · 科伦坡飞行情报区',
        bounds: [[6.037, 78.086], [-1.862, 78.086], [-2.037, 91.885], [6.037, 91.973], [10.126, 81.777]],
        center: [3.5, 84.7],
        showPoly: true,
    },
};

function toggleArchiveSidebar() {
    switchInspectorTab('archive');
}

(function initArchiveTab() {
    const btnSearch = document.getElementById('btnSearchArchive');
    const btnClear = document.getElementById('btnClearArchive');
    const btnSelectDate = document.getElementById('btnSelectDate');
    const selectedDateText = document.getElementById('selectedDateText');
    const calendarPopup = document.getElementById('calendarPopup');
    const yearSelect = document.getElementById('archiveYear');
    const monthSelect = document.getElementById('archiveMonth');
    const calendarGrid = document.getElementById('calendarGrid');
    const regionSelect = document.getElementById('archiveRegion');

    if (!btnSearch || !yearSelect || !monthSelect || !calendarGrid) return;

    let selectedYear = null;
    let selectedMonth = null;
    let selectedDay = null;

    const currentYear = new Date().getFullYear();
    for (let y = currentYear; y >= currentYear - 18; y--) {
        const opt = document.createElement('option');
        opt.value = String(y);
        opt.textContent = `${y}年`;
        yearSelect.appendChild(opt);
    }

    function applyDateOffset(daysAgo) {
        const dt = new Date();
        dt.setDate(dt.getDate() - daysAgo);
        selectedYear = dt.getFullYear();
        selectedMonth = dt.getMonth() + 1;
        selectedDay = dt.getDate();
        yearSelect.value = String(selectedYear);
        monthSelect.value = String(selectedMonth);
        renderCalendar();
        updateDateLabel();
    }

    function updateDateLabel() {
        if (selectedYear && selectedMonth && selectedDay && selectedDateText) {
            const m = String(selectedMonth).padStart(2, '0');
            const d = String(selectedDay).padStart(2, '0');
            selectedDateText.textContent = `${selectedYear}-${m}-${d}`;
        }
    }

    function renderCalendar() {
        const year = parseInt(yearSelect.value, 10);
        const month = parseInt(monthSelect.value, 10);
        calendarGrid.innerHTML = '';

        ['日', '一', '二', '三', '四', '五', '六'].forEach(w => {
            const el = document.createElement('div');
            el.className = 'calendar-weekday';
            el.textContent = w;
            calendarGrid.appendChild(el);
        });

        const firstDay = new Date(year, month - 1, 1).getDay();
        const daysInMonth = new Date(year, month, 0).getDate();
        const today = new Date();
        const isCurrentMonth = today.getFullYear() === year && today.getMonth() + 1 === month;

        for (let i = 0; i < firstDay; i++) {
            const empty = document.createElement('div');
            empty.className = 'calendar-day empty';
            calendarGrid.appendChild(empty);
        }

        for (let day = 1; day <= daysInMonth; day++) {
            const dayEl = document.createElement('div');
            dayEl.className = 'calendar-day';
            dayEl.textContent = String(day);
            if (isCurrentMonth && day === today.getDate()) {
                dayEl.classList.add('today');
            }
            if (selectedYear === year && selectedMonth === month && selectedDay === day) {
                dayEl.classList.add('selected');
            }
            dayEl.addEventListener('click', () => {
                selectedYear = year;
                selectedMonth = month;
                selectedDay = day;
                document.querySelectorAll('[data-archive-offset]').forEach(p => p.classList.remove('active'));
                renderCalendar();
                updateDateLabel();
                calendarPopup.classList.remove('show');
                btnSelectDate.classList.remove('open');
            });
            calendarGrid.appendChild(dayEl);
        }
    }

    document.querySelectorAll('[data-archive-offset]').forEach(pill => {
        pill.addEventListener('click', () => {
            const offset = parseInt(pill.dataset.archiveOffset, 10) || 1;
            document.querySelectorAll('[data-archive-offset]').forEach(p => p.classList.toggle('active', p === pill));
            applyDateOffset(offset);
        });
    });

    btnSelectDate.addEventListener('click', e => {
        e.stopPropagation();
        calendarPopup.classList.toggle('show');
        btnSelectDate.classList.toggle('open');
    });

    document.addEventListener('click', e => {
        if (calendarPopup && !calendarPopup.contains(e.target) && e.target !== btnSelectDate && !btnSelectDate.contains(e.target)) {
            calendarPopup.classList.remove('show');
            btnSelectDate.classList.remove('open');
        }
    });

    yearSelect.addEventListener('change', renderCalendar);
    monthSelect.addEventListener('change', renderCalendar);

    regionSelect?.addEventListener('change', () => {
        showRegionOnMap(regionSelect.value);
    });

    btnSearch.addEventListener('click', async () => {
        if (runtimeState && runtimeState.lightweightBundle) {
            syncArchiveRuntimeState();
            showNotification('当前轻量桌面版免装 300MB 浏览器内核；全球实时与待生效航警已在「实时态势」全量覆盖', 'info', 3400);
            return;
        }
        if (!selectedYear || !selectedMonth || !selectedDay) {
            showNotification('请先选择检索基准日期', 'warning');
            return;
        }
        const dateStr = `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-${String(selectedDay).padStart(2, '0')}`;
        await searchArchiveNotams(dateStr, regionSelect.value);
    });

    btnClear?.addEventListener('click', () => {
        if (!archiveDict || !archiveDict.NUM) {
            showNotification('当前没有已加载的历史归档航警', 'info');
            return;
        }
        triggerInlineConfirm(btnClear, () => {
            clearArchiveNotams();
            showNotification('已清除历史归档落区', 'success');
        }, '确认清除？');
    });

    applyDateOffset(1);
})();

async function searchArchiveNotams(date, region) {
    const btnSearch = document.getElementById('btnSearchArchive');
    const progWrap = document.getElementById('archiveProgressWrap');
    const progText = document.getElementById('archiveProgressText');

    btnSearch.disabled = true;
    if (progWrap) progWrap.style.display = 'flex';
    if (progText) progText.textContent = `正在检索 ${date} · ${region} 历史航警...`;

    const pollId = setInterval(async () => {
        try {
            const resp = await fetch('/logs');
            if (!resp.ok) return;
            const logs = await resp.json();
            for (let i = logs.length - 1; i >= 0; i--) {
                const msg = logs[i]?.message || '';
                if (msg.includes('[进度]')) {
                    const clean = msg.replace('[进度]', '').trim();
                    if (clean && progText) progText.textContent = clean;
                    break;
                }
            }
        } catch (_e) {
            // ignore
        }
    }, 550);

    try {
        const resp = await fetch('/fetch_archive', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date, region }),
        });

        const data = await resp.json();

        if (!resp.ok) {
            if (data && data.archive_unavailable_lightweight) {
                runtimeState.lightweightBundle = true;
                runtimeState.archiveAvailable = false;
                syncArchiveRuntimeState();
                showNotification('轻量桌面版采用纯 HTTP 实时引擎，历史归档可在源码环境启用', 'info', 3200);
                return;
            }
            if (data && data.kernel_missing) {
                runtimeState.camoufoxReady = false;
                renderArchiveKernelMissingHint();
                showNotification('首次检索历史归档需先初始化 Camoufox 浏览器内核', 'warning');
                return;
            }
            throw new Error(data.error || `HTTP ${resp.status}`);
        }

        clearArchiveNotams(true);
        archiveDict = data;
        assignArchiveGroupColors(data.CLASSIFY || {}, false);
        drawAllArchiveNotams();
        renderArchiveList();
        if (typeof updateStatSummary === 'function') updateStatSummary();

        if (!data.NUM) {
            showNotification(`未在 ${date} 附近检索到相关落区航警`, 'info');
        } else {
            showNotification(`历史检索完成：共加载 ${data.NUM} 片历史落区`, 'success');
            const validPolys = polygonArchive.filter(Boolean);
            if (validPolys.length > 0) {
                map.flyToBounds(L.featureGroup(validPolys).getBounds(), { padding: [70, 70], maxZoom: 6, duration: 0.75 });
            }
        }
    } catch (err) {
        console.error('历史航警检索异常:', err);
        showNotification(`历史检索失败：${err.message}`, 'error');
    } finally {
        clearInterval(pollId);
        btnSearch.disabled = false;
        if (progWrap) progWrap.style.display = 'none';
    }
}

async function triggerArchiveKernelSetup() {
    if (runtimeState.camoufoxInstalling) return;
    try {
        runtimeState.camoufoxInstalling = true;
        renderArchiveKernelMissingHint();
        showNotification('已在后台启动归档浏览器内核下载，可在终端日志查看进度', 'info');

        const resp = await fetch('/api/setup_browser', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: false }),
        });
        const data = await resp.json();
        if (data.status === 'ready') {
            runtimeState.camoufoxInstalling = false;
            runtimeState.camoufoxReady = true;
            syncArchiveRuntimeState();
            showNotification('归档浏览器内核已就绪，现在可按日期检索历史航警', 'success');
            return;
        }
        const pollId = setInterval(async () => {
            const st = await checkRuntimeStatus();
            if (!st || !st.camoufox) return;
            if (!st.camoufox.installing) {
                clearInterval(pollId);
                runtimeState.camoufoxInstalling = false;
                runtimeState.camoufoxReady = Boolean(st.camoufox.ready);
                syncArchiveRuntimeState();
                if (st.camoufox.ready) {
                    showNotification('归档浏览器内核初始化完成！', 'success');
                } else {
                    renderArchiveKernelMissingHint();
                    showNotification(`归档内核下载失败：${st.camoufox.error || '请检查网络连接'}`, 'error');
                }
            }
        }, 1500);
    } catch (err) {
        runtimeState.camoufoxInstalling = false;
        renderArchiveKernelMissingHint();
        showNotification(`启动归档内核下载失败：${err.message}`, 'error');
    }
}

function renderArchiveLightweightHint() {
    const container = document.getElementById('archiveListContainer');
    const btnSearch = document.getElementById('btnSearchArchive');
    if (btnSearch) {
        btnSearch.classList.add('is-muted-lightweight');
        btnSearch.title = '当前为免浏览器内核的纯 HTTP 轻量包；点击查看源码归档扩展说明';
    }
    if (!container || (archiveDict && archiveDict.NUM > 0)) return;
    container.innerHTML = `
        <div class="archive-lightweight-card">
            <div class="archive-lw-badge mono-num">PURE HTTP · ZERO BROWSER KERNEL</div>
            <div class="archive-lw-title">轻量桌面版 · 纯 HTTP 实时引擎模式</div>
            <p class="archive-lw-desc">
                当前轻量版采用 <b>DAIP + 中国海事局 MSA</b> 纯 HTTP 直连架构，免去约 300MB 无头浏览器内核依赖。
                全球重点 FIR 当前生效与未来待发航警已在<b>「实时态势」</b>全量覆盖；已有历史报文原文也可直接粘贴至<b>「手动绘区」</b>秒级还原。
            </p>
            <div class="archive-lw-code-box">
                <div class="archive-lw-code-label">如需按日期回溯已过期的 FAA 历史归档，可在源码环境安装可选扩展：</div>
                <code class="mono-num">pip install ".[archive]" &amp;&amp; python -m camoufox fetch</code>
            </div>
            <div class="archive-lw-actions">
                <button type="button" class="hud-btn hud-btn-secondary hud-btn-xs" onclick="switchInspectorTab('live')">查看实时态势</button>
                <button type="button" class="hud-btn hud-btn-ghost hud-btn-xs" onclick="switchInspectorTab('manual')">去手动绘区解析报文 →</button>
            </div>
        </div>
    `;
}

function renderArchiveKernelMissingHint() {
    const container = document.getElementById('archiveListContainer');
    if (!container) return;
    if (runtimeState && runtimeState.lightweightBundle) {
        renderArchiveLightweightHint();
        return;
    }
    const installing = Boolean(runtimeState && runtimeState.camoufoxInstalling);
    container.innerHTML = `
        <div class="empty-state">
            <div class="empty-state-title">${installing ? '正在后台初始化 Camoufox 归档内核...' : '历史归档扩展未初始化内核'}</div>
            <div class="empty-state-sub">FAA 已过期历史归档需通过无头浏览器会话查询（实时态势不受影响）</div>
            <div style="margin-top:10px;">
                <button type="button" class="hud-btn hud-btn-secondary hud-btn-xs" ${installing ? 'disabled' : ''} onclick="triggerArchiveKernelSetup()">
                    ${installing ? '正在下载内核...' : '一键初始化归档内核'}
                </button>
            </div>
        </div>
    `;
}

function syncArchiveRuntimeState() {
    const btnSearch = document.getElementById('btnSearchArchive');
    if (runtimeState && runtimeState.lightweightBundle) {
        renderArchiveLightweightHint();
        return;
    }
    if (btnSearch) {
        btnSearch.classList.remove('is-muted-lightweight');
        btnSearch.title = '';
    }
    if (!archiveDict || !archiveDict.NUM) {
        const container = document.getElementById('archiveListContainer');
        if (container && container.querySelector('.archive-lightweight-card')) {
            container.innerHTML = `
                <div class="empty-state">
                    <div class="empty-state-title">尚未加载历史航警</div>
                    <div class="empty-state-sub">选择上方日期与情报区，回溯已归档火箭残骸落区</div>
                </div>
            `;
        }
    }
}

function assignArchiveGroupColors(classify, preserveCustom = false) {
    const next = {};
    Object.keys(classify || {}).forEach(k => {
        if (preserveCustom && customArchiveGroupColors[k]) {
            next[k] = customArchiveGroupColors[k];
        } else {
            next[k] = randomColor();
        }
    });
    archiveGroupColors = next;
}

function getColorForArchiveCode(code) {
    if (!archiveDict || !archiveDict.CLASSIFY) return '#a78bfa';
    for (const [grp, codes] of Object.entries(archiveDict.CLASSIFY)) {
        if (codes.includes(code)) return archiveGroupColors[grp] || '#a78bfa';
    }
    return '#a78bfa';
}

function findArchiveClusterForCode(code) {
    if (!archiveDict || !archiveDict.CLASSIFY) return '';
    for (const [grp, codes] of Object.entries(archiveDict.CLASSIFY)) {
        if (codes.includes(code)) return grp;
    }
    return '';
}

function drawAllArchiveNotams() {
    polygonArchive.forEach(p => p && map.hasLayer(p) && map.removeLayer(p));
    polygonArchive = [];
    if (!archiveDict || !archiveDict.NUM) {
        rebuildTrajectoryGuides();
        return;
    }

    for (let i = 0; i < archiveDict.NUM; i++) {
        const code = archiveDict.CODE[i];
        const coords = archiveDict.COORDINATES[i];
        const geometry = archiveDict.GEOMETRY?.[i] || null;
        const timeStr = archiveDict.TIME[i] || '';
        const alt = archiveDict.ALTITUDE?.[i] || '0';
        const raw = archiveDict.RAWMESSAGE?.[i] || '';
        const col = normalizeHex6(getColorForArchiveCode(code));
        const desc = AeroGeo.describeGeometry(geometry, coords);
        if (!desc.latlngs || desc.latlngs.length < 3) continue;

        const meta = {
            index: i,
            code,
            coordinates: coords,
            geometry,
            geometryType: desc.geometryType,
            center: desc.center || null,
            radiusMeters: desc.radiusMeters || 0,
            envelopeLabel: desc.envelopeLabel,
            shapeBadge: desc.shapeBadge,
            time: timeStr,
            altitude: alt,
            rawMessage: raw,
            source: 'ARCHIVE',
            isArchive: true,
            fir: AeroGeo.extractFir(raw, code),
            clusterId: findArchiveClusterForCode(code),
            color: col,
            latlngs: desc.latlngs,
            areaKm2: desc.areaKm2,
            lengthKm: desc.lengthKm,
            widthKm: desc.widthKm,
            centroid: desc.centroid,
            vertexCount: desc.vertexCount,
        };

        const poly = createTacticalLayer(geometry, coords, meta, `arch-${i}`);
        if (!poly) continue;
        poly.on('mouseover', () => hoverHighlightArchiveNotam(i));
        poly.on('mouseout', () => hoverUnhighlightArchiveNotam(i));

        if (archiveVisibleState[i] === false) {
            map.removeLayer(poly);
        } else {
            archiveVisibleState[i] = true;
        }
        polygonArchive[i] = poly;
    }
    rebuildTrajectoryGuides();
}

function renderArchiveList() {
    const container = document.getElementById('archiveListContainer');
    const badge = document.getElementById('badgeArchiveCount');
    const count = archiveDict ? archiveDict.NUM || 0 : 0;
    if (badge) badge.textContent = String(count);
    if (!container) return;

    if (!archiveDict || count === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-title">未检索到历史航警落区</div>
                <div class="empty-state-sub">可尝试调整上方日期或切换至其他飞行情报区</div>
            </div>
        `;
        return;
    }

    const codeToIdx = {};
    archiveDict.CODE.forEach((c, i) => { codeToIdx[c] = i; });
    let classify = archiveDict.CLASSIFY || {};
    if (Object.keys(classify).length === 0) {
        classify = {};
        archiveDict.CODE.forEach((c, i) => { classify[`ac${i + 1}`] = [c]; });
    }

    let html = `
        <div class="filter-bar-row" style="margin-bottom:2px;">
            <span class="field-hint mono-num">共 ${Object.keys(classify).length} 组 · ${count} 片归档落区</span>
            <div class="batch-eye-group">
                <button type="button" class="mini-action-btn" onclick="showAllArchiveNotams()">全显</button>
                <button type="button" class="mini-action-btn" onclick="hideAllArchiveNotams()">全隐</button>
            </div>
        </div>
    `;

    for (const [grpKey, codes] of Object.entries(classify)) {
        const col = normalizeHex6(archiveGroupColors[grpKey] || '#a78bfa');
        const zones = codes
            .map(c => codeToIdx[c])
            .filter(idx => idx !== undefined)
            .map(idx => {
                const poly = polygonArchive[idx];
                const meta = poly?._hudMeta;
                return {
                    idx,
                    code: archiveDict.CODE[idx],
                    timeStr: archiveDict.TIME[idx] || '',
                    altitude: archiveDict.ALTITUDE?.[idx] || '0',
                    fir: meta?.fir || '',
                    areaKm2: meta?.areaKm2 || 0,
                    lengthKm: meta?.lengthKm || 0,
                    widthKm: meta?.widthKm || 0,
                    envelopeLabel: meta?.envelopeLabel || `${meta?.lengthKm || 0}×${meta?.widthKm || 0}km`,
                    centroid: meta?.centroid || null,
                    visible: archiveVisibleState[idx] !== false,
                };
            });
        if (!zones.length) continue;

        const headline = AeroGeo.inferClusterHeadline(
            zones.map(z => z.centroid).filter(Boolean),
            zones.length,
            zones.find(z => z.fir)?.fir || ''
        );
        const windows = AeroGeo.parseUtcWindows(zones[0].timeStr);
        const winText = windows[0] ? `${windows[0].bjtCompact}` : zones[0].timeStr;

        const rowsHtml = zones
            .map(z => {
                const altShort = !z.altitude || z.altitude === '0' ? '0 ~ INF m' : z.altitude.replace('米', 'm');
                return `
                <div class="zone-row ${z.visible ? '' : 'is-hidden'}" data-arch-idx="${z.idx}"
                    onmouseenter="hoverHighlightArchiveNotam(${z.idx})"
                    onmouseleave="hoverUnhighlightArchiveNotam(${z.idx})"
                    onclick="locateToArchiveNotam(${z.idx}, true)">
                    <div class="zone-main">
                        <div class="zone-top-line">
                            <span class="zone-code mono-num">${escapeHtmlSafe(z.code)}</span>
                            <span class="src-pill src-archive">历史归档</span>
                            ${z.fir ? `<span class="fir-tag mono-num">${escapeHtmlSafe(z.fir)}</span>` : ''}
                        </div>
                        <div class="zone-metrics-line mono-num">
                            <span>${escapeHtmlSafe(altShort)}</span>
                            <span class="metric-sep">·</span>
                            <span>${AeroGeo.formatArea(z.areaKm2)}</span>
                            <span class="metric-sep">·</span>
                            <span>${escapeHtmlSafe(z.envelopeLabel)}</span>
                        </div>
                    </div>
                    <div class="zone-actions">
                        <button type="button" class="row-icon-btn" title="复制原始航警" onclick="event.stopPropagation(); copyArchiveRaw(${z.idx})">
                            ${renderZoneActionSvg('copy')}
                        </button>
                        <button type="button" class="row-icon-btn" title="${z.visible ? '隐藏' : '显示'}" onclick="event.stopPropagation(); toggleArchiveVisibility(${z.idx})">
                            ${renderZoneActionSvg('eye', z.visible)}
                        </button>
                    </div>
                </div>`;
            })
            .join('');

        html += `
            <article class="cluster-card" style="--cluster-color:${col};">
                <div class="cluster-header" onclick="locateToArchiveNotam(${zones[0].idx}, false)">
                    <div class="cluster-title-wrap">
                        <label class="color-dot-picker" onclick="event.stopPropagation();">
                            <input type="color" value="${col}"
                                onchange="event.stopPropagation(); changeArchiveClusterColor('${grpKey}', this.value)" />
                        </label>
                        <span class="cluster-title">${escapeHtmlSafe(headline)}</span>
                    </div>
                    <span class="win-badge win-expired mono-num">归档</span>
                </div>
                <div class="cluster-window-bar">
                    <span class="cluster-time-text mono-num">${escapeHtmlSafe(winText)}</span>
                </div>
                <div class="zone-matrix">${rowsHtml}</div>
            </article>
        `;
    }

    container.innerHTML = html;
}

function changeArchiveClusterColor(grpKey, newColor) {
    const clean = normalizeHex6(newColor);
    customArchiveGroupColors[grpKey] = clean;
    archiveGroupColors[grpKey] = clean;
    drawAllArchiveNotams();
    renderArchiveList();
}

function copyArchiveRaw(idx) {
    const raw = archiveDict?.RAWMESSAGE?.[idx] || archiveDict?.COORDINATES?.[idx] || '';
    handleCopy(raw, '历史航警报文');
}

function toggleArchiveVisibility(idx) {
    archiveVisibleState[idx] = archiveVisibleState[idx] === false;
    const poly = polygonArchive[idx];
    if (poly) {
        if (archiveVisibleState[idx]) poly.addTo(map);
        else if (map.hasLayer(poly)) map.removeLayer(poly);
    }
    rebuildTrajectoryGuides();
    renderArchiveList();
}

function hoverHighlightArchiveNotam(idx) {
    const poly = polygonArchive[idx];
    if (poly) setSinglePolyHoverStyle(poly, 'primary');
    const row = document.querySelector(`.zone-row[data-arch-idx="${idx}"]`);
    if (row) row.classList.add('is-row-hovered');
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight({ kind: 'archive', idx });
    }
}

function hoverUnhighlightArchiveNotam(idx) {
    const poly = polygonArchive[idx];
    if (poly) setSinglePolyHoverStyle(poly, 'reset');
    document.querySelectorAll('.zone-row[data-arch-idx].is-row-hovered').forEach(el => el.classList.remove('is-row-hovered'));
    if (window.GlobeView) {
        window.GlobeView.setExternalHighlight(null);
    }
}

function locateToArchiveNotam(index, openPopup = false) {
    const poly = polygonArchive[index];
    if (!poly) return;
    if (archiveVisibleState[index] === false) {
        archiveVisibleState[index] = true;
        poly.addTo(map);
        rebuildTrajectoryGuides();
        renderArchiveList();
    }
    if (window.GlobeView && window.GlobeView.isActive()) {
        window.GlobeView.diveTo2DBounds(poly.getBounds(), { padding: [80, 80], maxZoom: 7, duration: 0.65 }, () => {
            if (openPopup && map.hasLayer(poly)) poly.openPopup();
        });
        return;
    }
    map.flyToBounds(poly.getBounds(), { padding: [80, 80], maxZoom: 7, duration: 0.65 });
    if (openPopup) {
        setTimeout(() => {
            if (map.hasLayer(poly)) poly.openPopup();
        }, 680);
    }
}

function showAllArchiveNotams() {
    if (!archiveDict || !archiveDict.NUM) return;
    for (let i = 0; i < archiveDict.NUM; i++) {
        archiveVisibleState[i] = true;
        if (polygonArchive[i] && !map.hasLayer(polygonArchive[i])) polygonArchive[i].addTo(map);
    }
    rebuildTrajectoryGuides();
    renderArchiveList();
}

function hideAllArchiveNotams() {
    if (!archiveDict || !archiveDict.NUM) return;
    for (let i = 0; i < archiveDict.NUM; i++) {
        archiveVisibleState[i] = false;
        if (polygonArchive[i] && map.hasLayer(polygonArchive[i])) map.removeLayer(polygonArchive[i]);
    }
    rebuildTrajectoryGuides();
    renderArchiveList();
}

function clearArchiveNotams(silent = false) {
    polygonArchive.forEach(p => p && map.hasLayer(p) && map.removeLayer(p));
    polygonArchive = [];
    archiveVisibleState = {};
    archiveDict = null;
    rebuildTrajectoryGuides();
    const badge = document.getElementById('badgeArchiveCount');
    if (badge) badge.textContent = '0';
    if (!silent) {
        if (runtimeState && runtimeState.lightweightBundle) {
            renderArchiveLightweightHint();
        } else {
            const container = document.getElementById('archiveListContainer');
            if (container) {
                container.innerHTML = `
                    <div class="empty-state">
                        <div class="empty-state-title">尚未加载历史航警</div>
                        <div class="empty-state-sub">选择上方日期与情报区，回溯已归档火箭残骸落区</div>
                    </div>
                `;
            }
        }
    }
    if (typeof updateStatSummary === 'function') updateStatSummary();
}

function showRegionOnMap(regionCode) {
    if (regionOverlayTimer) {
        clearTimeout(regionOverlayTimer);
        regionOverlayTimer = null;
    }
    if (currentRegionOverlay) {
        if (currentRegionOverlay.poly && map.hasLayer(currentRegionOverlay.poly)) {
            map.removeLayer(currentRegionOverlay.poly);
        }
        if (currentRegionOverlay.label && map.hasLayer(currentRegionOverlay.label)) {
            map.removeLayer(currentRegionOverlay.label);
        }
        currentRegionOverlay = null;
    }

    const region = ICAO_REGIONS[regionCode];
    if (!region) return;

    const label = L.marker(region.center, {
        interactive: false,
        icon: L.divIcon({
            className: 'aero-site-marker',
            html: `<div class="fir-preview-badge">${region.name}</div>`,
            iconSize: [180, 26],
            iconAnchor: [90, 13],
        }),
    }).addTo(map);

    let poly = null;
    if (region.showPoly) {
        poly = L.polygon(region.bounds, {
            color: '#22d3ee',
            weight: 1.8,
            opacity: 0.85,
            fillColor: '#22d3ee',
            fillOpacity: 0.08,
            dashArray: '8, 5',
            interactive: false,
        }).addTo(map);
        map.flyToBounds(region.bounds, getHudFitOptions(6));
    } else {
        map.flyTo(region.center, 4, { duration: 0.65 });
    }

    currentRegionOverlay = { poly, label };
    regionOverlayTimer = setTimeout(() => {
        if (currentRegionOverlay) {
            if (currentRegionOverlay.poly && map.hasLayer(currentRegionOverlay.poly)) map.removeLayer(currentRegionOverlay.poly);
            if (currentRegionOverlay.label && map.hasLayer(currentRegionOverlay.label)) map.removeLayer(currentRegionOverlay.label);
            currentRegionOverlay = null;
        }
    }, 4500);
}
