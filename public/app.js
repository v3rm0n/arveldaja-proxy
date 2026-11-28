(() => {
    'use strict';

    // -------------------------------------------------------------------------
    // Auth token bootstrap (strips ?token=... from address bar cleanly)
    // -------------------------------------------------------------------------
    const nativeFetch = window.fetch.bind(window);

    function getAuthToken() {
        return localStorage.getItem('proxyAuthToken') || '';
    }

    function setAuthToken(token) {
        const cleaned = (token || '').trim();
        if (cleaned) {
            localStorage.setItem('proxyAuthToken', cleaned);
        } else {
            localStorage.removeItem('proxyAuthToken');
        }
        updateAuthTokenIndicator();
    }

    (function initAuthTokenFromUrl() {
        const params = new URLSearchParams(window.location.search);
        const urlToken = params.get('token');
        if (urlToken) {
            localStorage.setItem('proxyAuthToken', urlToken);
            params.delete('token');
            const qs = params.toString();
            const cleanUrl = window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash;
            window.history.replaceState({}, '', cleanUrl);
        }
    })();

    async function apiFetch(url, init = {}) {
        const token = getAuthToken();
        const headers = new Headers(init.headers || {});
        if (token && !headers.has('X-Proxy-Token')) {
            headers.set('X-Proxy-Token', token);
        }
        const res = await nativeFetch(url, { ...init, headers });
        const contentType = res.headers.get('content-type') || '';
        const data = contentType.includes('application/json') ? await res.json() : null;
        return { res, data };
    }

    // -------------------------------------------------------------------------
    // Application State
    // -------------------------------------------------------------------------
    const state = {
        activeTab: 'review',
        statusInfo: null, // { environment, apiBaseUrl, authRequired, credentialsConfigured }
        filter: 'pending',
        userPickedFilter: false,
        changesets: [],
        changesetDetailsCache: new Map(), // changesetId -> changes[]
        expandedChangesets: new Set(),
        stats: {
            changes: { pending: 0, approved: 0, rejected: 0, total: 0 },
            changesets: { pending: 0, approved: 0, rejected: 0, total: 0 },
        },
        accountsCache: null, // chart of accounts list
        accountsPromise: null,
        balancesLoaded: false,
        balancesData: null, // raw response from /api/account-balances
        balancesPeriod: 'ytd',
        accountsSearch: '',
        accountsClassFilter: 'all',
        hideZeroBalances: false,
        expandedAccountDims: new Set(),
        openingBalancesOpen: false,
        openingBalancesLoaded: false,
        companyData: null,
        bankAccountsOpen: true,
        modal: null, // { type, payload, submitting, previousFocus }
        deepLinkId: null,
        deepLinkHandled: false,
        changesetsRequestSeq: 0,
        lastRenderedQueueKey: null,
    };

    // -------------------------------------------------------------------------
    // Formatting & Escaping Helpers
    // -------------------------------------------------------------------------
    function escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function escapeAttr(value) {
        return escapeHtml(value);
    }

    function formatLocalISODate(date) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    function formatAmount(amount, { showZero = true } = {}) {
        if (amount === null || amount === undefined || amount === '') {
            return showZero ? '0.00' : '';
        }
        const num = Number(amount);
        if (!Number.isFinite(num)) return '';
        if (!showZero && num === 0) return '';
        return num.toLocaleString('en-IE', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        });
    }

    function formatDateTime(dateStr) {
        if (!dateStr) return '';
        const d = new Date(dateStr);
        if (Number.isNaN(d.getTime())) return String(dateStr);
        const datePart = formatLocalISODate(d);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        return `${datePart} ${hh}:${mm}`;
    }

    function formatTimeNow() {
        const d = new Date();
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    }

    function safeJsonParse(raw) {
        if (!raw) return null;
        if (typeof raw === 'object') return raw;
        try {
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }

    function getAccountName(code) {
        if (!state.accountsCache || code === null || code === undefined) return '';
        const acc = state.accountsCache.find(a => String(a.id) === String(code));
        return acc ? (acc.name_est || acc.name_eng || '') : '';
    }

    // Mirror backend executor.ts transformation so API Request Preview is exact
    function transformJournalBody(bodyObj) {
        if (!bodyObj || typeof bodyObj !== 'object') return bodyObj;
        const normalize = (payload) => {
            const copy = { ...payload };
            if (copy.description && !copy.title) {
                copy.title = copy.description;
            }
            return copy;
        };

        if (Array.isArray(bodyObj.transactions) && !bodyObj.postings) {
            const postings = [];
            for (const tx of bodyObj.transactions) {
                const amt = parseFloat(tx.amount);
                const currency = tx.cl_currencies_id || tx.currency || 'EUR';
                const buildPosting = (accountRaw, type, dimRaw) => {
                    const posting = {
                        accounts_id: parseInt(accountRaw, 10),
                        type,
                        amount: amt,
                        base_amount: amt,
                        cl_currencies_id: currency,
                        is_deleted: false,
                    };
                    if (dimRaw !== undefined && dimRaw !== null && dimRaw !== '') {
                        const dimId = Number(dimRaw);
                        posting.accounts_dimensions_id = Number.isFinite(dimId) ? dimId : dimRaw;
                    }
                    if (typeof tx.description === 'string' && tx.description.trim()) {
                        posting.description = tx.description;
                    }
                    if (tx.client_id !== undefined && tx.client_id !== null) {
                        posting.client_id = tx.client_id;
                    }
                    return posting;
                };
                if (tx.debit_account) {
                    postings.push(buildPosting(tx.debit_account, 'D', tx.debit_dimension_id ?? tx.accounts_dimensions_id));
                }
                if (tx.credit_account) {
                    postings.push(buildPosting(tx.credit_account, 'C', tx.credit_dimension_id ?? tx.accounts_dimensions_id));
                }
            }
            const apiBody = normalize({ ...bodyObj, postings });
            delete apiBody.transactions;
            return apiBody;
        }

        return normalize(bodyObj);
    }

    // Extract normalized double-entry rows from either simplified `transactions` or native `postings`
    function extractJournalRows(data) {
        const rows = [];
        let totalDebit = 0;
        let totalCredit = 0;

        if (Array.isArray(data.transactions) && data.transactions.length > 0) {
            for (const line of data.transactions) {
                const amount = parseFloat(line.amount ?? 0) || 0;
                if (line.debit_account) {
                    totalDebit += amount;
                    rows.push({
                        account: String(line.debit_account),
                        dimensionId: line.debit_dimension_id ?? line.accounts_dimensions_id ?? null,
                        description: line.description || '',
                        debit: amount,
                        credit: null,
                    });
                }
                if (line.credit_account) {
                    totalCredit += amount;
                    rows.push({
                        account: String(line.credit_account),
                        dimensionId: line.credit_dimension_id ?? line.accounts_dimensions_id ?? null,
                        description: line.description || '',
                        debit: null,
                        credit: amount,
                    });
                }
            }
        } else if (Array.isArray(data.postings) && data.postings.length > 0) {
            for (const p of data.postings) {
                if (p.is_deleted) continue;
                const amount = parseFloat(p.amount ?? 0) || 0;
                const type = String(p.type || '').toUpperCase();
                if (type === 'D') {
                    totalDebit += amount;
                    rows.push({
                        account: String(p.accounts_id ?? ''),
                        dimensionId: p.accounts_dimensions_id ?? null,
                        description: p.description || p.title || '',
                        debit: amount,
                        credit: null,
                    });
                } else if (type === 'C') {
                    totalCredit += amount;
                    rows.push({
                        account: String(p.accounts_id ?? ''),
                        dimensionId: p.accounts_dimensions_id ?? null,
                        description: p.description || p.title || '',
                        debit: null,
                        credit: amount,
                    });
                }
            }
        }

        const diff = Math.round((totalDebit - totalCredit) * 100) / 100;
        return {
            rows,
            totalDebit: Math.round(totalDebit * 100) / 100,
            totalCredit: Math.round(totalCredit * 100) / 100,
            diff,
            balanced: rows.length > 0 && Math.abs(diff) < 0.01,
        };
    }

    function isLikelyExecutionError(errorText) {
        if (!errorText) return false;
        return /^(API error:|API credentials|Refusing to forward|Failed to |ECONN|ETIMEDOUT|fetch failed)/i.test(errorText);
    }

    // -------------------------------------------------------------------------
    // Toasts
    // -------------------------------------------------------------------------
    function showToast(message, type = 'info', durationMs = 4500) {
        const container = document.getElementById('toast-container');
        const el = document.createElement('div');
        el.className = `toast toast-${type}`;
        el.innerHTML = `
            <span>${escapeHtml(message)}</span>
            <button type="button" class="toast-close" aria-label="Dismiss">×</button>
        `;
        const dismiss = () => {
            if (el.parentNode) el.parentNode.removeChild(el);
        };
        el.querySelector('.toast-close').addEventListener('click', dismiss);
        container.appendChild(el);
        if (durationMs > 0) {
            setTimeout(dismiss, durationMs);
        }
    }

    // -------------------------------------------------------------------------
    // Environment & Auth Status
    // -------------------------------------------------------------------------
    function updateAuthTokenIndicator() {
        const btn = document.getElementById('auth-token-btn');
        const dot = document.getElementById('auth-token-dot');
        const label = document.getElementById('auth-token-label');
        const hasToken = Boolean(getAuthToken());
        const required = Boolean(state.statusInfo?.authRequired);

        if (!required && !hasToken) {
            btn.classList.add('hidden');
            return;
        }
        btn.classList.remove('hidden');
        if (hasToken) {
            dot.className = 'dot dot-ok';
            label.textContent = 'Auth Token Set';
        } else {
            dot.className = 'dot dot-warn';
            label.textContent = 'Set Auth Token';
        }
    }

    async function loadServerStatus() {
        try {
            const { data } = await apiFetch('/api/status');
            if (!data || !data.success) return;
            state.statusInfo = data;

            const badge = document.getElementById('env-badge');
            const prodBanner = document.getElementById('prod-warning-banner');
            const prodUrl = document.getElementById('prod-api-url');

            if (data.environment === 'production') {
                badge.className = 'env-badge env-production';
                badge.textContent = 'LIVE PRODUCTION';
                badge.title = `Connected to live API: ${data.apiBaseUrl}`;
                prodUrl.textContent = data.apiBaseUrl;
                prodBanner.classList.remove('hidden');
            } else {
                badge.className = 'env-badge env-demo';
                badge.textContent = 'DEMO ENV';
                badge.title = `Connected to demo API: ${data.apiBaseUrl}`;
                prodBanner.classList.add('hidden');
            }

            if (!data.credentialsConfigured) {
                badge.title += ' (API credentials not configured)';
            }

            updateAuthTokenIndicator();
        } catch (err) {
            console.error('Failed to load server status:', err);
        }
    }

    async function ensureAccountsCache() {
        if (state.accountsCache) return state.accountsCache;
        if (!state.accountsPromise) {
            state.accountsPromise = apiFetch('/api/accounts')
                .then(({ data }) => {
                    if (data && data.success && Array.isArray(data.accounts)) {
                        state.accountsCache = data.accounts;
                    }
                    return state.accountsCache;
                })
                .catch(err => {
                    console.error('Failed to load accounts cache:', err);
                    return null;
                })
                .finally(() => {
                    state.accountsPromise = null;
                });
        }
        return state.accountsPromise;
    }

    // -------------------------------------------------------------------------
    // Tabs
    // -------------------------------------------------------------------------
    function switchTab(tabName) {
        if (!['review', 'accounts', 'company'].includes(tabName)) return;
        state.activeTab = tabName;

        ['review', 'accounts', 'company'].forEach(name => {
            const btn = document.getElementById(`tab-btn-${name}`);
            const panel = document.getElementById(`panel-${name}`);
            const isActive = name === tabName;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', String(isActive));
            panel.classList.toggle('hidden', !isActive);
        });

        if (tabName === 'accounts') {
            if (!state.openingBalancesLoaded) {
                loadOpeningBalancesList();
            }
            if (!state.balancesLoaded) {
                loadAccountBalances();
            }
        }
        if (tabName === 'company' && !state.companyData) {
            loadCompanyInfo();
        }
    }

    // -------------------------------------------------------------------------
    // Stats & Changesets Queue
    // -------------------------------------------------------------------------
    function updateStatsUI() {
        const c = state.stats.changes;
        const cs = state.stats.changesets;

        document.getElementById('stat-pending').textContent = c.pending;
        document.getElementById('stat-pending-sub').textContent =
            `${c.pending === 1 ? 'change' : 'changes'} · ${cs.pending} ${cs.pending === 1 ? 'changeset' : 'changesets'}`;

        document.getElementById('stat-approved').textContent = c.approved;
        document.getElementById('stat-approved-sub').textContent =
            `${c.approved === 1 ? 'change' : 'changes'} · ${cs.approved} ${cs.approved === 1 ? 'changeset' : 'changesets'}`;

        const rejectedOrFailedChanges = (c.rejected || 0) + (c.failed || 0);
        const rejectedOrFailedCs = (cs.rejected || 0) + (cs.failed || 0);
        document.getElementById('stat-rejected').textContent = rejectedOrFailedChanges;
        document.getElementById('stat-rejected-sub').textContent =
            `${rejectedOrFailedChanges === 1 ? 'change' : 'changes'} · ${rejectedOrFailedCs} ${rejectedOrFailedCs === 1 ? 'changeset' : 'changesets'}`;

        document.getElementById('pill-count-pending').textContent = cs.pending;
        document.getElementById('pill-count-approved').textContent = cs.approved;
        document.getElementById('pill-count-rejected').textContent = cs.rejected;
        const failedPill = document.getElementById('pill-count-failed');
        if (failedPill) failedPill.textContent = cs.failed || 0;
        document.getElementById('pill-count-all').textContent = cs.total;

        const navBadge = document.getElementById('nav-pending-badge');
        if (c.pending > 0) {
            navBadge.textContent = c.pending;
            navBadge.classList.remove('hidden');
        } else {
            navBadge.classList.add('hidden');
        }

        // Sync active stat card highlight
        document.querySelectorAll('.stat-card').forEach(card => {
            card.classList.toggle('is-active', card.dataset.filter === state.filter);
        });
    }

    function updateFilterUI() {
        document.querySelectorAll('.filter-pill').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.filter === state.filter);
        });

        const headingMap = {
            pending: 'Pending Changesets',
            approved: 'Approved Changesets',
            rejected: 'Rejected Changesets',
            failed: 'Failed Changesets',
            all: 'All Changesets',
        };
        document.getElementById('queue-heading').textContent = headingMap[state.filter] || 'Changesets';

        const bulkBtn = document.getElementById('bulk-delete-btn');
        const count = state.changesets.length;
        if (count === 0) {
            bulkBtn.disabled = true;
            bulkBtn.textContent = 'Clear';
        } else {
            bulkBtn.disabled = false;
            bulkBtn.textContent = state.filter === 'all'
                ? `Clear all (${count})`
                : `Clear ${state.filter} (${count})`;
        }

        document.querySelectorAll('.stat-card').forEach(card => {
            card.classList.toggle('is-active', card.dataset.filter === state.filter);
        });
    }

    async function loadStats() {
        try {
            const { data } = await apiFetch('/api/stats');
            if (data && data.success) {
                state.stats.changes = data.stats || state.stats.changes;
                if (data.changesets) {
                    state.stats.changesets = data.changesets;
                }
                updateStatsUI();
            }
        } catch (err) {
            console.error('Failed to load stats:', err);
        }
    }

    function computeQueueRenderKey() {
        const expanded = Array.from(state.expandedChangesets).sort();
        const expandedDetails = expanded.map(id => [id, state.changesetDetailsCache.get(id) || null]);
        return JSON.stringify({
            filter: state.filter,
            changesets: state.changesets,
            expanded,
            expandedDetails,
        });
    }

    async function loadChangesets({ silent = false } = {}) {
        const reqSeq = ++state.changesetsRequestSeq;
        const loadingEl = document.getElementById('queue-loading');
        const listEl = document.getElementById('changesets-list');
        const emptyEl = document.getElementById('queue-empty');
        const errorEl = document.getElementById('queue-error');

        errorEl.classList.add('hidden');
        if (!silent) {
            loadingEl.classList.remove('hidden');
            listEl.classList.add('hidden');
            emptyEl.classList.add('hidden');
        }

        try {
            await loadStats();
            if (reqSeq !== state.changesetsRequestSeq) return;

            // Smart initial default: if user hasn't explicitly picked a filter and there
            // are no pending changesets (but historical ones exist), show All so the
            // screen isn't blank on first visit.
            if (!state.userPickedFilter && state.filter === 'pending' && state.stats.changesets.pending === 0 && state.stats.changesets.total > 0) {
                state.filter = 'all';
            }

            const url = state.filter === 'all'
                ? '/api/changesets'
                : `/api/changesets?status=${encodeURIComponent(state.filter)}`;
            const { res, data } = await apiFetch(url);
            if (reqSeq !== state.changesetsRequestSeq) return;
            if (!res.ok || !data || !data.success) {
                throw new Error(data?.error || 'Failed to load changesets');
            }

            state.changesets = data.changesets || [];

            // Prune expanded IDs that are no longer in the current list
            const visibleIds = new Set(state.changesets.map(c => c.id));
            for (const id of Array.from(state.expandedChangesets)) {
                if (!visibleIds.has(id)) {
                    state.expandedChangesets.delete(id);
                }
            }

            // Refresh open changeset details in parallel before re-rendering so
            // open cards stay expanded seamlessly without flicker.
            if (state.expandedChangesets.size > 0) {
                await ensureAccountsCache();
                await Promise.all(
                    Array.from(state.expandedChangesets).map(id => fetchChangesetDetails(id))
                );
                if (reqSeq !== state.changesetsRequestSeq) return;
            }

            loadingEl.classList.add('hidden');
            updateFilterUI();
            const nextKey = computeQueueRenderKey();
            if (!silent || nextKey !== state.lastRenderedQueueKey) {
                renderChangesets();
                state.lastRenderedQueueKey = nextKey;
            }
            document.getElementById('last-updated').textContent = `Updated ${formatTimeNow()}`;

            // Handle /review/:id deep link once
            if (state.deepLinkId && !state.deepLinkHandled) {
                state.deepLinkHandled = true;
                await handleDeepLink(state.deepLinkId);
            }
        } catch (err) {
            if (reqSeq !== state.changesetsRequestSeq) return;
            loadingEl.classList.add('hidden');
            errorEl.textContent = err.message || 'Failed to load changesets';
            errorEl.classList.remove('hidden');
        }
    }

    async function fetchChangesetDetails(changesetId) {
        const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(changesetId)}`);
        if (!res.ok || !data || !data.success) {
            throw new Error(data?.error || 'Failed to load changeset details');
        }
        state.changesetDetailsCache.set(changesetId, data.changes || []);
        return data;
    }

    function renderChangesets() {
        const listEl = document.getElementById('changesets-list');
        const emptyEl = document.getElementById('queue-empty');
        const emptyTitle = document.getElementById('empty-title');
        const emptyDesc = document.getElementById('empty-desc');

        if (state.changesets.length === 0) {
            listEl.innerHTML = '';
            listEl.classList.add('hidden');
            const copy = {
                pending: [
                    'All caught up — no pending changes',
                    'When an AI agent proposes write operations, they will appear here for your approval.',
                ],
                approved: [
                    'No approved changesets yet',
                    'Approved changesets and their e-Financials execution receipts will appear here.',
                ],
                rejected: [
                    'No rejected changesets',
                    'Human-rejected proposals will be recorded here for auditability.',
                ],
                failed: [
                    'No failed changesets',
                    'Changesets that encountered an API execution error appear here and can be retried.',
                ],
                all: [
                    'No changesets yet',
                    'Propose changes via MCP or the proxy endpoint, or create a changeset manually.',
                ],
            }[state.filter] || ['No changesets found', ''];
            emptyTitle.textContent = copy[0];
            emptyDesc.textContent = copy[1];
            emptyEl.classList.remove('hidden');
            return;
        }

        // Preserve open <details> previews across re-renders
        const openDetailKeys = new Set();
        listEl.querySelectorAll('details[data-details-key][open]').forEach(el => {
            openDetailKeys.add(el.dataset.detailsKey);
        });

        emptyEl.classList.add('hidden');
        listEl.classList.remove('hidden');
        listEl.innerHTML = state.changesets.map(cs => renderChangesetCard(cs)).join('');

        if (openDetailKeys.size > 0) {
            listEl.querySelectorAll('details[data-details-key]').forEach(el => {
                if (openDetailKeys.has(el.dataset.detailsKey)) {
                    el.open = true;
                }
            });
        }
        state.lastRenderedQueueKey = computeQueueRenderKey();
    }

    function renderMethodPills(methodCounts) {
        if (!methodCounts) return '';
        return Object.entries(methodCounts)
            .map(([method, count]) => {
                const cls = method.toLowerCase();
                return `<span class="method-badge ${escapeAttr(cls)}">${count > 1 ? `${count}× ` : ''}${escapeHtml(method)}</span>`;
            })
            .join('');
    }

    function renderChangesetCard(cs) {
        const isExpanded = state.expandedChangesets.has(cs.id);
        const changes = state.changesetDetailsCache.get(cs.id);
        const isPending = cs.status === 'pending';
        const pendingCount = cs.pendingCount ?? (isPending ? cs.changesCount : 0);

        const resolvedMeta = cs.resolvedAt
            ? `<span>· ${cs.status === 'approved' ? 'Approved' : 'Rejected'}${cs.resolvedBy ? ` by ${escapeHtml(cs.resolvedBy)}` : ''} on ${escapeHtml(formatDateTime(cs.resolvedAt))}</span>`
            : '';

        const mixedCounts =
            isPending && cs.changesCount > 0 && pendingCount < cs.changesCount
                ? `<span>(${pendingCount} pending, ${cs.approvedCount || 0} approved, ${cs.rejectedCount || 0} rejected)</span>`
                : '';

        const bodyHtml = isExpanded
            ? (changes
                ? (changes.length > 0
                    ? changes.map(ch => renderChangeCard(ch)).join('')
                    : '<p class="empty-changeset-note">No changes in this changeset yet.</p>')
                : '<div class="loading-state">Loading changes…</div>')
            : '';

        return `
            <article class="changeset-card status-${escapeAttr(cs.status)} ${isExpanded ? 'expanded' : ''}" data-changeset-id="${escapeAttr(cs.id)}">
                <button type="button" class="changeset-header-btn" data-action="toggle-changeset" data-changeset-id="${escapeAttr(cs.id)}" aria-expanded="${isExpanded}">
                    <div class="changeset-header-main">
                        <span class="chevron" aria-hidden="true">▶</span>
                        <div class="changeset-info">
                            <div class="changeset-title-row">
                                <span class="changeset-title">${escapeHtml(cs.name)}</span>
                                <span class="status-badge ${escapeAttr(cs.status)}">${escapeHtml(cs.status)}</span>
                                ${cs.hasUnbalanced ? '<span class="unbalanced-pill">⚠ Unbalanced</span>' : ''}
                            </div>
                            ${cs.description ? `<div class="changeset-desc">${escapeHtml(cs.description)}</div>` : ''}
                            <div class="changeset-meta">
                                <span>${cs.changesCount} ${cs.changesCount === 1 ? 'change' : 'changes'}</span>
                                ${mixedCounts}
                                <span>· Created ${escapeHtml(formatDateTime(cs.createdAt))}</span>
                                ${resolvedMeta}
                            </div>
                        </div>
                    </div>
                    <div class="changeset-summary-pills">
                        ${renderMethodPills(cs.methodCounts)}
                        ${cs.totalAmount !== null && cs.totalAmount !== undefined ? `<span class="amount-pill">€${escapeHtml(formatAmount(cs.totalAmount))}</span>` : ''}
                    </div>
                </button>

                <div class="changeset-changes ${isExpanded ? '' : 'hidden'}" id="changeset-changes-${escapeAttr(cs.id)}">
                    ${bodyHtml}
                </div>

                <div class="changeset-actions">
                    <div class="changeset-actions-left">
                        <button type="button" class="btn btn-ghost-danger btn-sm" data-action="delete-changeset" data-changeset-id="${escapeAttr(cs.id)}">
                            Delete
                        </button>
                        ${isPending && cs.changesCount === 0 ? '<span class="empty-changeset-note">Empty changeset — move pending changes here or wait for agent writes.</span>' : ''}
                    </div>
                    <div class="changeset-actions-right">
                        ${(cs.failedCount || 0) > 0 ? `
                            <button type="button" class="btn btn-secondary btn-sm" data-action="retry-changeset" data-changeset-id="${escapeAttr(cs.id)}">
                                ↻ Retry Failed (${cs.failedCount})
                            </button>
                        ` : ''}
                        ${isPending && pendingCount > 0 ? `
                            <button type="button" class="btn btn-reject btn-sm" data-action="reject-changeset" data-changeset-id="${escapeAttr(cs.id)}">
                                Reject All
                            </button>
                            <button type="button" class="btn btn-approve btn-sm" data-action="approve-changeset" data-changeset-id="${escapeAttr(cs.id)}">
                                Approve All (${pendingCount})
                            </button>
                        ` : ''}
                    </div>
                </div>
            </article>
        `;
    }

    function renderChangeCard(change) {
        const isPending = change.status === 'pending';
        const bodyObj = safeJsonParse(change.body);
        const responseObj = safeJsonParse(change.response);
        const apiPath = String(change.path || '').replace(/^\/proxy/, '');
        const queryEntries = change.query && typeof change.query === 'object'
            ? Object.entries(change.query).filter(([, v]) => v !== '' && v !== null && v !== undefined)
            : [];
        const queryStr = queryEntries.length > 0
            ? `?${queryEntries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
            : '';
        const method = String(change.method || 'POST').toUpperCase();
        const isJournal = apiPath.includes('/journals') && bodyObj && (Array.isArray(bodyObj.transactions) || Array.isArray(bodyObj.postings));

        const otherPendingChangesets = state.changesets.filter(
            cs => cs.status === 'pending' && cs.id !== change.changesetId
        );

        let auditPanelHtml = '';
        if (!isPending) {
            if (responseObj) {
                auditPanelHtml += renderApiResponse(responseObj, change.id);
            }
            if (change.rejectionReason) {
                auditPanelHtml += renderRejectionBox(change.rejectionReason, change.resolvedBy, change.resolvedAt);
            } else if (change.error) {
                if (change.status === 'rejected' && !isLikelyExecutionError(change.error)) {
                    auditPanelHtml += renderRejectionBox(change.error, change.resolvedBy, change.resolvedAt);
                } else {
                    auditPanelHtml += renderErrorBox(change.error);
                }
            }
        }

        const resolvedSummary = !isPending && change.resolvedAt
            ? `${change.status === 'approved' ? 'Approved' : 'Rejected'}${change.resolvedBy ? ` by ${escapeHtml(change.resolvedBy)}` : ''} · ${escapeHtml(formatDateTime(change.resolvedAt))}`
            : `Captured ${escapeHtml(formatDateTime(change.createdAt))}`;

        return `
            <div class="change-card" data-change-id="${escapeAttr(change.id)}">
                <div class="change-card-header">
                    <div class="change-endpoint-group">
                        <span class="method-badge ${escapeAttr(method.toLowerCase())}">${escapeHtml(method)}</span>
                        <span class="change-endpoint">${escapeHtml(apiPath)}${escapeHtml(queryStr)}</span>
                    </div>
                    <div class="change-meta-right">
                        <span class="status-badge ${escapeAttr(change.status)}">${escapeHtml(change.status)}</span>
                        <span>${escapeHtml(formatDateTime(change.createdAt))}</span>
                    </div>
                </div>

                <div class="change-card-body">
                    ${isJournal ? renderJournalEntry(bodyObj) : (bodyObj ? renderJsonPayload(bodyObj) : renderBodylessNotice(method, apiPath))}
                    ${isPending ? renderApiRequestPreview(method, apiPath + queryStr, bodyObj, isJournal, change.id) : ''}
                    ${auditPanelHtml}
                </div>

                <div class="change-card-footer">
                    <div class="change-card-footer-left">
                        <span style="font-size: 12px; color: var(--text-muted);">${resolvedSummary}</span>
                    </div>
                    <div class="change-card-footer-right">
                        ${(isPending || change.status === 'failed') ? `
                            <button type="button" class="btn btn-ghost btn-sm" data-action="edit-change" data-change-id="${escapeAttr(change.id)}" data-changeset-id="${escapeAttr(change.changesetId || '')}">
                                Edit…
                            </button>
                        ` : ''}
                        ${change.status === 'failed' ? `
                            <button type="button" class="btn btn-secondary btn-sm" data-action="retry-change" data-change-id="${escapeAttr(change.id)}" data-changeset-id="${escapeAttr(change.changesetId || '')}">
                                ↻ Retry
                            </button>
                        ` : ''}
                        ${isPending && otherPendingChangesets.length > 0 ? `
                            <button type="button" class="btn btn-ghost btn-sm" data-action="move-change" data-change-id="${escapeAttr(change.id)}" data-changeset-id="${escapeAttr(change.changesetId || '')}">
                                Move…
                            </button>
                        ` : ''}
                        ${isPending ? `
                            <button type="button" class="btn btn-reject btn-sm" data-action="reject-change" data-change-id="${escapeAttr(change.id)}" data-changeset-id="${escapeAttr(change.changesetId || '')}">
                                Reject
                            </button>
                            <button type="button" class="btn btn-approve btn-sm" data-action="approve-change" data-change-id="${escapeAttr(change.id)}" data-changeset-id="${escapeAttr(change.changesetId || '')}">
                                Approve
                            </button>
                        ` : ''}
                    </div>
                </div>
            </div>
        `;
    }

    function renderJournalEntry(data) {
        const parsed = extractJournalRows(data);
        const title = data.no ? `Journal Entry: ${data.no}` : 'New Journal Entry';
        const description = data.description || data.title || '';

        const rowsHtml = parsed.rows.length > 0
            ? parsed.rows.map(row => {
                const accName = getAccountName(row.account);
                return `
                    <tr>
                        <td>
                            <span class="account-code-main">${escapeHtml(row.account)}</span>
                            ${accName ? `<span class="account-name-sub">${escapeHtml(accName)}</span>` : ''}
                            ${row.dimensionId ? `<span class="dim-tag">Dimension #${escapeHtml(row.dimensionId)}</span>` : ''}
                        </td>
                        <td>${escapeHtml(row.description)}</td>
                        <td class="num ${row.debit === null ? 'num-empty' : ''}">${row.debit !== null ? escapeHtml(formatAmount(row.debit)) : '—'}</td>
                        <td class="num ${row.credit === null ? 'num-empty' : ''}">${row.credit !== null ? escapeHtml(formatAmount(row.credit)) : '—'}</td>
                    </tr>
                `;
            }).join('')
            : `<tr><td colspan="4" style="text-align:center; color: var(--danger); padding: 14px;">No debit/credit postings found in payload.</td></tr>`;

        const balanceLabel = parsed.rows.length === 0
            ? '✗ No Postings'
            : parsed.balanced
                ? '✓ Balanced'
                : `✗ Unbalanced (Δ €${formatAmount(Math.abs(parsed.diff))})`;

        return `
            <div class="journal-entry">
                <div class="journal-header">
                    <div>
                        <div class="journal-title">${escapeHtml(title)}</div>
                        ${description ? `<div class="journal-description">${escapeHtml(description)}</div>` : ''}
                    </div>
                    ${data.effective_date ? `<div class="journal-date">${escapeHtml(data.effective_date)}</div>` : ''}
                </div>
                <div class="table-scroll">
                    <table class="journal-lines">
                        <thead>
                            <tr>
                                <th>Account</th>
                                <th>Description</th>
                                <th class="num">Debit (€)</th>
                                <th class="num">Credit (€)</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${rowsHtml}
                        </tbody>
                    </table>
                </div>
                <div class="journal-footer">
                    <span class="journal-total-item">Total Debits: <strong>€${escapeHtml(formatAmount(parsed.totalDebit))}</strong></span>
                    <span class="journal-total-item">Total Credits: <strong>€${escapeHtml(formatAmount(parsed.totalCredit))}</strong></span>
                    <span class="balance-check ${parsed.balanced ? 'balanced' : 'unbalanced'}">${escapeHtml(balanceLabel)}</span>
                </div>
            </div>
        `;
    }

    function renderJsonPayload(data) {
        return `
            <div class="detail-box">
                <div class="detail-box-header">
                    <span class="detail-box-title">Request Payload</span>
                </div>
                <pre class="code-pre">${escapeHtml(JSON.stringify(data, null, 2))}</pre>
            </div>
        `;
    }

    function renderBodylessNotice(method, apiPath) {
        return `
            <div class="detail-box ${method === 'DELETE' ? 'detail-box-warn' : ''}">
                <div class="detail-box-title">${method === 'DELETE' ? 'Delete Operation' : 'Request Without Body'}</div>
                <div style="margin-top: 4px; color: var(--text-secondary);">
                    This <code>${escapeHtml(method)}</code> request targets <code>${escapeHtml(apiPath)}</code> with no JSON body.
                </div>
            </div>
        `;
    }

    function renderApiRequestPreview(method, apiPathWithQuery, bodyObj, isJournal, changeId) {
        const transformed = isJournal && bodyObj ? transformJournalBody(bodyObj) : bodyObj;
        const jsonString = transformed ? JSON.stringify(transformed, null, 2) : null;

        return `
            <div class="detail-box detail-box-info">
                <div class="detail-box-header">
                    <span class="detail-box-title">API Request Preview</span>
                    ${jsonString ? `<button type="button" class="btn btn-ghost btn-sm" data-action="copy-text" data-copy="${escapeAttr(jsonString)}">Copy JSON</button>` : ''}
                </div>
                <div class="api-line">
                    <span class="method-badge ${escapeAttr(method.toLowerCase())}">${escapeHtml(method)}</span>
                    <span>${escapeHtml(apiPathWithQuery)}</span>
                </div>
                ${jsonString ? `
                    <details class="code-details" data-details-key="req-${escapeAttr(changeId || '')}">
                        <summary>View exact request body sent to e-Financials</summary>
                        <pre class="code-pre">${escapeHtml(jsonString)}</pre>
                    </details>
                ` : '<div style="margin-top: 6px; font-size: 12px; color: var(--text-muted);">No request body.</div>'}
            </div>
        `;
    }

    function renderApiResponse(response, changeId) {
        const parts = [];
        if (response.id !== undefined) parts.push(`<span><strong>Created ID:</strong> ${escapeHtml(response.id)}</span>`);
        if (response.no !== undefined) parts.push(`<span><strong>Journal No:</strong> ${escapeHtml(response.no)}</span>`);
        if (response.status !== undefined) parts.push(`<span><strong>Status:</strong> ${escapeHtml(response.status)}</span>`);

        return `
            <div class="detail-box detail-box-success">
                <div class="detail-box-header">
                    <span class="detail-box-title">Execution Receipt</span>
                </div>
                ${parts.length > 0 ? `<div class="response-kv">${parts.join('')}</div>` : ''}
                <details class="code-details" data-details-key="res-${escapeAttr(changeId || '')}">
                    <summary>View full API response</summary>
                    <pre class="code-pre">${escapeHtml(JSON.stringify(response, null, 2))}</pre>
                </details>
            </div>
        `;
    }

    function renderRejectionBox(reason, resolvedBy, resolvedAt) {
        return `
            <div class="detail-box detail-box-warn">
                <div class="detail-box-header">
                    <span class="detail-box-title">Rejection Reason</span>
                    ${resolvedAt ? `<span style="font-size: 12px; color: var(--text-muted);">${resolvedBy ? `${escapeHtml(resolvedBy)} · ` : ''}${escapeHtml(formatDateTime(resolvedAt))}</span>` : ''}
                </div>
                <div>${escapeHtml(reason)}</div>
            </div>
        `;
    }

    function renderErrorBox(errorText) {
        return `
            <div class="detail-box detail-box-danger">
                <div class="detail-box-header">
                    <span class="detail-box-title">Execution Error</span>
                </div>
                <div style="word-break: break-word;">${escapeHtml(errorText)}</div>
            </div>
        `;
    }

    async function toggleChangeset(changesetId) {
        if (state.expandedChangesets.has(changesetId)) {
            state.expandedChangesets.delete(changesetId);
            renderChangesets();
            return;
        }

        state.expandedChangesets.add(changesetId);
        renderChangesets();

        try {
            await ensureAccountsCache();
            await fetchChangesetDetails(changesetId);
            renderChangesets();
        } catch (err) {
            const container = document.getElementById(`changeset-changes-${changesetId}`);
            if (container) {
                container.innerHTML = `<div class="alert alert-danger" style="margin:0;">${escapeHtml(err.message || 'Failed to load changes.')}</div>`;
            }
        }
    }

    // -------------------------------------------------------------------------
    // Deep Linking (/review/:id)
    // -------------------------------------------------------------------------
    function parseDeepLinkFromPath() {
        const match = window.location.pathname.match(/^\/review\/([^/]+)\/?$/);
        return match ? decodeURIComponent(match[1]) : null;
    }

    async function handleDeepLink(targetId) {
        let targetChangesetId = null;
        let targetChangeId = null;

        // First check if targetId is a known changeset in current list
        if (state.changesets.some(c => c.id === targetId)) {
            targetChangesetId = targetId;
        } else {
            // Try fetching as a single change ID first (matches captureMiddleware reviewUrl)
            const { res: chRes, data: chData } = await apiFetch(`/api/changes/${encodeURIComponent(targetId)}`);
            if (chRes.ok && chData?.success && chData.change) {
                targetChangeId = chData.change.id;
                targetChangesetId = chData.change.changesetId || null;
            } else {
                // Try as a changeset ID outside the current filter
                const { res: csRes, data: csData } = await apiFetch(`/api/changesets/${encodeURIComponent(targetId)}`);
                if (csRes.ok && csData?.success && csData.changeset) {
                    targetChangesetId = csData.changeset.id;
                }
            }
        }

        if (!targetChangesetId) {
            showToast(`Item ${targetId.slice(0, 8)}… was not found.`, 'warning');
            return;
        }

        // If the target changeset is not in the active filter, switch to 'all'
        if (!state.changesets.some(c => c.id === targetChangesetId)) {
            state.filter = 'all';
            state.userPickedFilter = true;
            await loadChangesets({ silent: true });
        }

        if (!state.expandedChangesets.has(targetChangesetId)) {
            await toggleChangeset(targetChangesetId);
        }

        const selector = targetChangeId
            ? `[data-change-id="${CSS.escape(targetChangeId)}"]`
            : `[data-changeset-id="${CSS.escape(targetChangesetId)}"]`;
        const el = document.querySelector(selector);
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('highlight-pulse');
            setTimeout(() => el.classList.remove('highlight-pulse'), 2800);
        }
    }

    // -------------------------------------------------------------------------
    // Unified Accessible Modal System
    // -------------------------------------------------------------------------
    function openModal({ title, bodyHtml, confirmLabel, confirmClass = 'btn-primary', onSubmit, focusSelector }) {
        const overlay = document.getElementById('modal-overlay');
        const titleEl = document.getElementById('modal-title');
        const bodyEl = document.getElementById('modal-body');
        const confirmBtn = document.getElementById('modal-confirm-btn');
        const cancelBtn = document.getElementById('modal-cancel-btn');

        state.modal = {
            onSubmit,
            submitting: false,
            previousFocus: document.activeElement,
        };

        titleEl.textContent = title;
        bodyEl.innerHTML = bodyHtml;
        confirmBtn.textContent = confirmLabel;
        confirmBtn.className = `btn ${confirmClass}`;
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;

        overlay.classList.remove('hidden');

        requestAnimationFrame(() => {
            const target = focusSelector ? bodyEl.querySelector(focusSelector) : confirmBtn;
            if (target && typeof target.focus === 'function') {
                target.focus();
            }
        });
    }

    function closeModal({ force = false } = {}) {
        if (!state.modal) return;
        if (state.modal.submitting && !force) return;

        const prev = state.modal.previousFocus;
        document.getElementById('modal-overlay').classList.add('hidden');
        document.getElementById('modal-body').innerHTML = '';
        state.modal = null;

        if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
            prev.focus();
        }
    }

    function setModalSubmitting(isSubmitting, busyLabel) {
        if (!state.modal) return;
        state.modal.submitting = isSubmitting;
        const confirmBtn = document.getElementById('modal-confirm-btn');
        const cancelBtn = document.getElementById('modal-cancel-btn');
        confirmBtn.disabled = isSubmitting;
        cancelBtn.disabled = isSubmitting;
        if (isSubmitting && busyLabel) {
            confirmBtn.dataset.origLabel = confirmBtn.textContent;
            confirmBtn.textContent = busyLabel;
        } else if (!isSubmitting && confirmBtn.dataset.origLabel) {
            confirmBtn.textContent = confirmBtn.dataset.origLabel;
            delete confirmBtn.dataset.origLabel;
        }
    }

    function getEnvWarningHtml() {
        if (state.statusInfo?.environment === 'production') {
            return `<div class="alert alert-danger" style="margin:0;"><strong>LIVE PRODUCTION:</strong> This will execute directly on the live e-Financials ledger.</div>`;
        }
        return `<div class="alert alert-info" style="margin:0;">Target environment: <strong>Demo API</strong> (${escapeHtml(state.statusInfo?.apiBaseUrl || 'demo-rmp-api.rik.ee')})</div>`;
    }

    function findChangeInCache(changesetId, changeId) {
        const list = state.changesetDetailsCache.get(changesetId) || [];
        return list.find(c => c.id === changeId) || null;
    }

    function handleAuthError(res, _data) {
        if (res.status === 401) {
            showToast('Authentication token required for write operations.', 'warning');
            openAuthModal();
            return true;
        }
        return false;
    }

    function openApproveChangeModal(changeId, changesetId) {
        const change = findChangeInCache(changesetId, changeId);
        const bodyObj = change ? safeJsonParse(change.body) : null;
        const apiPath = change ? String(change.path || '').replace(/^\/proxy/, '') : '';
        const method = change ? String(change.method || 'POST').toUpperCase() : 'WRITE';
        const isJournal = apiPath.includes('/journals') && bodyObj && (Array.isArray(bodyObj.transactions) || Array.isArray(bodyObj.postings));
        const journalSummary = isJournal ? extractJournalRows(bodyObj) : null;

        const summaryRows = [
            `<div class="modal-summary-row"><span class="modal-summary-label">Request</span><span class="modal-summary-val"><code>${escapeHtml(method)} ${escapeHtml(apiPath)}</code></span></div>`,
        ];
        if (journalSummary) {
            if (bodyObj.no) {
                summaryRows.push(`<div class="modal-summary-row"><span class="modal-summary-label">Journal No</span><span class="modal-summary-val">${escapeHtml(bodyObj.no)}</span></div>`);
            }
            if (bodyObj.effective_date) {
                summaryRows.push(`<div class="modal-summary-row"><span class="modal-summary-label">Effective Date</span><span class="modal-summary-val">${escapeHtml(bodyObj.effective_date)}</span></div>`);
            }
            summaryRows.push(`<div class="modal-summary-row"><span class="modal-summary-label">Total Debits / Credits</span><span class="modal-summary-val">€${escapeHtml(formatAmount(journalSummary.totalDebit))} / €${escapeHtml(formatAmount(journalSummary.totalCredit))}</span></div>`);
        }

        const unbalancedWarn = journalSummary && !journalSummary.balanced
            ? `<div class="alert alert-danger" style="margin:0;"><strong>Warning:</strong> This journal entry is unbalanced (difference €${escapeHtml(formatAmount(Math.abs(journalSummary.diff)))}).</div>`
            : '';

        openModal({
            title: 'Approve & Execute Change',
            confirmLabel: 'Approve & Execute',
            confirmClass: 'btn-approve',
            bodyHtml: `
                ${getEnvWarningHtml()}
                ${unbalancedWarn}
                <div class="modal-summary">${summaryRows.join('')}</div>
                <p style="font-size: 13px; color: var(--text-secondary);">Approving will immediately send this write request to e-Financials.</p>
            `,
            onSubmit: async () => {
                setModalSubmitting(true, 'Executing…');
                try {
                    const { res, data } = await apiFetch(`/api/changes/${encodeURIComponent(changeId)}/approve`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({}),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.details || data?.error || 'Failed to approve change');
                    }
                    closeModal({ force: true });
                    showToast('Change approved and executed.', 'success');
                    state.balancesLoaded = false; // Refresh balances on next visit
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Approval failed: ${err.message}`, 'error', 7000);
                    await loadChangesets({ silent: true });
                }
            },
        });
    }

    function openRejectChangeModal(changeId, changesetId) {
        const change = findChangeInCache(changesetId, changeId);
        const apiPath = change ? String(change.path || '').replace(/^\/proxy/, '') : '';
        const method = change ? String(change.method || 'POST').toUpperCase() : '';

        openModal({
            title: 'Reject Change',
            confirmLabel: 'Reject Change',
            confirmClass: 'btn-danger',
            focusSelector: '#modal-reason',
            bodyHtml: `
                ${change ? `<div class="modal-summary"><div class="modal-summary-row"><span class="modal-summary-label">Request</span><span class="modal-summary-val"><code>${escapeHtml(method)} ${escapeHtml(apiPath)}</code></span></div></div>` : ''}
                <div class="form-group">
                    <label for="modal-reason">Rejection reason (optional)</label>
                    <textarea id="modal-reason" rows="3" placeholder="Explain why this change is rejected…"></textarea>
                    <span class="form-hint">Recorded in the audit trail. Nothing is sent to e-Financials.</span>
                </div>
            `,
            onSubmit: async () => {
                const reason = document.getElementById('modal-reason')?.value || '';
                setModalSubmitting(true, 'Rejecting…');
                try {
                    const { res, data } = await apiFetch(`/api/changes/${encodeURIComponent(changeId)}/reject`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ reason }),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to reject change');
                    }
                    closeModal({ force: true });
                    showToast('Change rejected.', 'info');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Rejection failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openApproveChangesetModal(changesetId) {
        const cs = state.changesets.find(c => c.id === changesetId);
        if (!cs) return;
        const pendingCount = cs.pendingCount ?? cs.changesCount;

        openModal({
            title: 'Approve Entire Changeset',
            confirmLabel: `Approve & Execute (${pendingCount})`,
            confirmClass: 'btn-approve',
            bodyHtml: `
                ${getEnvWarningHtml()}
                ${cs.hasUnbalanced ? '<div class="alert alert-danger" style="margin:0;"><strong>Warning:</strong> This changeset contains an unbalanced journal entry.</div>' : ''}
                <div class="modal-summary">
                    <div class="modal-summary-row"><span class="modal-summary-label">Changeset</span><span class="modal-summary-val">${escapeHtml(cs.name)}</span></div>
                    <div class="modal-summary-row"><span class="modal-summary-label">Pending changes</span><span class="modal-summary-val">${pendingCount}</span></div>
                    ${cs.totalAmount !== null && cs.totalAmount !== undefined ? `<div class="modal-summary-row"><span class="modal-summary-label">Journal total</span><span class="modal-summary-val">€${escapeHtml(formatAmount(cs.totalAmount))}</span></div>` : ''}
                </div>
                <p style="font-size: 13px; color: var(--text-secondary);">All pending changes in this changeset will be executed sequentially against e-Financials.</p>
            `,
            onSubmit: async () => {
                setModalSubmitting(true, 'Executing…');
                try {
                    const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(changesetId)}/approve`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({}),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    closeModal({ force: true });
                    state.balancesLoaded = false;

                    if (data && Array.isArray(data.results) && !data.success) {
                        const failed = data.results.filter(r => !r.success);
                        const ok = data.results.length - failed.length;
                        showToast(
                            `${ok} succeeded, ${failed.length} failed. Error details are expanded below.`,
                            'warning',
                            8000
                        );
                        if (state.filter === 'pending') {
                            state.filter = 'failed';
                            state.userPickedFilter = true;
                        }
                        state.expandedChangesets.add(changesetId);
                    } else if (!res.ok || !data?.success) {
                        throw new Error(data?.error || data?.message || 'Failed to approve changeset');
                    } else {
                        showToast(`Approved and executed ${pendingCount} ${pendingCount === 1 ? 'change' : 'changes'}.`, 'success');
                    }

                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Approval failed: ${err.message}`, 'error', 7000);
                    await loadChangesets({ silent: true });
                }
            },
        });
    }

    function openRejectChangesetModal(changesetId) {
        const cs = state.changesets.find(c => c.id === changesetId);
        if (!cs) return;
        const pendingCount = cs.pendingCount ?? cs.changesCount;

        openModal({
            title: 'Reject Entire Changeset',
            confirmLabel: `Reject All (${pendingCount})`,
            confirmClass: 'btn-danger',
            focusSelector: '#modal-reason',
            bodyHtml: `
                <div class="modal-summary">
                    <div class="modal-summary-row"><span class="modal-summary-label">Changeset</span><span class="modal-summary-val">${escapeHtml(cs.name)}</span></div>
                    <div class="modal-summary-row"><span class="modal-summary-label">Pending changes</span><span class="modal-summary-val">${pendingCount}</span></div>
                </div>
                <div class="form-group">
                    <label for="modal-reason">Rejection reason (optional)</label>
                    <textarea id="modal-reason" rows="3" placeholder="Explain why this changeset is rejected…"></textarea>
                </div>
            `,
            onSubmit: async () => {
                const reason = document.getElementById('modal-reason')?.value || '';
                setModalSubmitting(true, 'Rejecting…');
                try {
                    const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(changesetId)}/reject`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ reason }),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to reject changeset');
                    }
                    closeModal({ force: true });
                    showToast('Changeset rejected.', 'info');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Rejection failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openDeleteChangesetModal(changesetId) {
        const cs = state.changesets.find(c => c.id === changesetId);
        if (!cs) return;

        openModal({
            title: 'Delete Changeset',
            confirmLabel: 'Delete Permanently',
            confirmClass: 'btn-danger',
            bodyHtml: `
                <div class="modal-summary">
                    <div class="modal-summary-row"><span class="modal-summary-label">Changeset</span><span class="modal-summary-val">${escapeHtml(cs.name)}</span></div>
                    <div class="modal-summary-row"><span class="modal-summary-label">Status</span><span class="modal-summary-val">${escapeHtml(cs.status)}</span></div>
                    <div class="modal-summary-row"><span class="modal-summary-label">Captured changes</span><span class="modal-summary-val">${cs.changesCount}</span></div>
                </div>
                <p style="font-size: 13px; color: var(--text-secondary);">This permanently removes the changeset and its local audit records from SQLite. Changes already executed in e-Financials are not affected.</p>
            `,
            onSubmit: async () => {
                setModalSubmitting(true, 'Deleting…');
                try {
                    const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(changesetId)}`, {
                        method: 'DELETE',
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to delete changeset');
                    }
                    state.expandedChangesets.delete(changesetId);
                    state.changesetDetailsCache.delete(changesetId);
                    closeModal({ force: true });
                    showToast('Changeset deleted.', 'info');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Delete failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openBulkDeleteModal() {
        const count = state.changesets.length;
        if (count === 0) return;
        const scopeLabel = state.filter === 'all'
            ? `all ${count} changesets`
            : `all ${count} ${state.filter} changesets`;

        openModal({
            title: 'Clear Changesets',
            confirmLabel: `Delete ${count} ${count === 1 ? 'Changeset' : 'Changesets'}`,
            confirmClass: 'btn-danger',
            bodyHtml: `
                <div class="alert alert-warning" style="margin:0;">
                    You are about to permanently delete <strong>${escapeHtml(scopeLabel)}</strong> and their captured changes from the local database.
                </div>
                <p style="font-size: 13px; color: var(--text-secondary);">This cannot be undone. Entries already executed in e-Financials remain untouched.</p>
            `,
            onSubmit: async () => {
                setModalSubmitting(true, 'Deleting…');
                try {
                    const query = state.filter === 'all' ? '' : `?status=${encodeURIComponent(state.filter)}`;
                    const { res, data } = await apiFetch(`/api/changesets${query}`, { method: 'DELETE' });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to delete changesets');
                    }
                    closeModal({ force: true });
                    showToast(data.message || 'Changesets deleted.', 'info');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Delete failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openCreateChangesetModal() {
        openModal({
            title: 'Create Changeset',
            confirmLabel: 'Create Changeset',
            confirmClass: 'btn-primary',
            focusSelector: '#modal-cs-name',
            bodyHtml: `
                <div class="form-group">
                    <label for="modal-cs-name">Name</label>
                    <input type="text" id="modal-cs-name" required placeholder="e.g. Month-end closing — November">
                </div>
                <div class="form-group">
                    <label for="modal-cs-desc">Description (optional)</label>
                    <textarea id="modal-cs-desc" rows="3" placeholder="Brief summary of changes grouped in this changeset…"></textarea>
                </div>
            `,
            onSubmit: async () => {
                const name = (document.getElementById('modal-cs-name')?.value || '').trim();
                const description = (document.getElementById('modal-cs-desc')?.value || '').trim();
                if (!name) {
                    showToast('Changeset name is required.', 'warning');
                    return;
                }
                setModalSubmitting(true, 'Creating…');
                try {
                    const { res, data } = await apiFetch('/api/changesets', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name, description: description || undefined }),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to create changeset');
                    }
                    closeModal({ force: true });
                    showToast(`Created changeset "${name}".`, 'success');
                    state.filter = 'pending';
                    state.userPickedFilter = true;
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Create failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openEditChangeModal(changeId, changesetId) {
        const change = findChangeInCache(changesetId, changeId);
        if (!change) return;
        const prettyBody = change.body ? JSON.stringify(safeJsonParse(change.body) ?? change.body, null, 2) : '';

        openModal({
            title: 'Edit Change Payload',
            confirmLabel: 'Save Changes',
            confirmClass: 'btn-primary',
            focusSelector: '#modal-edit-body',
            bodyHtml: `
                <div class="form-group">
                    <label for="modal-edit-path">Endpoint Path</label>
                    <input type="text" id="modal-edit-path" value="${escapeAttr(change.path)}" required>
                </div>
                <div class="form-group">
                    <label for="modal-edit-body">JSON Body (leave empty for bodyless request)</label>
                    <textarea id="modal-edit-body" rows="12" style="font-family: monospace; font-size: 12px;">${escapeHtml(prettyBody)}</textarea>
                </div>
            `,
            onSubmit: async () => {
                const pathVal = (document.getElementById('modal-edit-path')?.value || '').trim();
                const bodyText = (document.getElementById('modal-edit-body')?.value || '').trim();
                let parsedBody = null;
                if (bodyText) {
                    try {
                        parsedBody = JSON.parse(bodyText);
                    } catch {
                        showToast('Body must be valid JSON.', 'warning');
                        return;
                    }
                }
                setModalSubmitting(true, 'Saving…');
                try {
                    const { res, data } = await apiFetch(`/api/changes/${encodeURIComponent(changeId)}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ path: pathVal, body: parsedBody }),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to update change');
                    }
                    closeModal({ force: true });
                    showToast('Change payload updated.', 'success');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Update failed: ${err.message}`, 'error');
                }
            },
        });
    }

    async function retryChange(changeId) {
        try {
            const { res, data } = await apiFetch(`/api/changes/${encodeURIComponent(changeId)}/retry`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            if (handleAuthError(res, data)) return;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || 'Failed to retry change');
            }
            showToast('Change reset to pending.', 'success');
            if (state.filter === 'failed') {
                state.filter = 'pending';
                state.userPickedFilter = true;
            }
            await loadChangesets({ silent: true });
        } catch (err) {
            showToast(`Retry failed: ${err.message}`, 'error');
        }
    }

    async function retryChangeset(changesetId) {
        try {
            const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(changesetId)}/retry`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            if (handleAuthError(res, data)) return;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || 'Failed to retry changeset');
            }
            showToast(data.message || 'Failed changes reset to pending.', 'success');
            if (state.filter === 'failed') {
                state.filter = 'pending';
                state.userPickedFilter = true;
            }
            state.expandedChangesets.add(changesetId);
            await loadChangesets({ silent: true });
        } catch (err) {
            showToast(`Retry failed: ${err.message}`, 'error');
        }
    }

    function openMoveChangeModal(changeId, currentChangesetId) {
        const targets = state.changesets.filter(cs => cs.status === 'pending' && cs.id !== currentChangesetId);
        if (targets.length === 0) {
            showToast('No other pending changesets available.', 'info');
            return;
        }
        const optionsHtml = targets
            .map(cs => `<option value="${escapeAttr(cs.id)}">${escapeHtml(cs.name)} (${cs.changesCount} changes)</option>`)
            .join('');

        openModal({
            title: 'Move Change to Changeset',
            confirmLabel: 'Move Change',
            confirmClass: 'btn-primary',
            focusSelector: '#modal-target-cs',
            bodyHtml: `
                <div class="form-group">
                    <label for="modal-target-cs">Destination changeset</label>
                    <select id="modal-target-cs">${optionsHtml}</select>
                </div>
            `,
            onSubmit: async () => {
                const targetId = document.getElementById('modal-target-cs')?.value;
                if (!targetId) return;
                setModalSubmitting(true, 'Moving…');
                try {
                    const { res, data } = await apiFetch(`/api/changesets/${encodeURIComponent(targetId)}/changes`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ changeIds: [changeId] }),
                    });
                    if (handleAuthError(res, data)) {
                        setModalSubmitting(false);
                        return;
                    }
                    if (!res.ok || !data?.success) {
                        throw new Error(data?.error || 'Failed to move change');
                    }
                    state.expandedChangesets.add(targetId);
                    closeModal({ force: true });
                    showToast('Change moved to changeset.', 'success');
                    await loadChangesets({ silent: true });
                } catch (err) {
                    setModalSubmitting(false);
                    showToast(`Move failed: ${err.message}`, 'error');
                }
            },
        });
    }

    function openAuthModal() {
        const existing = getAuthToken();
        openModal({
            title: 'Proxy Authentication Token',
            confirmLabel: 'Save Token',
            confirmClass: 'btn-primary',
            focusSelector: '#modal-auth-token',
            bodyHtml: `
                <div class="form-group">
                    <label for="modal-auth-token">X-Proxy-Token</label>
                    <input type="password" id="modal-auth-token" value="${escapeAttr(existing)}" autocomplete="off" placeholder="Enter PROXY_AUTH_TOKEN…">
                    <span class="form-hint">Stored locally in this browser's <code>localStorage</code> and sent on write/approval requests. Leave blank to clear.</span>
                </div>
            `,
            onSubmit: async () => {
                const val = document.getElementById('modal-auth-token')?.value || '';
                setAuthToken(val);
                closeModal({ force: true });
                showToast(val.trim() ? 'Authentication token saved.' : 'Authentication token cleared.', 'info');
            },
        });
    }

    // -------------------------------------------------------------------------
    // Chart of Accounts & Balances
    // -------------------------------------------------------------------------
    function setBalancePeriod(period, { autoLoad = true } = {}) {
        const startInput = document.getElementById('balance-start-date');
        const endInput = document.getElementById('balance-end-date');
        const today = new Date();

        state.balancesPeriod = period;
        document.querySelectorAll('.preset-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.period === period);
        });

        let startDate;
        let endDate;
        if (period === 'ytd') {
            startDate = new Date(today.getFullYear(), 0, 1);
            endDate = today;
        } else if (period === 'prev-month') {
            startDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
            endDate = new Date(today.getFullYear(), today.getMonth(), 0);
        } else if (period === 'prev-fy') {
            startDate = new Date(today.getFullYear() - 1, 0, 1);
            endDate = new Date(today.getFullYear() - 1, 11, 31);
        } else {
            return;
        }

        startInput.value = formatLocalISODate(startDate);
        endInput.value = formatLocalISODate(endDate);

        if (autoLoad) {
            loadAccountBalances();
        }
    }

    async function loadAccountBalances() {
        const startDate = document.getElementById('balance-start-date').value;
        const endDate = document.getElementById('balance-end-date').value;
        const loadingEl = document.getElementById('accounts-loading');
        const errorEl = document.getElementById('accounts-error');
        const warnEl = document.getElementById('accounts-warning');
        const summaryEl = document.getElementById('accounts-summary');
        const tableWrap = document.getElementById('accounts-table-wrap');
        const refreshBtn = document.getElementById('accounts-refresh-btn');

        errorEl.classList.add('hidden');
        warnEl.classList.add('hidden');

        if (!startDate || !endDate) {
            errorEl.textContent = 'Please select both start and end dates.';
            errorEl.classList.remove('hidden');
            return;
        }
        if (startDate > endDate) {
            errorEl.textContent = 'Start date must be on or before end date.';
            errorEl.classList.remove('hidden');
            return;
        }

        loadingEl.classList.remove('hidden');
        tableWrap.classList.add('hidden');
        summaryEl.classList.add('hidden');
        refreshBtn.disabled = true;
        refreshBtn.textContent = 'Loading…';

        try {
            const url = `/api/account-balances?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}&includeDimensions=true`;
            const { res, data } = await apiFetch(url);
            if (!res.ok || !data?.success || !Array.isArray(data.balances)) {
                throw new Error(data?.details || data?.error || 'Failed to load account balances');
            }

            state.balancesData = data;
            state.balancesLoaded = true;
            loadingEl.classList.add('hidden');
            renderAccountBalances();
        } catch (err) {
            loadingEl.classList.add('hidden');
            errorEl.textContent = `Failed to load balances: ${err.message}`;
            errorEl.classList.remove('hidden');
        } finally {
            refreshBtn.disabled = false;
            refreshBtn.textContent = '↻ Refresh Balances';
        }
    }

    function matchesAccountClass(code, filter) {
        if (filter === 'all') return true;
        const first = String(code || '').charAt(0);
        if (filter === '5-6') return first === '5' || first === '6';
        return first === filter;
    }

    function renderAccountBalances() {
        const data = state.balancesData;
        const summaryEl = document.getElementById('accounts-summary');
        const warnEl = document.getElementById('accounts-warning');
        const tableWrap = document.getElementById('accounts-table-wrap');

        if (!data) return;

        if (data.skippedJournals > 0 || data.openingBalancesConfigured === false) {
            const notes = [];
            if (data.skippedJournals > 0) {
                notes.push(`${data.skippedJournals} ${data.skippedJournals === 1 ? 'journal was' : 'journals were'} skipped because of a missing or invalid effective date.`);
            }
            if (data.openingBalancesConfigured === false) {
                notes.push('Computed from listed journal entries only — opening balances carried into e-arveldaja are not exposed by its API. If balances differ, expand "Opening Balances" above to auto-detect or add them.');
            }
            warnEl.textContent = notes.join(' ');
            warnEl.classList.remove('hidden');
        } else {
            warnEl.classList.add('hidden');
        }

        const query = state.accountsSearch.trim().toLowerCase();
        const hideZero = state.hideZeroBalances;
        const allBalances = data.balances || [];

        const filtered = allBalances.filter(acc => {
            if (!matchesAccountClass(acc.accountNumber, state.accountsClassFilter)) return false;

            if (hideZero) {
                const hasNonZeroAcc = acc.closingBalance !== 0 || acc.openingBalance !== 0 || acc.totalChange !== 0;
                const hasNonZeroDim = Array.isArray(acc.dimensions) && acc.dimensions.some(
                    d => d.closingBalance !== 0 || d.openingBalance !== 0 || d.totalChange !== 0
                );
                if (!hasNonZeroAcc && !hasNonZeroDim) return false;
            }

            if (query) {
                const inCode = String(acc.accountNumber || '').toLowerCase().includes(query);
                const inName = String(acc.accountName || '').toLowerCase().includes(query);
                const inDim = Array.isArray(acc.dimensions) && acc.dimensions.some(
                    d => String(d.name || '').toLowerCase().includes(query)
                );
                if (!inCode && !inName && !inDim) return false;
            }

            return true;
        });

        // Trial balance check across ALL accounts (debit - credit should sum to ~0)
        const trialBalanceNet = Math.round(allBalances.reduce((s, b) => s + (b.closingBalance || 0), 0) * 100) / 100;
        const tbBalanced = Math.abs(trialBalanceNet) < 0.01;

        summaryEl.innerHTML = `
            <span><strong>Period:</strong> ${escapeHtml(data.period.startDate)} to ${escapeHtml(data.period.endDate)}</span>
            <span><strong>Showing:</strong> ${filtered.length} of ${allBalances.length} accounts</span>
            <span><strong>Journals processed:</strong> ${data.totalJournalsProcessed ?? 0}</span>
            <span><strong>Trial balance net:</strong> <code style="font-weight:700;">€${escapeHtml(formatAmount(trialBalanceNet))}</code> ${tbBalanced ? '✓' : '⚠'}</span>
        `;
        summaryEl.classList.remove('hidden');

        if (filtered.length === 0) {
            tableWrap.innerHTML = `<div class="empty-state"><h3>No matching accounts</h3><p>Try clearing the search query, changing the account class, or unchecking "Hide zero balances".</p></div>`;
            tableWrap.classList.remove('hidden');
            return;
        }

        const rowsHtml = filtered.map(acc => {
            const code = String(acc.accountNumber);
            const visibleDims = (acc.dimensions || []).filter(d => {
                if (hideZero && d.closingBalance === 0 && d.openingBalance === 0 && d.totalChange === 0) {
                    return false;
                }
                return true;
            });
            const hasDims = visibleDims.length > 0;
            const isDimOpen = state.expandedAccountDims.has(code);

            let html = `
                <tr class="account-row">
                    <td>
                        ${hasDims
                            ? `<button type="button" class="dim-expand-btn" data-action="toggle-dimensions" data-account="${escapeAttr(code)}" aria-expanded="${isDimOpen}" title="Toggle ${visibleDims.length} ${visibleDims.length === 1 ? 'dimension' : 'dimensions'}">${isDimOpen ? '▼' : '▶'}</button>`
                            : '<span class="dim-spacer"></span>'}
                        <span class="account-code-main">${escapeHtml(code)}</span>
                    </td>
                    <td>
                        <strong>${escapeHtml(acc.accountName)}</strong>
                        ${hasDims ? `<span class="dim-tag">${visibleDims.length} ${visibleDims.length === 1 ? 'dim' : 'dims'}</span>` : ''}
                    </td>
                    <td class="num ${acc.openingBalance === 0 ? 'balance-zero' : ''}">${escapeHtml(formatAmount(acc.openingBalance))}</td>
                    <td class="num ${acc.totalChange === 0 ? 'balance-zero' : ''}">${acc.totalChange > 0 ? '+' : ''}${escapeHtml(formatAmount(acc.totalChange))}</td>
                    <td class="num ${acc.closingBalance === 0 ? 'balance-zero' : ''}"><strong>${escapeHtml(formatAmount(acc.closingBalance))}</strong></td>
                </tr>
            `;

            if (hasDims && isDimOpen) {
                for (const dim of visibleDims) {
                    html += `
                        <tr class="dimension-row">
                            <td><span class="dim-spacer"></span></td>
                            <td style="padding-left: 24px;">↳ ${escapeHtml(dim.name)}</td>
                            <td class="num ${dim.openingBalance === 0 ? 'balance-zero' : ''}">${escapeHtml(formatAmount(dim.openingBalance))}</td>
                            <td class="num ${dim.totalChange === 0 ? 'balance-zero' : ''}">${dim.totalChange > 0 ? '+' : ''}${escapeHtml(formatAmount(dim.totalChange))}</td>
                            <td class="num ${dim.closingBalance === 0 ? 'balance-zero' : ''}">${escapeHtml(formatAmount(dim.closingBalance))}</td>
                        </tr>
                    `;
                }
            }

            return html;
        }).join('');

        tableWrap.innerHTML = `
            <table class="accounts-table">
                <thead>
                    <tr>
                        <th style="width: 130px;">Code</th>
                        <th>Account Name</th>
                        <th class="num">Opening (€)</th>
                        <th class="num">Period Change (€)</th>
                        <th class="num">Closing (€)</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        `;
        tableWrap.classList.remove('hidden');
    }

    // -------------------------------------------------------------------------
    // Opening Balances (local proxy store + INITIAL journal auto-discovery)
    // -------------------------------------------------------------------------
    function toggleOpeningBalancesPanel() {
        state.openingBalancesOpen = !state.openingBalancesOpen;
        const panel = document.getElementById('opening-balances-panel');
        const btn = document.getElementById('ob-toggle-btn');
        const body = document.getElementById('ob-body');
        panel.classList.toggle('open', state.openingBalancesOpen);
        btn.setAttribute('aria-expanded', String(state.openingBalancesOpen));
        body.classList.toggle('hidden', !state.openingBalancesOpen);
    }

    function showOpeningBalanceError(message) {
        const errorEl = document.getElementById('ob-error');
        errorEl.textContent = message || '';
        errorEl.classList.toggle('hidden', !message);
    }

    async function loadOpeningBalancesList() {
        const badge = document.getElementById('ob-badge');
        const tableWrap = document.getElementById('ob-table-wrap');
        try {
            showOpeningBalanceError('');
            await ensureAccountsCache();
            const { res, data } = await apiFetch('/api/opening-balances');
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || 'Failed to load opening balances');
            }

            state.openingBalancesLoaded = true;
            const list = data.balances || [];
            if (list.length === 0) {
                tableWrap.innerHTML = '';
                tableWrap.classList.add('hidden');
                badge.textContent = '(none configured)';
                badge.classList.remove('unbalanced');
                return;
            }

            const total = Number(data.total || 0);
            const isUnbalanced = Math.abs(total) >= 0.01;
            const rowsHtml = list.map(b => {
                const name = getAccountName(b.account);
                return `
                    <tr>
                        <td>
                            <span class="account-code-main">${escapeHtml(b.account)}</span>
                            ${name ? `<span class="account-name-sub">${escapeHtml(name)}</span>` : ''}
                        </td>
                        <td class="num">${escapeHtml(formatAmount(b.amount))}</td>
                        <td style="width: 48px; text-align: right;">
                            <button type="button" class="btn btn-ghost-danger btn-sm" data-action="remove-opening-balance" data-account="${escapeAttr(b.account)}" title="Remove opening balance">✕</button>
                        </td>
                    </tr>
                `;
            }).join('');

            tableWrap.innerHTML = `
                <table class="ob-table">
                    <thead>
                        <tr>
                            <th>Account</th>
                            <th class="num">Amount (€)</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rowsHtml}
                        <tr>
                            <td><strong>Sum</strong></td>
                            <td class="num"><strong>${escapeHtml(formatAmount(total))}</strong></td>
                            <td></td>
                        </tr>
                    </tbody>
                </table>
            `;
            tableWrap.classList.remove('hidden');

            badge.textContent = `(${list.length} ${list.length === 1 ? 'account' : 'accounts'}${isUnbalanced ? `, sum €${formatAmount(total)} — should be 0.00` : ''})`;
            badge.classList.toggle('unbalanced', isUnbalanced);
        } catch (err) {
            showOpeningBalanceError(`Failed to load opening balances: ${err.message}`);
        }
    }

    async function detectOpeningBalances() {
        const journalIdInput = document.getElementById('ob-journal-id');
        const statusEl = document.getElementById('ob-detect-status');
        const btn = document.getElementById('ob-detect-btn');
        const rawId = journalIdInput.value.trim();

        showOpeningBalanceError('');
        btn.disabled = true;
        statusEl.textContent = rawId
            ? 'Fetching journal…'
            : 'Scanning for INITIAL journal — this can take up to a minute…';

        try {
            const { res, data } = await apiFetch('/api/opening-balances/discover', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(rawId ? { journalId: Number(rawId) } : {}),
            });
            if (handleAuthError(res, data)) {
                statusEl.textContent = '';
                return;
            }
            if (!res.ok || !data?.success) {
                throw new Error(data?.details || data?.error || 'Discovery failed');
            }

            const count = data.balances?.length ?? 0;
            statusEl.textContent = `Found journal ${data.journal.number} "${data.journal.title}" (${data.journal.effectiveDate}) — ${count} ${count === 1 ? 'account' : 'accounts'} stored.`;
            journalIdInput.value = '';
            showToast(`Stored ${count} opening ${count === 1 ? 'balance' : 'balances'} from INITIAL journal.`, 'success');
            await loadOpeningBalancesList();
            await loadAccountBalances();
        } catch (err) {
            statusEl.textContent = '';
            showOpeningBalanceError(`Detection failed: ${err.message}`);
        } finally {
            btn.disabled = false;
        }
    }

    async function saveOpeningBalance() {
        const accountInput = document.getElementById('ob-account');
        const amountInput = document.getElementById('ob-amount');
        const saveBtn = document.getElementById('ob-save-btn');
        const account = accountInput.value.trim();
        const amount = parseFloat(amountInput.value);

        if (!account) {
            showOpeningBalanceError('Account code is required.');
            return;
        }
        if (!Number.isFinite(amount)) {
            showOpeningBalanceError('Amount must be a valid number.');
            return;
        }

        showOpeningBalanceError('');
        saveBtn.disabled = true;
        try {
            const { res, data } = await apiFetch(`/api/opening-balances/${encodeURIComponent(account)}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ amount }),
            });
            if (handleAuthError(res, data)) return;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || 'Failed to save opening balance');
            }

            accountInput.value = '';
            amountInput.value = '';
            showToast(`Saved opening balance for account ${account}.`, 'success', 2500);
            await loadOpeningBalancesList();
            await loadAccountBalances();
        } catch (err) {
            showOpeningBalanceError(`Failed to save: ${err.message}`);
        } finally {
            saveBtn.disabled = false;
        }
    }

    async function removeOpeningBalance(account) {
        if (!account) return;
        showOpeningBalanceError('');
        try {
            const { res, data } = await apiFetch(`/api/opening-balances/${encodeURIComponent(account)}`, {
                method: 'DELETE',
            });
            if (handleAuthError(res, data)) return;
            if (!res.ok || !data?.success) {
                throw new Error(data?.error || 'Failed to remove opening balance');
            }
            showToast(`Removed opening balance for account ${account}.`, 'info', 2500);
            await loadOpeningBalancesList();
            await loadAccountBalances();
        } catch (err) {
            showOpeningBalanceError(`Failed to remove: ${err.message}`);
        }
    }

    // -------------------------------------------------------------------------
    // Company & Bank Accounts
    // -------------------------------------------------------------------------
    async function loadCompanyInfo() {
        const loadingEl = document.getElementById('company-loading');
        const errorEl = document.getElementById('company-error');
        const contentEl = document.getElementById('company-content');

        errorEl.classList.add('hidden');
        loadingEl.classList.remove('hidden');

        try {
            const { res, data } = await apiFetch('/api/company');
            if (!res.ok || !data?.success || !data.company) {
                throw new Error(data?.details || data?.error || 'Failed to load company information');
            }

            state.companyData = data.company;
            document.getElementById('company-name').textContent = data.company.name || 'Company Information';

            // Populate compact header company pill
            if (data.company.name) {
                document.getElementById('header-company-name').textContent = data.company.name;
                document.getElementById('header-company-btn').classList.remove('hidden');
            }

            loadingEl.classList.add('hidden');
            renderCompanyInfo();
            contentEl.classList.remove('hidden');
        } catch (err) {
            loadingEl.classList.add('hidden');
            errorEl.textContent = `Could not load company information: ${err.message}`;
            errorEl.classList.remove('hidden');
        }
    }

    function renderCompanyInfo() {
        const company = state.companyData;
        if (!company) return;

        const fields = [
            ['Address', company.address],
            ['Email', company.email],
            ['Phone', company.phone],
            ['Website', company.website],
            ['VAT Number', company.vatNumber],
            ['Tax Ref Number', company.taxNumber],
        ].filter(([, val]) => Boolean(val));

        const fieldsHtml = fields
            .map(([label, val]) => `
                <div class="company-field">
                    <span class="company-field-label">${escapeHtml(label)}</span>
                    <span class="company-field-value">${escapeHtml(val)}</span>
                </div>
            `)
            .join('');

        const banks = Array.isArray(company.bankAccounts) ? company.bankAccounts : [];
        const banksHtml = banks.length > 0
            ? `
                <div class="bank-section">
                    <button type="button" class="bank-section-toggle" data-action="toggle-banks" aria-expanded="${state.bankAccountsOpen}">
                        <span>Bank Accounts (${banks.length})</span>
                        <span>${state.bankAccountsOpen ? '▼' : '▶'}</span>
                    </button>
                    <div class="bank-list ${state.bankAccountsOpen ? '' : 'hidden'}">
                        ${banks.map(ba => {
                            const bankName = ba.account_name_est || ba.account_name_eng || 'Bank Account';
                            const iban = ba.iban_code || ba.account_no || '';
                            return `
                                <div class="bank-item">
                                    <span class="bank-name">${escapeHtml(bankName)}</span>
                                    <div class="bank-iban-group">
                                        <span class="bank-iban">${escapeHtml(iban)}</span>
                                        ${iban ? `<button type="button" class="btn btn-ghost btn-sm" data-action="copy-text" data-copy="${escapeAttr(iban)}">Copy</button>` : ''}
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>
                </div>
            `
            : '';

        document.getElementById('company-content').innerHTML = `
            <div class="company-grid">${fieldsHtml || '<p style="color:var(--text-muted);">No company metadata available.</p>'}</div>
            ${banksHtml}
        `;
    }

    // -------------------------------------------------------------------------
    // Event Delegation & Bindings
    // -------------------------------------------------------------------------
    document.addEventListener('click', async (event) => {
        const trigger = event.target.closest('[data-action]');
        if (!trigger) {
            if (event.target === document.getElementById('modal-overlay')) {
                closeModal();
            }
            return;
        }

        const action = trigger.dataset.action;

        switch (action) {
            case 'switch-tab':
                switchTab(trigger.dataset.tab);
                break;

            case 'open-auth-modal':
                openAuthModal();
                break;

            case 'manual-refresh':
                if (state.activeTab === 'review') {
                    await loadChangesets({ silent: true });
                    showToast('Refreshed review queue.', 'info', 2000);
                } else if (state.activeTab === 'accounts') {
                    await loadAccountBalances();
                } else if (state.activeTab === 'company') {
                    await loadCompanyInfo();
                }
                break;

            case 'filter-changesets': {
                const nextFilter = trigger.dataset.filter;
                if (nextFilter && nextFilter !== state.filter) {
                    state.filter = nextFilter;
                    state.userPickedFilter = true;
                    await loadChangesets();
                }
                break;
            }

            case 'open-create-changeset':
                openCreateChangesetModal();
                break;

            case 'bulk-delete':
                openBulkDeleteModal();
                break;

            case 'toggle-changeset':
                await toggleChangeset(trigger.dataset.changesetId);
                break;

            case 'approve-changeset':
                openApproveChangesetModal(trigger.dataset.changesetId);
                break;

            case 'reject-changeset':
                openRejectChangesetModal(trigger.dataset.changesetId);
                break;

            case 'delete-changeset':
                openDeleteChangesetModal(trigger.dataset.changesetId);
                break;

            case 'approve-change':
                openApproveChangeModal(trigger.dataset.changeId, trigger.dataset.changesetId);
                break;

            case 'reject-change':
                openRejectChangeModal(trigger.dataset.changeId, trigger.dataset.changesetId);
                break;

            case 'move-change':
                openMoveChangeModal(trigger.dataset.changeId, trigger.dataset.changesetId);
                break;

            case 'edit-change':
                openEditChangeModal(trigger.dataset.changeId, trigger.dataset.changesetId);
                break;

            case 'retry-change':
                await retryChange(trigger.dataset.changeId);
                break;

            case 'retry-changeset':
                await retryChangeset(trigger.dataset.changesetId);
                break;

            case 'close-modal':
                closeModal();
                break;

            case 'set-period':
                setBalancePeriod(trigger.dataset.period, { autoLoad: trigger.dataset.period !== 'custom' });
                break;

            case 'refresh-balances':
                await loadAccountBalances();
                break;

            case 'filter-account-class':
                state.accountsClassFilter = trigger.dataset.class || 'all';
                document.querySelectorAll('.class-pill').forEach(btn => {
                    btn.classList.toggle('active', btn.dataset.class === state.accountsClassFilter);
                });
                renderAccountBalances();
                break;

            case 'toggle-dimensions': {
                const code = trigger.dataset.account;
                if (state.expandedAccountDims.has(code)) {
                    state.expandedAccountDims.delete(code);
                } else {
                    state.expandedAccountDims.add(code);
                }
                renderAccountBalances();
                break;
            }

            case 'toggle-opening-balances':
                toggleOpeningBalancesPanel();
                break;

            case 'detect-opening-balances':
                await detectOpeningBalances();
                break;

            case 'remove-opening-balance':
                await removeOpeningBalance(trigger.dataset.account);
                break;

            case 'refresh-company':
                await loadCompanyInfo();
                break;

            case 'toggle-banks':
                state.bankAccountsOpen = !state.bankAccountsOpen;
                renderCompanyInfo();
                break;

            case 'copy-text': {
                const text = trigger.dataset.copy || '';
                try {
                    await navigator.clipboard.writeText(text);
                    showToast('Copied to clipboard.', 'success', 2000);
                } catch {
                    showToast('Could not copy to clipboard.', 'warning', 2500);
                }
                break;
            }
        }
    });

    document.getElementById('modal-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        if (state.modal && !state.modal.submitting && typeof state.modal.onSubmit === 'function') {
            await state.modal.onSubmit();
        }
    });

    document.getElementById('ob-add-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        await saveOpeningBalance();
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && state.modal) {
            closeModal();
        }
    });

    // Accounts controls listeners
    document.getElementById('accounts-search').addEventListener('input', (event) => {
        state.accountsSearch = event.target.value;
        renderAccountBalances();
    });

    document.getElementById('hide-zero-balances').addEventListener('change', (event) => {
        state.hideZeroBalances = event.target.checked;
        renderAccountBalances();
    });

    ['balance-start-date', 'balance-end-date'].forEach(id => {
        document.getElementById(id).addEventListener('change', () => {
            state.balancesPeriod = 'custom';
            document.querySelectorAll('.preset-btn').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.period === 'custom');
            });
        });
    });

    // -------------------------------------------------------------------------
    // Bootstrap
    // -------------------------------------------------------------------------
    async function init() {
        state.deepLinkId = parseDeepLinkFromPath();
        setBalancePeriod('ytd', { autoLoad: false });

        // Kick off non-blocking status + company + accounts cache alongside primary queue
        loadServerStatus();
        loadCompanyInfo();
        ensureAccountsCache();

        await loadChangesets();

        // Silent background polling every 30s — pauses when modal is open, tab hidden,
        // or the reviewer is selecting text inside the queue.
        setInterval(() => {
            if (document.hidden || state.modal || state.activeTab !== 'review') return;
            const sel = window.getSelection?.()?.toString();
            if (sel && sel.trim().length > 0) return;
            loadChangesets({ silent: true });
        }, 30000);
    }

    init();
})();
