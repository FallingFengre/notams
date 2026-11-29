// ==========================================================================
// NOTAMS · Live Dual Clock, Runtime Status & Pure-HTTP Non-Blocking Data Sync
// ==========================================================================

var isSyncingLive = false;
var runtimeState = {
    mode: 'source',
    lightweightBundle: false,
    archiveAvailable: true,
    camoufoxReady: false,
    camoufoxInstalling: false,
    fromCache: false,
    realtimeSources: ['DAIP', 'MSA'],
};

function setTelemetryStatus(state, labelText) {
    const dot = document.getElementById('statusDot');
    const label = document.getElementById('statusLabel');
    if (!dot || !label) return;

    dot.className = 'status-dot';
    if (state === 'live') dot.classList.add('status-live');
    else if (state === 'syncing') dot.classList.add('status-syncing');
    else if (state === 'cache') dot.classList.add('status-cache');
    else dot.classList.add('status-warn');

    label.textContent = labelText;
}

function updateStatSummary() {
    const el = document.getElementById('statSummary');
    if (!el) return;

    const clusterCount = dict && dict.CLASSIFY ? Object.keys(dict.CLASSIFY).length : 0;
    const liveZoneCount = dict ? dict.NUM || 0 : 0;
    const archiveCount = typeof archiveDict !== 'undefined' && archiveDict ? archiveDict.NUM || 0 : 0;
    const manualCount = typeof manualNotams !== 'undefined' && Array.isArray(manualNotams) ? manualNotams.length : 0;

    let extra = '';
    if (archiveCount > 0) extra += ` · +${archiveCount} 归档`;
    if (manualCount > 0) extra += ` · +${manualCount} 手绘`;

    el.textContent = `${clusterCount} 窗口 · ${liveZoneCount} 落区${extra}`;

    const totalBadge = document.getElementById('expandTotalBadge');
    if (totalBadge) {
        totalBadge.textContent = String(liveZoneCount + archiveCount + manualCount);
    }
}

// 1-second real-time dual clock (UTC Z + UTC+8 BJT) & live cluster countdown refresh
function tickTelemetryClocks() {
    const now = new Date();
    const utcH = String(now.getUTCHours()).padStart(2, '0');
    const utcM = String(now.getUTCMinutes()).padStart(2, '0');
    const utcS = String(now.getUTCSeconds()).padStart(2, '0');

    const bjt = new Date(now.getTime() + 8 * 3600 * 1000);
    const bjtH = String(bjt.getUTCHours()).padStart(2, '0');
    const bjtM = String(bjt.getUTCMinutes()).padStart(2, '0');
    const bjtS = String(bjt.getUTCSeconds()).padStart(2, '0');

    const clockUtcEl = document.getElementById('clockUtc');
    const clockBjtEl = document.getElementById('clockBjt');
    if (clockUtcEl) clockUtcEl.textContent = `${utcH}:${utcM}:${utcS}Z`;
    if (clockBjtEl) clockBjtEl.textContent = `${bjtH}:${bjtM}:${bjtS}`;

    // Refresh live countdown badges in-place without re-rendering list DOM
    const nowMs = now.getTime();
    document.querySelectorAll('.js-live-countdown[data-raw-time]').forEach(badge => {
        const rawTime = badge.dataset.rawTime || '';
        const windows = AeroGeo.parseUtcWindows(rawTime);
        const st = AeroGeo.evaluateWindowState(windows, nowMs);
        badge.textContent = st.badgeText;
        badge.className = `win-badge mono-num js-live-countdown ${st.badgeClass}`;
    });
}

setInterval(tickTelemetryClocks, 1000);
tickTelemetryClocks();

// Stream latest [进度] / [DAIP] line from /logs into top-left #syncTicker while syncing
var syncProgressTimer = null;

function startSyncTicker(initialMessage) {
    const wrap = document.getElementById('syncTicker');
    const textEl = document.getElementById('syncTickerText');
    if (wrap) wrap.style.display = 'flex';
    if (textEl && initialMessage) textEl.textContent = initialMessage;

    if (syncProgressTimer) clearInterval(syncProgressTimer);
    syncProgressTimer = setInterval(async () => {
        try {
            const resp = await fetch('/logs');
            if (!resp.ok) return;
            const logs = await resp.json();
            const hasErr = logs.some(l => l.level === 'ERROR');
            const errDot = document.getElementById('logErrorDot');
            if (errDot) errDot.style.display = hasErr ? 'inline-block' : 'none';

            for (let i = logs.length - 1; i >= 0; i--) {
                const msg = logs[i]?.message || '';
                if (msg.includes('[进度]') || msg.includes('[DAIP]') || msg.includes('[MSA]')) {
                    const clean = msg.replace('[进度]', '').trim();
                    if (clean && textEl) {
                        textEl.textContent = clean;
                    }
                    break;
                }
            }
        } catch (_e) {
            // Non-blocking
        }
    }, 600);
}

