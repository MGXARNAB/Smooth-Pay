'use strict';

(() => {
    const $ = (id) => document.getElementById(id);

    const MAX_AMOUNT = 500000;
    const MIN_AMOUNT = 1;
    const QR_CDN_URL = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
    const QR_CDN_SRI = 'sha512-CNgIRecGo7nphbeZ04Sc13ka07paqdeTu0WR1IM4kNcpmBAUSHSQX0FslNhTDadL4O5SAGapGt4FodqL8My0mA==';

    const STORAGE_KEYS = {
        payId: 'smooth_pay_id',
        payeeName: 'smooth_pay_name',
        disclaimer: 'smooth_pay_disclaimer_v1',
        theme: 'smooth_pay_theme',
        accent: 'smooth_pay_accent'
    };

    const state = {
        currentPayUri: '',
        currentPayment: null,
        isRetryingCdn: false,
        lastFocusedEl: null,
        activeHistoryOverlay: null
    };

    const inrFormatter = new Intl.NumberFormat('en-IN', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2
    });

    /* ---------- Helpers ---------- */
    const haptic = (pattern = 12) => {
        try {
            if (navigator.vibrate) navigator.vibrate(pattern);
        } catch {
            // Haptics unsupported or blocked
        }
    };

    const load = (key) => {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    };

    const save = (key, value) => {
        try {
            localStorage.setItem(key, value);
        } catch {
            // Storage disabled (e.g. strict private browsing)
        }
    };

    function showToast(text) {
        const sb = $('snackbar');
        sb.textContent = text;
        sb.classList.add('show');
        clearTimeout(sb._timer);
        sb._timer = setTimeout(() => sb.classList.remove('show'), 2500);
    }

    function formatInr(num) {
        return '₹' + inrFormatter.format(num);
    }

    function formatFixedAmount(num) {
        return num.toFixed(2).replace(/\.00$/, '');
    }

    /* ---------- Validation & Payment URI Builder ---------- */
    function sanitizePayId(raw) {
        return String(raw || '').trim().replace(/\s+/g, '');
    }

    function isValidPayId(id) {
        // Supports standard & alphanumeric VPA handles (e.g. name@bank, shop@handle1)
        return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9]{2,64}$/.test(id);
    }

    function parseAmount(raw) {
        let v = String(raw ?? '').trim().replace(/₹|,/g, '');
        if (v.endsWith('.')) v = v.slice(0, -1);
        if (!/^\d+(\.\d{1,2})?$/.test(v)) return null;
        const n = Number(v);
        if (!Number.isFinite(n) || n < MIN_AMOUNT || n > MAX_AMOUNT) return null;
        return n;
    }

    /**
     * Build standard payment deep link for QR scanning.
     * Avoids URLSearchParams '+' encoding for spaces and keeps '@' intact in pa.
     */
    function buildPaymentUri({ payId, payeeName, amountFixed, note }) {
        const parts = [`pa=${payId}`];
        if (payeeName) parts.push(`pn=${encodeURIComponent(payeeName)}`);
        parts.push(`am=${amountFixed}`);
        parts.push('cu=INR');
        if (note) parts.push(`tn=${encodeURIComponent(note)}`);
        return `upi://pay?${parts.join('&')}`;
    }

    /* ---------- Field Error UI ---------- */
    function showAmountError(msg) {
        haptic([20, 40, 20]);
        $('amount-card').classList.add('error');
        $('amount').setAttribute('aria-invalid', 'true');
        $('amount-error').textContent = msg;
        $('amount-error').classList.add('show');
    }

    function clearAmountError() {
        $('amount-card').classList.remove('error');
        $('amount').removeAttribute('aria-invalid');
        $('amount-error').classList.remove('show');
    }

    function showPayIdError(msg) {
        haptic([20, 40, 20]);
        $('pay-field-box').classList.add('error');
        $('pay-id').setAttribute('aria-invalid', 'true');
        $('pay-error').textContent = msg;
        $('pay-error').classList.add('show');
    }

    function clearPayIdError() {
        $('pay-field-box').classList.remove('error');
        $('pay-id').removeAttribute('aria-invalid');
        $('pay-error').classList.remove('show');
    }

    function syncAmountClearButton() {
        const hasValue = $('amount').value.trim().length > 0;
        $('amount-clear-btn').classList.toggle('hidden', !hasValue);
    }

    /* ---------- Profile & Consent State ---------- */
    function showProfileMode(payId, payeeName) {
        $('display-pay-id').textContent = payId;
        $('display-payee-sub').textContent = payeeName || 'Saved locally on device';
        $('setup-section').classList.add('hidden');
        $('active-profile-section').classList.remove('hidden');
    }

    function editProfile() {
        haptic(10);
        closeQR(false);
        $('setup-section').classList.remove('hidden');
        $('active-profile-section').classList.add('hidden');
        $('pay-id').focus();
    }

    function syncConsentUI() {
        const accepted = $('disclaimer-accept').checked;
        const btn = $('generate-btn');
        btn.disabled = !accepted;
        btn.setAttribute('aria-disabled', String(!accepted));
        $('consent-row').classList.toggle('accepted', accepted);
        if (accepted) $('consent-row').classList.remove('invalid');
        $('footer-status').textContent = accepted
            ? '100% Local · Ready to generate'
            : 'Accept the disclaimer to continue';
    }

    /* ---------- Modal & Accessibility Management ---------- */
    function updateBackgroundInert() {
        const anyOpen =
            $('qr-screen').classList.contains('show') ||
            $('info-overlay').classList.contains('show') ||
            $('theme-overlay').classList.contains('show') ||
            $('err-screen').classList.contains('show');
        document.body.classList.toggle('modal-open', anyOpen);
        $('app-main').inert = anyOpen;
    }

    function pushOverlayHistory(name) {
        try {
            if (state.activeHistoryOverlay !== name) {
                history.pushState({ smoothPayOverlay: name }, '');
                state.activeHistoryOverlay = name;
            }
        } catch {
            // History API restricted in some sandboxed contexts
        }
    }

    function openInfoSheet(triggerEl, scrollToDisclaimers = false) {
        haptic(10);
        state.lastFocusedEl = triggerEl || document.activeElement;
        $('info-overlay').classList.add('show');
        $('info-overlay').setAttribute('aria-hidden', 'false');
        updateBackgroundInert();
        pushOverlayHistory('info');
        $('info-close').focus();

        const sheet = $('info-sheet-scroll');
        if (scrollToDisclaimers) {
            requestAnimationFrame(() => {
                $('disclaimers-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        } else if (sheet) {
            sheet.scrollTop = 0;
        }
    }

    function closeInfoSheet(fromPopState = false) {
        if (!$('info-overlay').classList.contains('show')) return;
        $('info-overlay').classList.remove('show');
        $('info-overlay').setAttribute('aria-hidden', 'true');
        updateBackgroundInert();

        if (!fromPopState && state.activeHistoryOverlay === 'info') {
            state.activeHistoryOverlay = null;
            try { history.back(); } catch { /* noop */ }
        } else if (fromPopState) {
            state.activeHistoryOverlay = null;
        }

        if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
            state.lastFocusedEl.focus();
        }
    }

    function openThemeSheet(triggerEl) {
        haptic(10);
        state.lastFocusedEl = triggerEl || document.activeElement;
        $('theme-overlay').classList.add('show');
        $('theme-overlay').setAttribute('aria-hidden', 'false');
        updateBackgroundInert();
        pushOverlayHistory('theme');
        $('theme-close').focus();
    }

    function closeThemeSheet(fromPopState = false) {
        if (!$('theme-overlay').classList.contains('show')) return;
        $('theme-overlay').classList.remove('show');
        $('theme-overlay').setAttribute('aria-hidden', 'true');
        updateBackgroundInert();

        if (!fromPopState && state.activeHistoryOverlay === 'theme') {
            state.activeHistoryOverlay = null;
            try { history.back(); } catch { /* noop */ }
        } else if (fromPopState) {
            state.activeHistoryOverlay = null;
        }

        if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
            state.lastFocusedEl.focus();
        }
    }

    function openErrorDialog() {
        state.lastFocusedEl = document.activeElement;
        $('err-screen').classList.add('show');
        $('err-screen').setAttribute('aria-hidden', 'false');
        updateBackgroundInert();
        $('err-retry-btn').focus();
    }

    function closeErrorDialog() {
        if (!$('err-screen').classList.contains('show')) return;
        $('err-screen').classList.remove('show');
        $('err-screen').setAttribute('aria-hidden', 'true');
        updateBackgroundInert();
        if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
            state.lastFocusedEl.focus();
        }
    }

    function closeQR(fromPopState = false, focusAmount = false) {
        if (!$('qr-screen').classList.contains('show')) return;
        $('qr-screen').classList.remove('show');
        $('qr-screen').setAttribute('aria-hidden', 'true');
        updateBackgroundInert();

        if (!fromPopState && state.activeHistoryOverlay === 'qr') {
            state.activeHistoryOverlay = null;
            try { history.back(); } catch { /* noop */ }
        } else if (fromPopState) {
            state.activeHistoryOverlay = null;
        }

        if (focusAmount) {
            $('amount').focus();
            $('amount').select();
        }
    }

    /* ---------- QR Generation & PNG Card Export ---------- */
    function generateQR() {
        haptic(15);

        if (!$('disclaimer-accept').checked) {
            $('consent-row').classList.add('invalid');
            showToast('Please accept the disclaimer to continue.');
            $('disclaimer-accept').focus();
            return;
        }

        if (typeof window.QRCode === 'undefined') {
            openErrorDialog();
            return;
        }

        const payId = sanitizePayId($('pay-id').value);
        const payeeName = $('payee-name').value.trim().replace(/\s+/g, ' ').slice(0, 50);
        const note = $('payment-note').value.trim().replace(/\s+/g, ' ').slice(0, 50);
        const rawAmount = $('amount').value;
        const amount = parseAmount(rawAmount);

        if (!payId || !isValidPayId(payId)) {
            $('setup-section').classList.remove('hidden');
            $('active-profile-section').classList.add('hidden');
            showPayIdError(!payId ? 'Payment ID is required.' : 'Enter a valid Payment ID (e.g. name@bank).');
            $('pay-id').focus();
            return;
        }
        clearPayIdError();

        if (amount === null) {
            const clean = rawAmount.trim().replace(/₹|,/g, '');
            const numeric = Number(clean);
            if (clean !== '' && /^\d+(\.\d*)?$/.test(clean) && numeric < MIN_AMOUNT) {
                showAmountError('Minimum amount is ₹1.');
            } else if (clean !== '' && /^\d+(\.\d*)?$/.test(clean) && numeric > MAX_AMOUNT) {
                showAmountError('Maximum allowed amount is ₹5,00,000.');
            } else if (/^\d+\.\d{3,}$/.test(clean)) {
                showAmountError('Maximum 2 decimal places allowed.');
            } else {
                showAmountError('Enter a valid amount of ₹1 or more.');
            }
            $('amount').focus();
            return;
        }
        clearAmountError();

        if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
        }

        const amountFixed = formatFixedAmount(amount);
        $('amount').value = amountFixed;
        syncAmountClearButton();

        save(STORAGE_KEYS.payId, payId);
        save(STORAGE_KEYS.payeeName, payeeName);
        showProfileMode(payId, payeeName);

        state.currentPayUri = buildPaymentUri({ payId, payeeName, amountFixed, note });
        state.currentPayment = { payId, payeeName, amount, amountFixed, note };

        $('qr-amount').textContent = formatInr(amount);
        $('qr-payee').textContent = payeeName ? `${payeeName} · ${payId}` : payId;

        const noteEl = $('qr-note');
        if (note) {
            noteEl.textContent = `Note: ${note}`;
            noteEl.classList.remove('hidden');
        } else {
            noteEl.textContent = '';
            noteEl.classList.add('hidden');
        }

        const qrContainer = $('qrcode');
        qrContainer.innerHTML = '';

        // Level M (15%) gives fast, reliable camera scanning across all lighting conditions
        new window.QRCode(qrContainer, {
            text: state.currentPayUri,
            width: 260,
            height: 260,
            colorDark: '#000000',
            colorLight: '#ffffff',
            correctLevel: window.QRCode.CorrectLevel.M
        });

        $('qr-screen').classList.add('show');
        $('qr-screen').setAttribute('aria-hidden', 'false');
        updateBackgroundInert();
        pushOverlayHistory('qr');
        $('back-btn').focus();
    }

    function saveQrAsPng() {
        haptic(12);
        const qrContainer = $('qrcode');
        const sourceCanvas = qrContainer.querySelector('canvas');
        const sourceImg = qrContainer.querySelector('img');
        const qrDrawable = sourceCanvas || (sourceImg && sourceImg.complete ? sourceImg : null);

        if (!qrDrawable || !state.currentPayment) {
            showToast('QR code is not ready yet.');
            return;
        }

        const { payId, payeeName, amount, amountFixed, note } = state.currentPayment;
        const cardW = 760;
        const cardH = note ? 960 : 910;
        const canvas = document.createElement('canvas');
        canvas.width = cardW;
        canvas.height = cardH;
        const ctx = canvas.getContext('2d');

        // Clean light M3 Expressive card background for universal printing/sharing
        ctx.fillStyle = '#fbf8ff';
        ctx.fillRect(0, 0, cardW, cardH);

        // Header label
        ctx.fillStyle = '#3b50c4';
        ctx.font = '700 24px "Google Sans", "Plus Jakarta Sans", Roboto, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('SMOOTH PAY', cardW / 2, 74);

        // Amount
        ctx.fillStyle = '#1b1b21';
        ctx.font = '800 66px "Google Sans", "Plus Jakarta Sans", Roboto, sans-serif';
        ctx.fillText(formatInr(amount), cardW / 2, 152);

        // Payee subtitle
        ctx.fillStyle = '#46464f';
        ctx.font = '600 24px "Google Sans", "Plus Jakarta Sans", Roboto, sans-serif';
        const payeeLine = payeeName ? `${payeeName}  ·  ${payId}` : payId;
        ctx.fillText(payeeLine.slice(0, 48), cardW / 2, 198);

        let qrY = 236;
        if (note) {
            ctx.fillStyle = '#3b50c4';
            ctx.font = '600 22px "Google Sans", "Plus Jakarta Sans", Roboto, sans-serif';
            ctx.fillText(`Note: ${note}`, cardW / 2, 240);
            qrY = 274;
        }

        // Expressive outer tonal frame
        const frameSize = 516;
        const frameX = (cardW - frameSize) / 2;
        ctx.fillStyle = '#dfe1ff';
        drawRoundedRect(ctx, frameX, qrY, frameSize, frameSize, 48);
        ctx.fill();

        // Pure white scannable quiet-zone card
        const whiteSize = 468;
        const whiteX = (cardW - whiteSize) / 2;
        const whiteY = qrY + 24;
        ctx.fillStyle = '#ffffff';
        drawRoundedRect(ctx, whiteX, whiteY, whiteSize, whiteSize, 32);
        ctx.fill();

        // Crisp QR bitmap
        ctx.imageSmoothingEnabled = false;
        const qrSize = 408;
        ctx.drawImage(qrDrawable, (cardW - qrSize) / 2, whiteY + 30, qrSize, qrSize);

        // Footer caption
        ctx.fillStyle = '#46464f';
        ctx.font = '700 20px "Google Sans", "Plus Jakarta Sans", Roboto, sans-serif';
        ctx.fillText('SCAN WITH ANY PAYMENT APP', cardW / 2, qrY + frameSize + 62);

        try {
            const link = document.createElement('a');
            link.download = `smooth-pay-${amountFixed}.png`;
            link.href = canvas.toDataURL('image/png');
            link.click();
            showToast('QR image saved as PNG');
        } catch {
            showToast('Could not export QR image');
        }
    }

    function drawRoundedRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
    }

    /* ---------- Theme & Accent Palette ---------- */
    function applyTheme(theme) {
        const valid = ['auto', 'light', 'dark'].includes(theme) ? theme : 'auto';
        document.documentElement.setAttribute('data-theme', valid);
        document.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.setAttribute('aria-pressed', String(btn.dataset.themeValue === valid));
        });
        save(STORAGE_KEYS.theme, valid);
    }

    function applyAccent(accent) {
        const valid = ['indigo', 'emerald', 'rose', 'amber'].includes(accent) ? accent : 'indigo';
        document.documentElement.setAttribute('data-accent', valid);
        document.querySelectorAll('.accent-swatch').forEach((btn) => {
            btn.setAttribute('aria-pressed', String(btn.dataset.accentValue === valid));
        });
        save(STORAGE_KEYS.accent, valid);
    }

    /* ---------- Legacy Profile Migration ---------- */
    function loadSavedProfile() {
        let savedPayId = load(STORAGE_KEYS.payId);
        let savedName = load(STORAGE_KEYS.payeeName) || '';

        if (!savedPayId) {
            try {
                const legacyIdKey = Object.keys(localStorage).find(
                    (key) => key.endsWith('_upi_id') && key !== STORAGE_KEYS.payId
                );
                if (legacyIdKey) {
                    const prefix = legacyIdKey.slice(0, -'_upi_id'.length);
                    const candidateId = localStorage.getItem(legacyIdKey);
                    const candidateName =
                        localStorage.getItem(`${prefix}_name`) ||
                        localStorage.getItem(`${prefix}_upi_name`) ||
                        '';
                    if (candidateId && isValidPayId(candidateId)) {
                        savedPayId = candidateId;
                        savedName = candidateName;
                        save(STORAGE_KEYS.payId, savedPayId);
                        save(STORAGE_KEYS.payeeName, savedName);
                        localStorage.removeItem(legacyIdKey);
                        localStorage.removeItem(`${prefix}_upi_name`);
                    }
                }
            } catch {
                // Storage unavailable
            }
        }

        return { savedPayId, savedName };
    }

    /* ---------- Event Wiring ---------- */
    function bindEvents() {
        // Primary generate & consent
        $('generate-btn').addEventListener('click', generateQR);

        $('disclaimer-accept').addEventListener('change', () => {
            haptic(8);
            const accepted = $('disclaimer-accept').checked;
            save(STORAGE_KEYS.disclaimer, accepted ? '1' : '0');
            syncConsentUI();
        });

        $('read-disclaimer-btn').addEventListener('click', (e) => {
            e.preventDefault();
            openInfoSheet(e.currentTarget, true);
        });

        // Profile, Theme & About sheets
        $('edit-profile-btn').addEventListener('click', editProfile);
        $('theme-btn').addEventListener('click', (e) => openThemeSheet(e.currentTarget));
        $('theme-close').addEventListener('click', () => closeThemeSheet(false));
        $('theme-overlay').addEventListener('click', (e) => {
            if (e.target === $('theme-overlay')) closeThemeSheet(false);
        });
        $('info-btn').addEventListener('click', (e) => openInfoSheet(e.currentTarget));
        $('info-close').addEventListener('click', () => closeInfoSheet(false));
        $('info-overlay').addEventListener('click', (e) => {
            if (e.target === $('info-overlay')) closeInfoSheet(false);
        });

        // QR screen actions
        $('back-btn').addEventListener('click', () => {
            haptic(10);
            closeQR(false, true);
        });

        $('save-qr-btn').addEventListener('click', saveQrAsPng);

        $('copy-uri-btn').addEventListener('click', async () => {
            haptic(12);
            if (!state.currentPayUri) return;
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(state.currentPayUri);
                } else {
                    const helper = document.createElement('textarea');
                    helper.value = state.currentPayUri;
                    helper.setAttribute('readonly', '');
                    helper.style.position = 'fixed';
                    helper.style.opacity = '0';
                    document.body.appendChild(helper);
                    helper.select();
                    const copied = document.execCommand('copy');
                    helper.remove();
                    if (!copied) throw new Error('Clipboard unavailable');
                }
                showToast('Payment link copied to clipboard');
            } catch {
                showToast('Could not copy link');
            }
        });

        // Quick-add amount chips
        document.querySelectorAll('.m3-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                haptic(10);
                const addVal = parseInt(chip.dataset.add, 10) || 0;
                const currentRaw = $('amount').value.trim().replace(/,/g, '');
                const current = /^\d+(\.\d{1,2})?$/.test(currentRaw) ? Number(currentRaw) : 0;
                const next = Math.min(MAX_AMOUNT, (Math.round(current * 100) + addVal * 100) / 100);
                $('amount').value = formatFixedAmount(next);
                syncAmountClearButton();
                clearAmountError();
                if (next === MAX_AMOUNT) {
                    showToast('Reached ₹5,00,000 maximum limit');
                }
            });
        });

        // Amount clear button
        $('amount-clear-btn').addEventListener('click', () => {
            haptic(8);
            $('amount').value = '';
            syncAmountClearButton();
            clearAmountError();
            $('amount').focus();
        });

        // Live input sanitization
        $('amount').addEventListener('input', (e) => {
            let v = e.target.value.replace(/[^\d.]/g, '');
            if (v.startsWith('.')) v = '0' + v;
            const firstDot = v.indexOf('.');
            if (firstDot !== -1) {
                v = v.slice(0, firstDot + 1) + v.slice(firstDot + 1).replace(/\./g, '');
            }
            const [intPart, decPart] = v.split('.');
            const trimmedInt = intPart.slice(0, 6);
            v = decPart !== undefined ? `${trimmedInt}.${decPart.slice(0, 2)}` : trimmedInt;
            v = v.replace(/^0+(?=\d)/, '');

            if (e.target.value !== v) e.target.value = v;
            syncAmountClearButton();
            if (v) clearAmountError();
        });

        $('pay-id').addEventListener('input', (e) => {
            const v = e.target.value.replace(/\s+/g, '');
            if (e.target.value !== v) e.target.value = v;
            clearPayIdError();
        });

        ['amount', 'pay-id', 'payee-name', 'payment-note'].forEach((id) => {
            $(id).addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    generateQR();
                }
            });
        });

        // Theme & accent controls
        document.querySelectorAll('.seg-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                haptic(8);
                applyTheme(btn.dataset.themeValue);
            });
        });

        document.querySelectorAll('.accent-swatch').forEach((btn) => {
            btn.addEventListener('click', () => {
                haptic(8);
                applyAccent(btn.dataset.accentValue);
            });
        });

        // CDN retry handler (guarded against duplicate script injection)
        $('err-retry-btn').addEventListener('click', () => {
            haptic(15);
            if (typeof window.QRCode !== 'undefined') {
                closeErrorDialog();
                return;
            }
            if (state.isRetryingCdn) return;

            state.isRetryingCdn = true;
            const retryBtn = $('err-retry-btn');
            retryBtn.disabled = true;
            retryBtn.textContent = 'Retrying…';

            const scriptEl = document.createElement('script');
            scriptEl.src = QR_CDN_URL;
            scriptEl.integrity = QR_CDN_SRI;
            scriptEl.crossOrigin = 'anonymous';
            scriptEl.referrerPolicy = 'no-referrer';

            scriptEl.onload = () => {
                state.isRetryingCdn = false;
                retryBtn.disabled = false;
                retryBtn.textContent = 'Retry CDN Load';
                closeErrorDialog();
                showToast('QR Engine loaded! Ready to generate.');
            };

            scriptEl.onerror = () => {
                scriptEl.remove();
                state.isRetryingCdn = false;
                retryBtn.disabled = false;
                retryBtn.textContent = 'Retry CDN Load';
                showToast('Still offline. Check your connection.');
            };

            document.head.appendChild(scriptEl);
        });

        $('err-dismiss-btn').addEventListener('click', closeErrorDialog);

        // Graceful offline fallback for GitHub developer avatar
        const devAvatarImg = $('dev-avatar-img');
        const devAvatarFallback = $('dev-avatar-fallback');
        if (devAvatarImg && devAvatarFallback) {
            devAvatarImg.addEventListener('error', () => {
                devAvatarImg.classList.add('hidden');
                devAvatarFallback.classList.remove('hidden');
            });
        }

        // Escape key closes ONLY the topmost active dialog
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if ($('err-screen').classList.contains('show')) {
                closeErrorDialog();
            } else if ($('theme-overlay').classList.contains('show')) {
                closeThemeSheet(false);
            } else if ($('info-overlay').classList.contains('show')) {
                closeInfoSheet(false);
            } else if ($('qr-screen').classList.contains('show')) {
                closeQR(false, true);
            }
        });

        // Native browser / Android hardware back gesture support
        window.addEventListener('popstate', () => {
            if ($('theme-overlay').classList.contains('show')) {
                closeThemeSheet(true);
            } else if ($('info-overlay').classList.contains('show')) {
                closeInfoSheet(true);
            } else if ($('qr-screen').classList.contains('show')) {
                closeQR(true, false);
            }
        });
    }

    /* ---------- Boot ---------- */
    function init() {
        applyTheme(load(STORAGE_KEYS.theme) || 'auto');
        applyAccent(load(STORAGE_KEYS.accent) || 'indigo');

        if (load(STORAGE_KEYS.disclaimer) === '1') {
            $('disclaimer-accept').checked = true;
        }
        syncConsentUI();
        syncAmountClearButton();

        const { savedPayId, savedName } = loadSavedProfile();
        if (savedPayId) {
            $('pay-id').value = savedPayId;
            $('payee-name').value = savedName;
            showProfileMode(savedPayId, savedName);
        }

        bindEvents();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
