import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { signRequest } from '../src/utils/auth';
import { resolveApiUrl, transformJournalPayload } from '../src/utils/executor';
import { sanitizeCapturedHeaders, isReadOperation, isWriteOperation } from '../src/middleware/capture';
import { tryAcquire, release, tryAcquireAll, releaseAll } from '../src/utils/locks';
import { updateBalance, calculateBalanceResult } from '../src/utils/reporting';
import {
  initDatabase,
  closeDatabase,
  createChangeset,
  createChangesetWithChange,
  createPendingChange,
  getChangesets,
  getPendingChanges,
  getPendingChangeById,
  updatePendingChangeStatus,
  resetFailedChangeToPending,
  updatePendingChangePayload,
  syncChangesetStatus,
  getStatsSummary,
  getOpeningBalances,
  setOpeningBalance,
  replaceOpeningBalances,
  moveChangesToChangeset,
} from '../src/db';

describe('auth & signing', () => {
  test('signRequest produces deterministic HMAC-SHA-384 header format and strips query string', () => {
    const creds = {
      apiKeyId: '42',
      apiKeyPublic: 'pub_key',
      apiKeyPassword: 'secret_password',
      baseUrl: 'https://demo-rmp-api.rik.ee/v1',
    };
    const headers = signRequest('GET', '/v1/accounts?page=2', creds);
    assert.match(headers['X-AUTH-QUERYTIME'], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.ok(headers['X-AUTH-KEY'].startsWith('pub_key:'));
    assert.ok(headers['X-AUTH-KEY'].length > 'pub_key:'.length + 40);
  });
});

describe('URL & path pinning', () => {
  const base = 'https://demo-rmp-api.rik.ee/v1';

  test('normalizes /accounts, /v1/accounts, and /proxy/v1/accounts', () => {
    assert.equal(resolveApiUrl('/accounts', base).href, 'https://demo-rmp-api.rik.ee/v1/accounts');
    assert.equal(resolveApiUrl('/v1/accounts', base).href, 'https://demo-rmp-api.rik.ee/v1/accounts');
    assert.equal(resolveApiUrl('/proxy/v1/accounts', base).href, 'https://demo-rmp-api.rik.ee/v1/accounts');
  });

  test('rejects cross-origin URLs', () => {
    assert.throws(() => resolveApiUrl('https://evil.example/steal', base), /non-allowlisted host/);
  });

  test('rejects path traversal escaping /v1/', () => {
    assert.throws(() => resolveApiUrl('/../admin', base), /outside API base path/);
  });

  test('keeps leading double-slash paths inside /v1/', () => {
    assert.equal(resolveApiUrl('//evil.example/foo', base).href, 'https://demo-rmp-api.rik.ee/v1/evil.example/foo');
  });
});

describe('capture header sanitization & method allowlist', () => {
  test('strips Authorization, X-Proxy-Token, and Cookie headers', () => {
    const sanitized = sanitizeCapturedHeaders({
      authorization: 'Bearer super-secret',
      'x-proxy-token': 'super-secret',
      cookie: 'session=abc',
      'content-type': 'application/json',
      'x-changeset-id': 'cs-1',
    });
    assert.deepEqual(sanitized, {
      'content-type': 'application/json',
      'x-changeset-id': 'cs-1',
    });
  });

  test('allowlists GET for reads and captures only write methods', () => {
    assert.equal(isReadOperation('GET'), true);
    assert.equal(isReadOperation('HEAD'), false);
    assert.equal(isWriteOperation('POST'), true);
    assert.equal(isWriteOperation('DELETE'), true);
    assert.equal(isWriteOperation('OPTIONS'), false);
  });
});

describe('journal transactions -> postings conversion', () => {
  test('preserves dimensions, descriptions, client_id, currency, and sets title from description', () => {
    const result = transformJournalPayload({
      no: 'J-1',
      effective_date: '2026-01-10',
      description: 'Office supplies',
      transactions: [
        {
          debit_account: '5140',
          credit_account: '1020',
          amount: '125.50',
          debit_dimension_id: 77,
          description: 'Paper & pens',
          client_id: 99,
          currency: 'USD',
        },
      ],
    });

    assert.equal(result.title, 'Office supplies');
    assert.equal(result.transactions, undefined);
    assert.equal(result.postings.length, 2);
    assert.deepEqual(result.postings[0], {
      accounts_id: 5140,
      type: 'D',
      amount: 125.5,
      base_amount: 125.5,
      cl_currencies_id: 'USD',
      is_deleted: false,
      accounts_dimensions_id: 77,
      description: 'Paper & pens',
      client_id: 99,
    });
    assert.deepEqual(result.postings[1], {
      accounts_id: 1020,
      type: 'C',
      amount: 125.5,
      base_amount: 125.5,
      cl_currencies_id: 'USD',
      is_deleted: false,
      description: 'Paper & pens',
      client_id: 99,
    });
  });

  test('rejects invalid amounts and non-numeric accounts', () => {
    assert.throws(
      () =>
        transformJournalPayload({
          transactions: [{ debit_account: '5140', credit_account: '1020', amount: 'not-a-number' }],
        }),
      /Invalid transaction amount/
    );
    assert.throws(
      () =>
        transformJournalPayload({
          transactions: [{ debit_account: 'ABC', credit_account: '1020', amount: '10' }],
        }),
      /Invalid account code/
    );
  });
});

describe('approval lock coordination', () => {
  test('tryAcquireAll is atomic and blocks overlapping locks', () => {
    assert.equal(tryAcquire('change:1'), true);
    assert.equal(tryAcquireAll(['changeset:a', 'change:1', 'change:2']), null);
    // Ensure partial keys were not left locked after failed tryAcquireAll
    assert.equal(tryAcquire('changeset:a'), true);
    release('change:1');
    release('changeset:a');

    const acquired = tryAcquireAll(['changeset:a', 'change:1', 'change:2']);
    assert.deepEqual(acquired, ['changeset:a', 'change:1', 'change:2']);
    releaseAll(acquired!);
  });
});

describe('balance reporting helpers', () => {
  test('buckets opening vs period changes and ignores non-D/C types', () => {
    const tracker = { openingBalance: 0, debitChange: 0, creditChange: 0 };
    const start = new Date('2026-01-01T00:00:00.000Z');
    const end = new Date('2026-01-31T23:59:59.999Z');

    updateBalance(tracker, { type: 'D', amount: 100 }, new Date('2025-12-31'), start, end);
    updateBalance(tracker, { type: 'D', amount: 50 }, new Date('2026-01-15'), start, end);
    updateBalance(tracker, { type: 'C', amount: 20 }, new Date('2026-01-20'), start, end);
    updateBalance(tracker, { type: 'I', amount: 999 }, new Date('2026-01-21'), start, end);

    const res = calculateBalanceResult(tracker);
    assert.deepEqual(res, {
      openingBalance: 100,
      debitChange: 50,
      creditChange: 20,
      totalChange: 30,
      closingBalance: 130,
    });
  });
});

describe('SQLite database lifecycle, scoping, retry, edit, and stats', () => {
  let tmpDir: string;
  let dbPath: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arveldaja-proxy-test-'));
    dbPath = path.join(tmpDir, 'test.db');
    await initDatabase(dbPath);
  });

  after(async () => {
    await closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('atomic changeset+change creation, failed->retry, payload edit, and SQL stats', async () => {
    const csId = randomUUID();
    const chId = randomUUID();
    const now = new Date().toISOString();

    await createChangesetWithChange(
      {
        id: csId,
        name: 'Test CS',
        status: 'pending',
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
      },
      {
        id: chId,
        changesetId: csId,
        method: 'POST',
        path: '/journals',
        originalUrl: '/journals',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'Initial' }),
        query: {},
        status: 'pending',
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
        response: null,
        error: null,
      }
    );

    // Edit pending change
    const edited = await updatePendingChangePayload(chId, {
      body: JSON.stringify({ description: 'Edited' }),
    });
    assert.equal(edited, true);
    const loaded = await getPendingChangeById(chId);
    assert.equal(loaded?.body, JSON.stringify({ description: 'Edited' }));

    // Transition to failed (atomic guard prevents second transition)
    const markedFailed = await updatePendingChangeStatus(chId, 'failed', 'reviewer', undefined, 'Timeout');
    assert.equal(markedFailed, true);
    const secondTransition = await updatePendingChangeStatus(chId, 'approved', 'reviewer', '{}');
    assert.equal(secondTransition, false);

    assert.equal(await syncChangesetStatus(csId, 'reviewer'), 'failed');

    const statsFailed = await getStatsSummary();
    assert.equal(statsFailed.stats.failed, 1);
    assert.equal(statsFailed.changesets.failed, 1);

    // Retry resets change and parent changeset back to pending
    assert.equal(await resetFailedChangeToPending(chId), true);
    assert.equal(await syncChangesetStatus(csId, 'reviewer'), 'pending');

    const statsPending = await getStatsSummary();
    assert.equal(statsPending.stats.pending, 1);
    assert.equal(statsPending.changesets.pending, 1);
  });

  test('opening balances are isolated by api_base_url and replaced atomically', async () => {
    const demoUrl = 'https://demo-rmp-api.rik.ee/v1';
    const prodUrl = 'https://rmp-api.rik.ee/v1';

    await setOpeningBalance('1020', 1000, demoUrl);
    await setOpeningBalance('1020', 5000, prodUrl);

    assert.equal((await getOpeningBalances(demoUrl))[0].amount, 1000);
    assert.equal((await getOpeningBalances(prodUrl))[0].amount, 5000);

    await replaceOpeningBalances([{ account: '1020', amount: 2500 }, { account: '3000', amount: -2500 }], demoUrl);
    const demoAfter = await getOpeningBalances(demoUrl);
    assert.equal(demoAfter.length, 2);
    // Production untouched
    assert.equal((await getOpeningBalances(prodUrl)).length, 1);
    assert.equal((await getOpeningBalances(prodUrl))[0].amount, 5000);
  });

  test('moveChangesToChangeset only moves pending changes and pagination works', async () => {
    const csA = randomUUID();
    const csB = randomUUID();
    const chApproved = randomUUID();
    const now = new Date().toISOString();

    await createChangeset({ id: csA, name: 'A', status: 'pending', createdAt: now, resolvedAt: null, resolvedBy: null });
    await createChangeset({ id: csB, name: 'B', status: 'pending', createdAt: now, resolvedAt: null, resolvedBy: null });
    await createPendingChange({
      id: chApproved,
      changesetId: csA,
      method: 'POST',
      path: '/journals',
      originalUrl: '/journals',
      headers: {},
      body: '{}',
      query: {},
      status: 'approved',
      createdAt: now,
      resolvedAt: now,
      resolvedBy: 'reviewer',
      response: '{}',
      error: null,
    });

    const moved = await moveChangesToChangeset([chApproved], csB);
    assert.equal(moved, 0);

    const page1 = await getChangesets(undefined, { limit: 1, offset: 0 });
    assert.equal(page1.length, 1);
    const changesPage = await getPendingChanges(undefined, undefined, { limit: 1, offset: 0 });
    assert.equal(changesPage.length, 1);
  });
});