function stopSyncTicker() {
    if (syncProgressTimer) {
        clearInterval(syncProgressTimer);
        syncProgressTimer = null;
    }
    const wrap = document.getElementById('syncTicker');
    if (wrap) wrap.style.display = 'none';
}

async function checkRuntimeStatus() {
    try {
        const resp = await fetch('/api/runtime_status');
        if (!resp.ok) return null;
        const status = await resp.json();
        const cf = status.camoufox || {};
        runtimeState.mode = status.mode || 'source';
        runtimeState.lightweightBundle = Boolean(status.lightweight_bundle);
        runtimeState.archiveAvailable = Boolean(status.archive_available);
        runtimeState.camoufoxReady = Boolean(cf.ready);
        runtimeState.camoufoxInstalling = Boolean(cf.installing);
        runtimeState.realtimeSources = status.realtime_sources || ['DAIP', 'MSA'];

        if (typeof syncArchiveRuntimeState === 'function') {
            syncArchiveRuntimeState();
        }
        return status;
    } catch (_e) {
        return null;
    }
}

function clearAllPolygons() {
    polygonAuto.forEach(p => p && map.hasLayer(p) && map.removeLayer(p));
    polygonAuto = [];
    visibleState = {};
    originalPolygonStyles = {};
}

function drawAllAutoNotams() {
    clearAllPolygons();
    if (!dict || dict.NUM === 0) {
        rebuildTrajectoryGuides();
        return;
    }

    for (let i = 0; i < dict.NUM; i++) {
        const col = getColorForCode(dict.CODE[i]);
        drawNot(
            dict.COORDINATES[i],
            dict.TIME[i],
            dict.CODE[i],
            dict.ALTITUDE?.[i] || '0',
            i,
            col,
            0,
            dict.RAWMESSAGE?.[i] || '',
            dict.SOURCE?.[i] || 'DAIP',
            dict.GEOMETRY?.[i] || null
        );
        visibleState[i] = true;
    }
    rebuildTrajectoryGuides();
}

async function refetchData(force = false) {
    if (isSyncingLive) return;
    isSyncingLive = true;

    const refreshSvg = document.getElementById('refreshIconSvg');
    if (refreshSvg) refreshSvg.classList.add('spinning');

    setTelemetryStatus('syncing', 'SYNCING');
    startSyncTicker(
        force
            ? '正在强制同步 DAIP 全球飞行情报区与中国海事局实时落区...'
            : '正在直连 DAIP 与海事局加载实时航警态势...'
    );

    try {
        const url = force ? '/fetch?force=1' : '/fetch';
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();

        dict = data;
        runtimeState.fromCache = Boolean(data.FROM_CACHE);

        assignGroupColors(dict.CLASSIFY || {}, false);
        drawAllAutoNotams();
        if (typeof updateSidebar === 'function') {
            updateSidebar();
        }
        updateStatSummary();

        const hasErrors = data.ERRORS && Object.keys(data.ERRORS).length > 0 && (dict.NUM || 0) === 0;
        if (hasErrors) {
            setTelemetryStatus('warn', 'DEGRADED');
            const errDetail = Object.entries(data.ERRORS).map(([k, v]) => `${k}: ${v}`).join('; ');
            showNotification(`部分实时源连接异常 (${errDetail})`, 'warning');
        } else if (dict.FROM_CACHE) {
            setTelemetryStatus('cache', 'CACHE');
            if (force) showNotification(`态势已同步（${dict.NUM} 片落区）`, 'success');
        } else {
            setTelemetryStatus('live', 'LIVE');
            if (force) {
                showNotification(
                    `在线同步完成：${Object.keys(dict.CLASSIFY || {}).length} 个窗口 · ${dict.NUM} 片落区`,
                    'success'
                );
            }
        }
    } catch (err) {
        console.error('获取航警态势失败:', err);
        setTelemetryStatus('warn', 'OFFLINE');
        showNotification('连接实时航警源异常，离线手动绘区与测距功能仍完全可用', 'warning');
        if (typeof updateSidebar === 'function') {
            updateSidebar();
        }
    } finally {
        isSyncingLive = false;
        if (refreshSvg) refreshSvg.classList.remove('spinning');
        stopSyncTicker();
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const refreshBtn = document.getElementById('btnTopRefresh');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => refetchData(true));
    }

    checkRuntimeStatus();
    refetchData(false);
});
