// ==========================================================================
// NOTAMS · Live Dual Clock, Runtime Kernel Manager & Non-Blocking Data Sync
// ==========================================================================

var isSyncingLive = false;
var runtimeState = {
    camoufoxReady: true,
    camoufoxInstalling: false,
    fromCache: false,
    kernelMissing: false,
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

// Stream latest [进度] line from /logs into top-left #syncTicker while syncing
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
                if (msg.includes('[进度]') || msg.includes('[FAA]') || msg.includes('[内核安装]')) {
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

function updateKernelButtonUI() {
    const btn = document.getElementById('btnInstallKernel');
    const btnText = document.getElementById('btnInstallKernelText');
    if (!btn) return;

    if (runtimeState.camoufoxInstalling) {
        btn.style.display = 'inline-flex';
        btn.disabled = true;
        if (btnText) btnText.textContent = '正在下载内核...';
    } else if (!runtimeState.camoufoxReady || runtimeState.kernelMissing) {
        btn.style.display = 'inline-flex';
        btn.disabled = false;
        if (btnText) btnText.textContent = '一键下载内核';
    } else {
        btn.style.display = 'none';
    }
}

async function checkRuntimeStatus() {
    try {
        const resp = await fetch('/api/runtime_status');
        if (!resp.ok) return null;
        const status = await resp.json();
        const cf = status.camoufox || {};
        runtimeState.camoufoxReady = Boolean(cf.ready);
        runtimeState.camoufoxInstalling = Boolean(cf.installing);
        updateKernelButtonUI();
        return status;
    } catch (_e) {
        return null;
    }
}

async function triggerKernelSetup() {
    if (runtimeState.camoufoxInstalling) return;
    try {
        runtimeState.camoufoxInstalling = true;
        updateKernelButtonUI();
        setTelemetryStatus('syncing', 'INSTALLING');
        startSyncTicker('正在通过内置 API 自动下载 Camoufox 浏览器内核...');
        showNotification('已启动后台内核下载，可继续使用地图与手动绘区', 'info');

        const resp = await fetch('/api/setup_browser', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: false }),
        });
        const data = await resp.json();

        if (data.status === 'ready') {
            runtimeState.camoufoxInstalling = false;
            runtimeState.camoufoxReady = true;
            runtimeState.kernelMissing = false;
            updateKernelButtonUI();
            stopSyncTicker();
            showNotification('Camoufox 浏览器内核已就绪，开始同步在线航警', 'success');
            refetchData(true);
            return;
        }

        const pollId = setInterval(async () => {
            const st = await checkRuntimeStatus();
            if (!st || !st.camoufox) return;
            if (!st.camoufox.installing) {
                clearInterval(pollId);
                runtimeState.camoufoxInstalling = false;
                runtimeState.camoufoxReady = Boolean(st.camoufox.ready);
                updateKernelButtonUI();
                stopSyncTicker();
                if (st.camoufox.ready) {
                    runtimeState.kernelMissing = false;
                    showNotification('Camoufox 内核安装完成！正在拉取最新航警...', 'success');
                    refetchData(true);
                } else {
                    setTelemetryStatus('warn', 'NEED KERNEL');
                    showNotification(`内核下载失败：${st.camoufox.error || '请检查网络连接'}`, 'error');
                }
            }
        }, 1500);
    } catch (err) {
        runtimeState.camoufoxInstalling = false;
        updateKernelButtonUI();
        stopSyncTicker();
        setTelemetryStatus('warn', 'NEED KERNEL');
        showNotification(`启动内核安装失败：${err.message}`, 'error');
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
            dict.SOURCE?.[i] || 'FNS_NOTAM'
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
    startSyncTicker(force ? '正在强制同步 FAA 与中国海事局实时落区...' : '正在加载航警态势数据...');

    try {
        const url = force ? '/fetch?force=1' : '/fetch';
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();

        dict = data;
        runtimeState.fromCache = Boolean(data.FROM_CACHE);
        runtimeState.kernelMissing = Boolean(data.KERNEL_MISSING);
        if (runtimeState.kernelMissing) {
            runtimeState.camoufoxReady = false;
        }
        updateKernelButtonUI();

        assignGroupColors(dict.CLASSIFY || {}, false);
        drawAllAutoNotams();
        if (typeof updateSidebar === 'function') {
            updateSidebar();
        }
        updateStatSummary();

        if (runtimeState.kernelMissing && (dict.NUM || 0) === 0) {
            setTelemetryStatus('warn', 'NEED KERNEL');
            showNotification('未检测到 Camoufox 浏览器内核，可点击左上角「一键下载内核」或使用手动绘区', 'warning');
        } else if (runtimeState.kernelMissing && dict.FROM_CACHE) {
            setTelemetryStatus('cache', 'CACHE · 无内核');
            showNotification(`已加载本地缓存（${dict.NUM} 片落区）；在线刷新需先下载内核`, 'info');
        } else if (dict.FROM_CACHE) {
            setTelemetryStatus('cache', 'CACHE');
            if (force) showNotification(`态势已同步（${dict.NUM} 片落区）`, 'success');
        } else {
            setTelemetryStatus('live', 'LIVE');
            if (force) showNotification(`在线同步完成：${Object.keys(dict.CLASSIFY || {}).length} 个窗口 · ${dict.NUM} 片落区`, 'success');
        }
    } catch (err) {
        console.error('获取航警态势失败:', err);
        setTelemetryStatus('warn', 'OFFLINE');
        showNotification('连接实时航警源异常，离线手动绘区与本地功能仍完全可用', 'warning');
        if (typeof updateSidebar === 'function') {
            updateSidebar();
        }
    } finally {
        isSyncingLive = false;
        if (refreshSvg) refreshSvg.classList.remove('spinning');
        if (!runtimeState.camoufoxInstalling) {
            stopSyncTicker();
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const refreshBtn = document.getElementById('btnTopRefresh');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => refetchData(true));
    }
    const installBtn = document.getElementById('btnInstallKernel');
    if (installBtn) {
        installBtn.addEventListener('click', triggerKernelSetup);
    }

    checkRuntimeStatus();
    refetchData(false);
});
