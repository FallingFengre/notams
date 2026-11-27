// Glassmorphic Toast Notifications & Non-Blocking Inline Confirmation
// Zero native alert() / confirm() usage across the entire application.

function showNotification(message, type = 'info', customDuration = null) {
    const container = document.getElementById('toastContainer') || document.body;

    // Limit concurrent stacked toasts to 4
    const existing = container.querySelectorAll('.hud-toast');
    if (existing.length >= 4) {
        existing[0].remove();
    }

    const normalizedType = ['success', 'warning', 'error', 'info'].includes(type) ? type : 'info';
    const toast = document.createElement('div');
    toast.className = `hud-toast toast-${normalizedType}`;

    const dot = document.createElement('span');
    dot.className = 'hud-toast-dot';

    const textSpan = document.createElement('span');
    textSpan.textContent = String(message || '');

    toast.appendChild(dot);
    toast.appendChild(textSpan);
    container.appendChild(toast);

    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    const duration = customDuration || (normalizedType === 'error' ? 4200 : normalizedType === 'success' ? 3000 : 2400);
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => {
            if (toast.parentNode) toast.remove();
        }, 220);
    }, duration);
}

/**
 * Non-blocking two-step inline confirmation for destructive actions (e.g. Clear All).
 * First click arms the button with a glowing warning state; second click within timeout executes.
 */
function triggerInlineConfirm(btnEl, onConfirm, confirmLabel = '确认执行？', timeoutMs = 3200) {
    if (!btnEl) {
        if (typeof onConfirm === 'function') onConfirm();
        return;
    }

    if (btnEl.dataset.confirmArmed === '1') {
        clearTimeout(Number(btnEl.dataset.confirmTimer || 0));
        btnEl.dataset.confirmArmed = '0';
        btnEl.classList.remove('confirm-armed');
        if (btnEl.dataset.originalLabel) {
            btnEl.textContent = btnEl.dataset.originalLabel;
        }
        if (typeof onConfirm === 'function') onConfirm();
        return;
    }

    btnEl.dataset.originalLabel = btnEl.textContent;
    btnEl.dataset.confirmArmed = '1';
    btnEl.classList.add('confirm-armed');
    btnEl.textContent = confirmLabel;

    const timerId = setTimeout(() => {
        if (btnEl.dataset.confirmArmed === '1') {
            btnEl.dataset.confirmArmed = '0';
            btnEl.classList.remove('confirm-armed');
            if (btnEl.dataset.originalLabel) {
                btnEl.textContent = btnEl.dataset.originalLabel;
            }
        }
    }, timeoutMs);

    btnEl.dataset.confirmTimer = String(timerId);
}
