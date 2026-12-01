// ==========================================================================
// NOTAMS · Supersampled High-DPI Tactical Map Image Exporter
// Fixes missing FontAwesome spinner & includes Live + Archive + Manual zones
// ==========================================================================

function triggerBrowserDownload(dataURL, fileName) {
    const link = document.createElement('a');
    link.download = fileName;
    link.href = dataURL;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

function collectAllVisibleDropZones() {
    const all = [];

    if (Array.isArray(polygonAuto)) {
        polygonAuto.forEach((poly, idx) => {
            if (poly && visibleState[idx] !== false && map.hasLayer(poly)) {
                all.push(poly);
            }
        });
    }

    if (typeof polygonArchive !== 'undefined' && Array.isArray(polygonArchive)) {
        polygonArchive.forEach((poly, idx) => {
            if (poly && archiveVisibleState[idx] !== false && map.hasLayer(poly)) {
                all.push(poly);
            }
        });
    }

    if (typeof manualNotams !== 'undefined' && Array.isArray(manualNotams)) {
        manualNotams.forEach(item => {
            if (item && item.polygon && manualVisibleState[item.id] !== false && map.hasLayer(item.polygon)) {
                all.push(item.polygon);
            }
        });
    }

    return all;
}

async function saveOrDownloadCanvas(outCanvas, format, quality, isGlobeMode = false) {
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const viewPrefix = isGlobeMode ? 'GLOBE_' : '';
    const fileName = `NOTAMS_${viewPrefix}${currentBasemapMode.toUpperCase()}_${stamp}.${ext}`;
    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
    const dataURL = outCanvas.toDataURL(mime, format === 'jpeg' ? 0.92 : 1.0);

    if (window.pywebview || window.__NOTAMS_NATIVE_WINDOW__) {
        try {
            const resp = await fetch('/save_image', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ default_name: fileName, data_url: dataURL }),
            });
            const res = await resp.json().catch(() => ({}));
            if (!resp.ok || res.error) {
                showNotification('保存失败：' + (res.error || 'HTTP ' + resp.status), 'error');
            } else if (res.success) {
                const clipNote = res.copied_to_clipboard ? '（已同步复制到剪贴板）' : '';
                showNotification(`态势图已保存至 ${res.filePath}${clipNote}`, 'success');
            } else if (res.fallback_download) {
                triggerBrowserDownload(dataURL, fileName);
                showNotification(`已交给系统下载：${fileName}`, 'info');
            } else {
                showNotification(res.message || '已取消保存', 'info');
            }
        } catch (_saveErr) {
            triggerBrowserDownload(dataURL, fileName);
            showNotification(`已交给系统下载：${fileName}`, 'info');
        }
    } else {
        triggerBrowserDownload(dataURL, fileName);
        showNotification(`已交给浏览器下载：${fileName}`, 'info');
    }
}

async function exportMapAsImage() {
    const exportBtn = document.getElementById('btnExportImage');
    if (!exportBtn) return;

    const originalHtml = exportBtn.innerHTML;
    const setProgress = pct => {
        exportBtn.innerHTML = `<span class="ticker-spinner"></span><span class="mono-num">正在渲染态势图 ${pct}%</span>`;
    };

    exportBtn.disabled = true;
    setProgress(0);

    try {
        const range = document.getElementById('exportRange')?.value || 'current';
        const format = document.getElementById('exportFormat')?.value || 'png';
        const quality = parseInt(document.getElementById('exportQuality')?.value || '2', 10) || 2;
        const inGlobeMode = Boolean(window.GlobeView && window.GlobeView.isActive());

        let cropBounds = null;
        if (range === 'custom') {
            const customPixelBounds = window.getCustomPixelBounds ? window.getCustomPixelBounds() : null;
            if (!customPixelBounds) {
                showNotification('请先点击「框选区域」在视图上划定导出范围', 'warning');
                exportBtn.innerHTML = originalHtml;
                exportBtn.disabled = false;
                return;
            }
            cropBounds = customPixelBounds;
        } else if (range === 'full') {
            if (inGlobeMode) {
                await window.GlobeView.fitAllVisibleZones({ immediate: true });
            } else {
                const visiblePolys = collectAllVisibleDropZones();
                if (visiblePolys.length > 0) {
                    const extent = AeroGeo.computeZoneExtent(visiblePolys.flatMap(layer => layer._hudMeta.latlngs));
                    map.fitBounds(zoneGroupBounds(extent), { padding: [36, 36], animate: false });
                    await new Promise(resolve => setTimeout(resolve, 450));
                } else {
                    showNotification('当前没有可见落区，将按当前地图视野导出', 'info');
                }
            }
        }

        if (inGlobeMode) {
            const renderedGlobe = await window.GlobeView.renderExportCanvas(quality, pct => setProgress(pct));
            let outCanvas = renderedGlobe;
            if (cropBounds) {
                const cropped = document.createElement('canvas');
                cropped.width = Math.max(1, Math.round(cropBounds.width * quality));
                cropped.height = Math.max(1, Math.round(cropBounds.height * quality));
                const cCtx = cropped.getContext('2d');
                cCtx.drawImage(
                    renderedGlobe,
                    cropBounds.minX * quality,
                    cropBounds.minY * quality,
                    cropBounds.width * quality,
                    cropBounds.height * quality,
                    0,
                    0,
                    cropped.width,
                    cropped.height
                );
                outCanvas = cropped;
            }
            if (range === 'custom' && window.resetCustomSelection) {
                window.resetCustomSelection();
            }
            exportBtn.innerHTML = originalHtml;
            exportBtn.disabled = false;
            await saveOrDownloadCanvas(outCanvas, format, quality, true);
            return;
        }

        leafletImageEnhanced(
            map,
            async (err, renderedCanvas) => {
                exportBtn.innerHTML = originalHtml;
                exportBtn.disabled = false;

                if (err || !renderedCanvas) {
                    console.error('导出态势图异常:', err);
                    showNotification(`导出失败：${err?.message || '渲染画布异常'}`, 'error');
                    return;
                }

                let outCanvas = renderedCanvas;
                if (cropBounds) {
                    const cropped = document.createElement('canvas');
                    cropped.width = Math.max(1, Math.round(cropBounds.width * quality));
                    cropped.height = Math.max(1, Math.round(cropBounds.height * quality));
                    const cCtx = cropped.getContext('2d');
                    cCtx.drawImage(
                        renderedCanvas,
                        cropBounds.minX * quality,
                        cropBounds.minY * quality,
                        cropBounds.width * quality,
                        cropBounds.height * quality,
                        0,
                        0,
                        cropped.width,
                        cropped.height
                    );
                    outCanvas = cropped;
                }

                if (range === 'custom' && window.resetCustomSelection) {
                    window.resetCustomSelection();
                }

                await saveOrDownloadCanvas(outCanvas, format, quality, false);
            },
            {
                scale: quality,
                tileFilter: typeof getActiveTileFilter === 'function' ? getActiveTileFilter() : '',
                bgColor: typeof getActiveExportBg === 'function' ? getActiveExportBg() : '#070d18',
                onProgress: pct => setProgress(pct),
            }
        );
    } catch (error) {
        console.error('导出流程错误:', error);
        showNotification(`导出异常：${error.message}`, 'error');
        exportBtn.innerHTML = originalHtml;
        exportBtn.disabled = false;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('btnExportImage')?.addEventListener('click', exportMapAsImage);
});
