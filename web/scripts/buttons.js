// ==========================================================================
// NOTAMS · Floating Command Dock, Terminal Log Console & Keyboard Shortcuts
// ==========================================================================

var logPanelExpanded = false;
var logUpdateInterval = null;
var cachedLogs = [];
var activeLogLevel = 'ALL';
var logSearchKeyword = '';
var userScrolledUp = false;

function closeAllPopovers() {
    document.querySelectorAll('.dock-popover').forEach(p => {
        p.style.display = 'none';
    });
    document.getElementById('exportButton')?.classList.remove('active');
    document.getElementById('helpButton')?.classList.remove('active');
}

function togglePopover(popoverId, triggerBtnId) {
    const pop = document.getElementById(popoverId);
    const btn = document.getElementById(triggerBtnId);
    if (!pop) return;

    const isOpen = pop.style.display !== 'none';
    closeAllPopovers();
    if (!isOpen) {
        pop.style.display = 'block';
        btn?.classList.add('active');
    }
}

function toggleLogPanel(forceState) {
    const logPanel = document.getElementById('logPanel');
    const triggerBtn = document.getElementById('btnLogDrawer');
    if (!logPanel) return;

    logPanelExpanded = typeof forceState === 'boolean' ? forceState : !logPanelExpanded;
    logPanel.classList.toggle('show', logPanelExpanded);
    triggerBtn?.classList.toggle('active', logPanelExpanded);

    if (logPanelExpanded) {
        const errDot = document.getElementById('logErrorDot');
        if (errDot) errDot.style.display = 'none';
        userScrolledUp = false;
        fetchAndRenderLogs();
        if (!logUpdateInterval) {
            logUpdateInterval = setInterval(fetchAndRenderLogs, 800);
        }
    } else if (logUpdateInterval) {
        clearInterval(logUpdateInterval);
        logUpdateInterval = null;
    }
}

