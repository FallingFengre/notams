// ==========================================================================
// NOTAMS · Tactical Custom Bounding Box Selector for Map Image Export
// ==========================================================================

(function () {
    let selectionBox = null;
    let isSelecting = false;
    let isArmed = false;
    let startPoint = null;
    let customBounds = null;
    let customPixelBounds = null;

    function init() {
        const rangeSelect = document.getElementById('exportRange');
        const selectBtn = document.getElementById('selectAreaBtn');
        if (!rangeSelect || !selectBtn) return;

        rangeSelect.addEventListener('change', function () {
            if (this.value === 'custom') {
                selectBtn.style.display = 'inline-flex';
                updateBtnState();
            } else {
                selectBtn.style.display = 'none';
                cancelSelectionMode();
            }
        });

        selectBtn.addEventListener('click', startSelection);
        rangeSelect.dispatchEvent(new Event('change'));
    }

    function updateBtnState() {
        const selectBtn = document.getElementById('selectAreaBtn');
        if (!selectBtn) return;
        if (customPixelBounds) {
            selectBtn.textContent = '重选框区';
            selectBtn.classList.add('selecting');
        } else {
            selectBtn.textContent = '框选区域';
            selectBtn.classList.remove('selecting');
        }
    }

    function enableMapInteraction() {
        if (!map) return;
        map.dragging.enable();
        map.touchZoom.enable();
        map.doubleClickZoom.enable();
        map.scrollWheelZoom.enable();
        map.boxZoom.enable();
        map.keyboard.enable();
    }

    function disableMapInteraction() {
        if (!map) return;
        map.dragging.disable();
        map.touchZoom.disable();
        map.doubleClickZoom.disable();
        map.scrollWheelZoom.disable();
        map.boxZoom.disable();
        map.keyboard.disable();
    }

    function getActiveCanvasContainer() {
        if (window.GlobeView && window.GlobeView.isActive()) {
            return document.getElementById('globeViewport') || document.getElementById('allmap');
        }
        return document.getElementById('allmap');
    }

    function startSelection() {
        const mapContainer = getActiveCanvasContainer();
        if (!mapContainer) return;
        isArmed = true;
        mapContainer.style.cursor = 'crosshair';
        disableMapInteraction();

        mapContainer.addEventListener('mousedown', onMouseDown);
        mapContainer.addEventListener('touchstart', onTouchStart, { passive: true });
        showNotification('请在视图上按住鼠标拖拽框选导出区域（按 Esc 取消）', 'info');
    }

    function cancelSelectionMode() {
        isArmed = false;
        isSelecting = false;
        for (const id of ['allmap', 'globeViewport']) {
            const el = document.getElementById(id);
            if (!el) continue;
            el.style.cursor = '';
            el.removeEventListener('mousedown', onMouseDown);
            el.removeEventListener('touchstart', onTouchStart);
            el.removeEventListener('mousemove', onMouseMove);
            el.removeEventListener('mouseup', onMouseUp);
            el.removeEventListener('touchmove', onTouchMove);
            el.removeEventListener('touchend', onTouchEnd);
        }
        removeSelectionBox();
        enableMapInteraction();
    }

    function onMouseDown(e) {
        if (isSelecting || !isArmed) return;
        isSelecting = true;
        startPoint = { x: e.clientX, y: e.clientY };
        removeSelectionBox();
        createSelectionBox(startPoint.x, startPoint.y);

        const mapContainer = getActiveCanvasContainer();
        mapContainer.addEventListener('mousemove', onMouseMove);
        mapContainer.addEventListener('mouseup', onMouseUp);
    }

    function onTouchStart(e) {
        if (isSelecting || !isArmed || !e.touches.length) return;
        const t = e.touches[0];
        isSelecting = true;
        startPoint = { x: t.clientX, y: t.clientY };
        removeSelectionBox();
        createSelectionBox(startPoint.x, startPoint.y);

        const mapContainer = getActiveCanvasContainer();
        mapContainer.addEventListener('touchmove', onTouchMove, { passive: false });
        mapContainer.addEventListener('touchend', onTouchEnd);
    }

    function onMouseMove(e) {
        if (!isSelecting || !selectionBox) return;
        updateSelectionBox(e.clientX, e.clientY);
    }

    function onTouchMove(e) {
        if (!isSelecting || !selectionBox || !e.touches.length) return;
        const t = e.touches[0];
        updateSelectionBox(t.clientX, t.clientY);
        if (e.cancelable) e.preventDefault();
    }

    function onMouseUp(e) {
        if (!isSelecting) return;
        finishSelection(e.clientX, e.clientY);
    }

    function onTouchEnd(e) {
        if (!isSelecting || !e.changedTouches.length) return;
        const t = e.changedTouches[0];
        finishSelection(t.clientX, t.clientY);
    }

    function createSelectionBox(x, y) {
        selectionBox = document.createElement('div');
        selectionBox.className = 'custom-selection-box';
        selectionBox.style.left = `${x}px`;
        selectionBox.style.top = `${y}px`;
        selectionBox.style.width = '0px';
        selectionBox.style.height = '0px';
        document.body.appendChild(selectionBox);
    }

    function updateSelectionBox(x, y) {
        const w = Math.abs(x - startPoint.x);
        const h = Math.abs(y - startPoint.y);
        selectionBox.style.left = `${Math.min(x, startPoint.x)}px`;
        selectionBox.style.top = `${Math.min(y, startPoint.y)}px`;
        selectionBox.style.width = `${w}px`;
        selectionBox.style.height = `${h}px`;
    }

    function finishSelection(x, y) {
        const mapContainer = getActiveCanvasContainer();
        const width = Math.abs(x - startPoint.x);
        const height = Math.abs(y - startPoint.y);
        const left = Math.min(x, startPoint.x);
        const top = Math.min(y, startPoint.y);

        cancelSelectionMode();

        if (width < 16 || height < 16) {
            showNotification('框选范围过小，请重新拖拽选择', 'warning');
            return;
        }

        const rect = mapContainer.getBoundingClientRect();
        const cLeft = left - rect.left;
        const cTop = top - rect.top;

        customPixelBounds = {
            minX: cLeft,
            minY: cTop,
            maxX: cLeft + width,
            maxY: cTop + height,
            width,
            height,
        };

        if (map && !(window.GlobeView && window.GlobeView.isActive())) {
            const p1 = map.containerPointToLatLng([cLeft, cTop]);
            const p2 = map.containerPointToLatLng([cLeft + width, cTop + height]);
            customBounds = L.latLngBounds(p1, p2);
        } else {
            customBounds = null;
        }
        updateBtnState();
        showNotification(`已锁定导出选区 (${Math.round(width)}×${Math.round(height)} px)`, 'success');
    }

    function removeSelectionBox() {
        if (selectionBox) {
            selectionBox.remove();
            selectionBox = null;
        }
    }

    window.getCustomBounds = () => customBounds;
    window.getCustomPixelBounds = () => customPixelBounds;
    window.isCustomSelecting = () => isArmed || isSelecting;
    window.cancelCustomSelection = cancelSelectionMode;
    window.resetCustomSelection = function () {
        customBounds = null;
        customPixelBounds = null;
        cancelSelectionMode();
        updateBtnState();
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
