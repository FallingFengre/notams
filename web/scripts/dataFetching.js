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

function setTelemetryStatus(_state, _labelText) {
    // Status pill removed from top-left bar; sync progress uses #syncTicker and errors use toasts.
}

function updateStatSummary() {
    const liveZoneCount = dict ? dict.NUM || 0 : 0;
    const archiveCount = typeof archiveDict !== 'undefined' && archiveDict ? archiveDict.NUM || 0 : 0;
    const manualCount = typeof manualNotams !== 'undefined' && Array.isArray(manualNotams) ? manualNotams.length : 0;

    const totalBadge = document.getElementById('expandTotalBadge');
    if (totalBadge) {
        totalBadge.textContent = String(liveZoneCount + archiveCount + manualCount);
    }
}

// 1-second UTC+8 clock & live cluster countdown refresh
function tickTelemetryClocks() {
    const nowMs = Date.now();
    const bjt = new Date(nowMs + 8 * 3600 * 1000);
    const bjtH = String(bjt.getUTCHours()).padStart(2, '0');
    const bjtM = String(bjt.getUTCMinutes()).padStart(2, '0');
    const bjtS = String(bjt.getUTCSeconds()).padStart(2, '0');

    const clockBjtEl = document.getElementById('clockBjt');
    if (clockBjtEl) clockBjtEl.textContent = `${bjtH}:${bjtM}:${bjtS}`;

    // Refresh live countdown badges in-place without re-rendering list DOM
    document.querySelectorAll('.js-live-countdown[data-start-ms]').forEach(badge => {
        const startMs = Number(badge.dataset.startMs || 0);
        const endMs = Number(badge.dataset.endMs || 0);
        const st = AeroGeo.formatCountdown(startMs, endMs, nowMs);
        badge.textContent = st.badgeText;
        badge.className = `win-badge mono-num js-live-countdown ${st.badgeClass}`;
    });
}

setInterval(tickTelemetryClocks, 1000);
tickTelemetryClocks();

// Dynamically show/hide top-bar UTC+8 clock based on the bar's actual available width
(function initTelemetryClockFit() {
    let rafId = 0;

    function syncTelemetryClockFit() {
        rafId = 0;
        const pill = document.getElementById('telemetryPill');
        const row = pill?.querySelector('.telemetry-main-row');
        if (!pill || !row) return;

        pill.classList.remove('clock-hidden');
        const overflows = row.scrollWidth > row.clientWidth + 1;
        if (overflows) {
            pill.classList.add('clock-hidden');
        }
    }

    function scheduleFit() {
        if (rafId) return;
        rafId = requestAnimationFrame(syncTelemetryClockFit);
    }

    window.syncTelemetryClockFit = syncTelemetryClockFit;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            syncTelemetryClockFit();
            const pill = document.getElementById('telemetryPill');
            if (pill && typeof ResizeObserver === 'function') {
                new ResizeObserver(scheduleFit).observe(pill);
            }
            if (document.fonts && document.fonts.ready) {
                document.fonts.ready.then(scheduleFit).catch(() => {});
            }
        });
    } else {
        syncTelemetryClockFit();
        const pill = document.getElementById('telemetryPill');
        if (pill && typeof ResizeObserver === 'function') {
            new ResizeObserver(scheduleFit).observe(pill);
        }
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(scheduleFit).catch(() => {});
        }
    }

    window.addEventListener('resize', scheduleFit);
})();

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
}

async function refetchData(force = false) {
    if (isSyncingLive) return;
    isSyncingLive = true;

    const refreshSvg = document.getElementById('refreshIconSvg');
    if (refreshSvg) refreshSvg.classList.add('spinning');

    setTelemetryStatus('syncing', 'SYNCING');
    startSyncTicker(force ? '正在刷新航警...' : '正在加载航警...');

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

        const hasErrors = data.ERRORS && Object.keys(data.ERRORS).length > 0;
        if (hasErrors) {
            setTelemetryStatus('warn', 'DEGRADED');
            const errDetail = Object.entries(data.ERRORS).map(([k, v]) => `${k}: ${v}`).join('; ');
            showNotification(`部分数据源异常 (${errDetail})`, 'warning');
        } else if (dict.FROM_CACHE) {
            setTelemetryStatus('cache', 'CACHE');
            if (force) showNotification(`已同步 ${dict.NUM} 条航警`, 'success');
        } else {
            setTelemetryStatus('live', 'LIVE');
            if (force) {
                showNotification(`已同步 ${dict.NUM} 条航警`, 'success');
            }
        }
    } catch (err) {
        console.error('获取航警失败:', err);
        setTelemetryStatus('warn', 'OFFLINE');
        showNotification('连接数据源异常，手动绘制与测距仍可用', 'warning');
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