function ansiToHtml(rawText) {
    const escaped = escapeHtmlSafe(rawText);
    const ansiColors = {
        '31': '#fb7185', '32': '#34d399', '33': '#fbbf24', '34': '#38bdf8',
        '35': '#c084fc', '36': '#22d3ee', '90': '#64748b', '91': '#fda4af',
        '92': '#6ee7b7', '93': '#fde68a', '94': '#7dd3fc', '96': '#67e8f9',
    };
    let openSpans = 0;
    let out = escaped.replace(/\x1b\[([0-9;]*)m/g, (_m, codes) => {
        if (!codes || codes === '0') {
            const closing = '</span>'.repeat(openSpans);
            openSpans = 0;
            return closing;
        }
        let style = '';
        codes.split(';').forEach(c => {
            if (c === '1') style += 'font-weight:700;';
            else if (ansiColors[c]) style += `color:${ansiColors[c]};`;
        });
        if (!style) return '';
        openSpans++;
        return `<span style="${style}">`;
    });
    if (openSpans > 0) out += '</span>'.repeat(openSpans);
    return out;
}

function renderFilteredLogs() {
    const logContent = document.getElementById('logContent');
    const countBadge = document.getElementById('logCountBadge');
    if (!logContent) return;

    if (countBadge) countBadge.textContent = String(cachedLogs.length);

    const kw = logSearchKeyword.trim().toLowerCase();
    const filtered = cachedLogs.filter(item => {
        if (activeLogLevel !== 'ALL' && item.level !== activeLogLevel) return false;
        if (kw && !`${item.timestamp} ${item.level} ${item.message}`.toLowerCase().includes(kw)) return false;
        return true;
    });

    if (filtered.length === 0) {
        logContent.innerHTML = `<div class="log-empty">${cachedLogs.length === 0 ? '终端就绪，暂无输出记录' : '没有匹配的日志条目'}</div>`;
        return;
    }

    logContent.innerHTML = filtered
        .map(
            item => `<div class="log-item">
                <span class="log-timestamp">[${escapeHtmlSafe(item.timestamp)}]</span>
                <span class="log-level log-level-${escapeHtmlSafe(item.level)}">${escapeHtmlSafe(item.level)}</span>
                <span class="log-message">${ansiToHtml(item.message)}</span>
            </div>`
        )
        .join('');

    if (!userScrolledUp) {
        logContent.scrollTop = logContent.scrollHeight;
    }
}

async function fetchAndRenderLogs() {
    try {
        const resp = await fetch('/logs');
        if (!resp.ok) return;
        const logs = await resp.json();
        const changed = logs.length !== cachedLogs.length;
        cachedLogs = logs;
        if (changed || logContentIsEmpty()) {
            renderFilteredLogs();
        }
    } catch (_e) {
        // Ignore transient poll errors
    }
}

function logContentIsEmpty() {
    const el = document.getElementById('logContent');
    return !el || Boolean(el.querySelector('.log-empty'));
}

async function clearLogs() {
    try {
        await fetch('/logs/clear', { method: 'POST' });
        cachedLogs = [];
        userScrolledUp = false;
        renderFilteredLogs();
        showNotification('已清空终端日志', 'info');
    } catch (_e) {
        showNotification('清空日志失败', 'error');
    }
}

document.addEventListener('DOMContentLoaded', () => {
    // Basemap 3-state switcher in Floating Command Dock
    document.querySelectorAll('.dock-seg-btn[data-basemap]').forEach(btn => {
        btn.addEventListener('click', () => setBasemapMode(btn.dataset.basemap));
    });

    // Auxiliary map layer & 3D Globe toggles
    document.getElementById('btnToggleGlobe')?.addEventListener('click', () => {
        if (window.GlobeView) window.GlobeView.toggle();
    });

    const btnSites = document.getElementById('btnToggleSites');
    btnSites?.addEventListener('click', () => {
        const next = !sitesVisible;
        setSitesVisibility(next);
        btnSites.classList.toggle('active', next);
    });

    const btnTraj = document.getElementById('btnToggleTrajectory');
    btnTraj?.addEventListener('click', () => {
        const next = !trajectoryVisible;
        setTrajectoryVisibility(next);
        btnTraj.classList.toggle('active', next);
    });

    // Popover triggers & close buttons
    document.getElementById('exportButton')?.addEventListener('click', e => {
        e.stopPropagation();
        togglePopover('exportPopover', 'exportButton');
    });

    document.getElementById('helpButton')?.addEventListener('click', e => {
        e.stopPropagation();
        togglePopover('helpPopover', 'helpButton');
    });

    document.querySelectorAll('[data-close-popover]').forEach(btn => {
        btn.addEventListener('click', () => closeAllPopovers());
    });

    document.addEventListener('click', e => {
        const expPop = document.getElementById('exportPopover');
        const hlpPop = document.getElementById('helpPopover');
        const expBtn = document.getElementById('exportButton');
        const hlpBtn = document.getElementById('helpButton');
        if (expPop && expPop.style.display !== 'none' && !expPop.contains(e.target) && !expBtn?.contains(e.target)) {
            closeAllPopovers();
        }
        if (hlpPop && hlpPop.style.display !== 'none' && !hlpPop.contains(e.target) && !hlpBtn?.contains(e.target)) {
            closeAllPopovers();
        }
    });

    // Terminal Log Drawer controls
    document.getElementById('btnLogDrawer')?.addEventListener('click', () => toggleLogPanel());
    document.getElementById('btnCloseLogs')?.addEventListener('click', () => toggleLogPanel(false));
    document.getElementById('btnClearLogs')?.addEventListener('click', clearLogs);

    document.querySelectorAll('.log-filter-pill[data-level]').forEach(pill => {
        pill.addEventListener('click', () => {
            activeLogLevel = pill.dataset.level || 'ALL';
            document.querySelectorAll('.log-filter-pill').forEach(p => p.classList.toggle('active', p === pill));
            renderFilteredLogs();
        });
    });

    const logSearch = document.getElementById('logSearchInput');
    logSearch?.addEventListener('input', () => {
        logSearchKeyword = logSearch.value;
        renderFilteredLogs();
    });

    const logContent = document.getElementById('logContent');
    logContent?.addEventListener('scroll', () => {
        const atBottom = logContent.scrollHeight - logContent.scrollTop <= logContent.clientHeight + 45;
        userScrolledUp = !atBottom;
    });

    // Global Tactical Keyboard Shortcuts
    document.addEventListener('keydown', e => {
        const tag = (e.target?.tagName || '').toUpperCase();
        const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;

        if (e.key === 'Escape') {
            if (window.isCustomSelecting && window.isCustomSelecting()) {
                window.cancelCustomSelection();
                showNotification('已取消框选区域', 'info');
                return;
            }
            if (!inEditable && window.HudRuler && window.HudRuler.handleEscape()) {
                return;
            }
            if (window.GlobeView && window.GlobeView.isActive()) {
                window.GlobeView.closePopup();
            }
            closeAllPopovers();
            if (logPanelExpanded) toggleLogPanel(false);
            if (inEditable && e.target?.blur) e.target.blur();
            return;
        }

        if (inEditable || e.metaKey || e.ctrlKey || e.altKey) return;

        if (e.key === '1') {
            setBasemapMode('dark');
            showNotification('已切换至：暗夜深空航图', 'info', 1400);
        } else if (e.key === '2') {
            setBasemapMode('light');
            showNotification('已切换至：浅色矢量底图', 'info', 1400);
        } else if (e.key === '3') {
            setBasemapMode('satellite');
            showNotification('已切换至：高清卫星影像', 'info', 1400);
        } else if (e.key === 'g' || e.key === 'G') {
            e.preventDefault();
            if (window.GlobeView) window.GlobeView.toggle();
        } else if (e.key === 'm' || e.key === 'M') {
            e.preventDefault();
            if (window.HudRuler) window.HudRuler.toggle();
        } else if (e.key === '[') {
            e.preventDefault();
            toggleInspectorDrawer();
        } else if (e.key === '/') {
            e.preventDefault();
            switchInspectorTab('live');
            const searchEl = document.getElementById('liveSearchInput');
            searchEl?.focus();
            searchEl?.select();
        } else if (e.key === 'r' || e.key === 'R') {
            e.preventDefault();
            refetchData(true);
        } else if (e.key === 'l' || e.key === 'L') {
            e.preventDefault();
            toggleLogPanel();
        } else if (e.key === '?') {
            e.preventDefault();
            togglePopover('helpPopover', 'helpButton');
        }
    });
});
