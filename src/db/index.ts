import sqlite3 from 'sqlite3';
import path from 'path';
import { ChangeStatus, PendingChange, Changeset, ChangesetSummary, OpeningBalance } from '../types';
import { getCurrentApiBaseUrl } from '../utils/env';

// The Express server and the MCP server are separate processes that must share
// this database. Resolve the path relative to the package root (not the cwd):
// MCP clients like Claude Desktop launch servers with an arbitrary cwd, and a
// cwd-relative path would silently split the data into two databases —
// proposals captured by the MCP server would never appear in the review UI.
// Both src/db (tsx) and dist/db (compiled) are two levels below the root.
const DB_PATH = process.env.DB_PATH || path.resolve(__dirname, '..', '..', 'pending_changes.db');

let db: sqlite3.Database | null = null;

function summarizeJournalBody(body: string | null): { debitTotal: number; balanced: boolean } | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body);
    let debit = 0;
    let credit = 0;
    let hasEntries = false;

    if (Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
      for (const tx of parsed.transactions) {
        const amt = parseFloat(String(tx.amount ?? 0)) || 0;
        if (tx.debit_account) {
          debit += amt;
          hasEntries = true;
        }
        if (tx.credit_account) {
          credit += amt;
          hasEntries = true;
        }
      }
    } else if (Array.isArray(parsed.postings) && parsed.postings.length > 0) {
      for (const p of parsed.postings) {
        if (p.is_deleted) continue;
        const amt = parseFloat(String(p.amount ?? 0)) || 0;
        const type = String(p.type || '').toUpperCase();
        if (type === 'D') {
          debit += amt;
          hasEntries = true;
        } else if (type === 'C') {
          credit += amt;
          hasEntries = true;
        }
      }
    }

    if (!hasEntries) return null;
    return {
      debitTotal: Math.round(debit * 100) / 100,
      balanced: Math.abs(debit - credit) < 0.01,
    };
  } catch {
    return null;
  }
}

function mapPendingChangeRow(row: any): PendingChange {
  return {
    id: row.id,
    changesetId: row.changeset_id,
    method: row.method,
    path: row.path,
    originalUrl: row.original_url,
    headers: JSON.parse(row.headers),
    body: row.body,
    query: JSON.parse(row.query),
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    response: row.response,
    error: row.error,
    rejectionReason: row.rejection_reason ?? null,
    apiBaseUrl: row.api_base_url ?? null,
  };
}

function runSql(sql: string, params: unknown[] = []): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    db.run(sql, params, (err) => (err ? reject(err) : resolve()));
  });
}

function allSql<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  return new Promise((resolve, reject) => {
    if (!db) return reject(new Error('Database not initialized'));
    db.all(sql, params, (err, rows: T[]) => (err ? reject(err) : resolve(rows)));
  });
}

async function runMigrations(): Promise<void> {
  // Safe migration: pending_changes.rejection_reason & pending_changes.api_base_url
  const pcCols = await allSql<{ name: string }>('PRAGMA table_info(pending_changes)');
  const pcColNames = new Set(pcCols.map((c) => c.name));
  if (!pcColNames.has('rejection_reason')) {
    await runSql('ALTER TABLE pending_changes ADD COLUMN rejection_reason TEXT');
  }
  if (!pcColNames.has('api_base_url')) {
    await runSql('ALTER TABLE pending_changes ADD COLUMN api_base_url TEXT');
  }

  // Safe migration: scope opening_balances by api_base_url so demo and production
  // opening balances do not collide in the same database file.
  const obCols = await allSql<{ name: string }>('PRAGMA table_info(opening_balances)');
  const obColNames = new Set(obCols.map((c) => c.name));
  if (obCols.length > 0 && !obColNames.has('api_base_url')) {
    const currentUrl = getCurrentApiBaseUrl();
    await runSql('BEGIN IMMEDIATE');
    try {
      await runSql('ALTER TABLE opening_balances RENAME TO opening_balances_legacy');
      await runSql(`
        CREATE TABLE opening_balances (
          api_base_url TEXT NOT NULL,
          account TEXT NOT NULL,
          amount REAL NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (api_base_url, account)
        )
      `);
      await runSql(
        `INSERT INTO opening_balances (api_base_url, account, amount, updated_at)
         SELECT ?, account, amount, updated_at FROM opening_balances_legacy`,
        [currentUrl]
      );
      await runSql('DROP TABLE opening_balances_legacy');
      await runSql('COMMIT');
    } catch (err) {
      await runSql('ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

export async function initDatabase(dbPathOverride?: string): Promise<void> {
  const targetPath = dbPathOverride || process.env.DB_PATH || DB_PATH;
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(targetPath, (err) => {
      if (err) {
        reject(err);
        return;
      }

      // WAL allows the two processes to read/write concurrently, and
      // busy_timeout makes a writer wait out a held lock instead of failing
      // immediately with SQLITE_BUSY ("database is locked").
      db!.exec(
        `PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;`,
        (pragmaErr) => {
        if (pragmaErr) {
          reject(pragmaErr);
          return;
        }

        db!.exec(`
        CREATE TABLE IF NOT EXISTS changesets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT
        );

        CREATE TABLE IF NOT EXISTS pending_changes (
          id TEXT PRIMARY KEY,
          changeset_id TEXT,
          method TEXT NOT NULL,
          path TEXT NOT NULL,
          original_url TEXT NOT NULL,
          headers TEXT NOT NULL,
          body TEXT,
          query TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT,
          response TEXT,
          error TEXT,
          rejection_reason TEXT,
          api_base_url TEXT,
          FOREIGN KEY (changeset_id) REFERENCES changesets(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS opening_balances (
          api_base_url TEXT NOT NULL,
          account TEXT NOT NULL,
          amount REAL NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (api_base_url, account)
        );

        CREATE INDEX IF NOT EXISTS idx_status ON pending_changes(status);
        CREATE INDEX IF NOT EXISTS idx_created_at ON pending_changes(created_at);
        CREATE INDEX IF NOT EXISTS idx_changeset_id ON pending_changes(changeset_id);
        CREATE INDEX IF NOT EXISTS idx_changeset_status ON changesets(status);
      `, (execErr) => {
          if (execErr) {
            reject(execErr);
            return;
          }
          runMigrations()
            .then(() => {
              console.log('Database initialized with changesets');
              resolve();
            })
            .catch(reject);
        });
      });
    });
  });
}

export async function closeDatabase(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve();
      return;
    }
    const handle = db;
    db = null;
    handle.close((err) => (err ? reject(err) : resolve()));
  });
}

export async function getStatsSummary(): Promise<{
  stats: { pending: number; approved: number; rejected: number; failed: number; total: number };
  changesets: { pending: number; approved: number; rejected: number; failed: number; total: number };
}> {
  const [changeRows, csRows] = await Promise.all([
    allSql<{ status: string; count: number }>(
      'SELECT status, COUNT(*) AS count FROM pending_changes GROUP BY status'
    ),
    allSql<{ status: string; count: number }>(
      'SELECT status, COUNT(*) AS count FROM changesets GROUP BY status'
    ),
  ]);

  const toBucket = (rows: { status: string; count: number }[]) => {
    const out = { pending: 0, approved: 0, rejected: 0, failed: 0, total: 0 };
    for (const r of rows) {
      const c = Number(r.count) || 0;
      if (r.status === 'pending') out.pending = c;
      else if (r.status === 'approved') out.approved = c;
      else if (r.status === 'rejected') out.rejected = c;
      else if (r.status === 'failed') out.failed = c;
      out.total += c;
    }
    return out;
  };

  return {
    stats: toBucket(changeRows),
    changesets: toBucket(csRows),
  };
}

export async function createChangesetWithChange(
  changeset: Changeset,
  change: PendingChange
): Promise<void> {
  if (!db) {
    throw new Error('Database not initialized');
  }
  await runSql('BEGIN IMMEDIATE');
  try {
    await runSql(
      `INSERT INTO changesets
       (id, name, description, status, created_at, resolved_at, resolved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        changeset.id,
        changeset.name,
        changeset.description || null,
        changeset.status,
        changeset.createdAt,
        changeset.resolvedAt,
        changeset.resolvedBy,
      ]
    );
    await runSql(
      `INSERT INTO pending_changes
       (id, changeset_id, method, path, original_url, headers, body, query, status, created_at, resolved_at, resolved_by, response, error, api_base_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change.id,
        changeset.id,
        change.method,
        change.path,
        change.originalUrl,
        JSON.stringify(change.headers),
        change.body,
        JSON.stringify(change.query),
        change.status,
        change.createdAt,
        change.resolvedAt,
        change.resolvedBy,
        change.response,
        change.error,
        change.apiBaseUrl ?? getCurrentApiBaseUrl(),
      ]
    );
    await runSql('COMMIT');
  } catch (err) {
    await runSql('ROLLBACK').catch(() => {});
    throw err;
  }
}

// Changeset operations
export async function createChangeset(changeset: Changeset): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.run(
      `INSERT INTO changesets 
       (id, name, description, status, created_at, resolved_at, resolved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        changeset.id,
        changeset.name,
        changeset.description || null,
        changeset.status,
        changeset.createdAt,
        changeset.resolvedAt,
        changeset.resolvedBy,
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

export async function getChangesets(
  status?: ChangeStatus,
  pagination?: { limit?: number; offset?: number }
): Promise<ChangesetSummary[]> {
  if (!db) {
    throw new Error('Database not initialized');
  }

  let query = 'SELECT * FROM changesets';
  const params: (string | number)[] = [];

  if (status) {
    query += ' WHERE status = ?';
    params.push(status);
  }

  query += ' ORDER BY created_at DESC';

  if (pagination?.limit !== undefined) {
    query += ' LIMIT ?';
    params.push(pagination.limit);
    if (pagination.offset !== undefined) {
      query += ' OFFSET ?';
      params.push(pagination.offset);
    }
  }

  const csRows = await allSql<any>(query, params);
  if (csRows.length === 0) {
    return [];
  }

  // Fetch child changes in chunks of 500 to stay well below SQLite's variable limit
  const ids = csRows.map((r) => r.id);
  const pcRows: any[] = [];
  const CHUNK_SIZE = 500;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await allSql<any>(
      `SELECT changeset_id, method, path, status, body FROM pending_changes WHERE changeset_id IN (${placeholders})`,
      chunk
    );
    pcRows.push(...rows);
  }

  const byChangeset = new Map<string, any[]>();
  for (const pc of pcRows) {
    const list = byChangeset.get(pc.changeset_id) || [];
    list.push(pc);
    byChangeset.set(pc.changeset_id, list);
  }

  return csRows.map((row) => {
    const changes = byChangeset.get(row.id) || [];
    const methodCounts: Record<string, number> = {};
    let pendingCount = 0;
    let approvedCount = 0;
    let rejectedCount = 0;
    let failedCount = 0;
    let journalSum = 0;
    let hasJournalAmount = false;
    let hasUnbalanced = false;

    for (const ch of changes) {
      const m = String(ch.method || 'POST').toUpperCase();
      methodCounts[m] = (methodCounts[m] || 0) + 1;
      if (ch.status === 'pending') pendingCount++;
      else if (ch.status === 'approved') approvedCount++;
      else if (ch.status === 'rejected') rejectedCount++;
      else if (ch.status === 'failed') failedCount++;

      if (String(ch.path || '').includes('/journals')) {
        const summary = summarizeJournalBody(ch.body);
        if (summary) {
          journalSum += summary.debitTotal;
          hasJournalAmount = true;
          if (!summary.balanced) hasUnbalanced = true;
        }
      }
    }

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by,
      changesCount: changes.length,
      pendingCount,
      approvedCount,
      rejectedCount,
      failedCount,
      methodCounts,
      totalAmount: hasJournalAmount ? Math.round(journalSum * 100) / 100 : null,
      hasUnbalanced,
    };
  });
}

export async function getChangesetById(id: string): Promise<Changeset | null> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.get('SELECT * FROM changesets WHERE id = ?', id, (err, row: any) => {
      if (err) {
        reject(err);
        return;
      }
      
      if (!row) {
        resolve(null);
        return;
      }
      
      resolve({
        id: row.id,
        name: row.name,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        resolvedAt: row.resolved_at,
        resolvedBy: row.resolved_by,
      });
    });
  });
}

export async function getChangesetWithChanges(id: string): Promise<{ changeset: Changeset; changes: PendingChange[] } | null> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.get('SELECT * FROM changesets WHERE id = ?', id, (err, changesetRow: any) => {
      if (err) {
        reject(err);
        return;
      }
      
      if (!changesetRow) {
        resolve(null);
        return;
      }
      
      const changeset: Changeset = {
        id: changesetRow.id,
        name: changesetRow.name,
        description: changesetRow.description,
        status: changesetRow.status,
        createdAt: changesetRow.created_at,
        resolvedAt: changesetRow.resolved_at,
        resolvedBy: changesetRow.resolved_by,
      };
      
      db!.all('SELECT * FROM pending_changes WHERE changeset_id = ? ORDER BY created_at ASC', id, (err, changeRows: any[]) => {
        if (err) {
          reject(err);
          return;
        }
        
        const changes: PendingChange[] = changeRows.map(mapPendingChangeRow);
        
        resolve({ changeset, changes });
      });
    });
  });
}

export async function updateChangesetStatus(
  id: string,
  status: ChangeStatus,
  resolvedBy: string | null
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    const resolvedAt = status === 'pending' ? null : new Date().toISOString();
    db.run(
      `UPDATE changesets 
       SET status = ?, resolved_at = ?, resolved_by = ?
       WHERE id = ?`,
      [status, resolvedAt, resolvedBy, id],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

export async function syncChangesetStatus(
  changesetId: string,
  resolvedBy: string
): Promise<ChangeStatus | null> {
  const result = await getChangesetWithChanges(changesetId);
  if (!result) return null;

  const { changeset, changes } = result;
  if (changes.length === 0) {
    return changeset.status;
  }

  const hasPending = changes.some(c => c.status === 'pending');
  if (hasPending) {
    if (changeset.status !== 'pending') {
      await updateChangesetStatus(changesetId, 'pending', null);
    }
    return 'pending';
  }

  if (changeset.status !== 'pending') {
    return changeset.status;
  }

  const allApproved = changes.every(c => c.status === 'approved');
  const hasFailed = changes.some(c => c.status === 'failed');
  const nextStatus: ChangeStatus = allApproved ? 'approved' : hasFailed ? 'failed' : 'rejected';
  await updateChangesetStatus(changesetId, nextStatus, resolvedBy);
  return nextStatus;
}

// Change operations
export async function createPendingChange(change: PendingChange): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.run(
      `INSERT INTO pending_changes 
       (id, changeset_id, method, path, original_url, headers, body, query, status, created_at, resolved_at, resolved_by, response, error, api_base_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change.id,
        change.changesetId || null,
        change.method,
        change.path,
        change.originalUrl,
        JSON.stringify(change.headers),
        change.body,
        JSON.stringify(change.query),
        change.status,
        change.createdAt,
        change.resolvedAt,
        change.resolvedBy,
        change.response,
        change.error,
        change.apiBaseUrl ?? getCurrentApiBaseUrl(),
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

export async function getPendingChanges(
  status?: ChangeStatus,
  changesetId?: string,
  pagination?: { limit?: number; offset?: number }
): Promise<PendingChange[]> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    let query = 'SELECT * FROM pending_changes';
    const params: (string | number | null)[] = [];
    const conditions: string[] = [];
    
    if (status) {
      conditions.push('status = ?');
      params.push(status);
    }
    
    if (changesetId !== undefined) {
      conditions.push('changeset_id = ?');
      params.push(changesetId);
    }
    
    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    
    query += ' ORDER BY created_at DESC';

    if (pagination?.limit !== undefined) {
      query += ' LIMIT ?';
      params.push(pagination.limit);
      if (pagination.offset !== undefined) {
        query += ' OFFSET ?';
        params.push(pagination.offset);
      }
    }
    
    db.all(query, params, (err, rows: any[]) => {
      if (err) {
        reject(err);
        return;
      }
      
      resolve(rows.map(mapPendingChangeRow));
    });
  });
}

export async function getPendingChangeById(id: string): Promise<PendingChange | null> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.get('SELECT * FROM pending_changes WHERE id = ?', id, (err, row: any) => {
      if (err) {
        reject(err);
        return;
      }
      
      if (!row) {
        resolve(null);
        return;
      }
      
      resolve(mapPendingChangeRow(row));
    });
  });
}

export async function getPendingChangesByIds(ids: string[]): Promise<PendingChange[]> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    if (ids.length === 0) {
      resolve([]);
      return;
    }

    const placeholders = ids.map(() => '?').join(',');
    db.all(`SELECT * FROM pending_changes WHERE id IN (${placeholders})`, ids, (err, rows: any[]) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(rows.map(mapPendingChangeRow));
    });
  });
}

export async function updatePendingChangeStatus(
  id: string,
  status: 'approved' | 'rejected' | 'failed',
  resolvedBy: string,
  response?: string,
  error?: string,
  rejectionReason?: string
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.run(
      `UPDATE pending_changes 
       SET status = ?, resolved_at = ?, resolved_by = ?, response = ?, error = ?, rejection_reason = ?
       WHERE id = ? AND status = 'pending'`,
      [
        status,
        new Date().toISOString(),
        resolvedBy,
        response || null,
        error || null,
        rejectionReason || null,
        id,
      ],
      function (err) {
        if (err) reject(err);
        else resolve((this.changes ?? 0) > 0);
      }
    );
  });
}

export async function resetFailedChangeToPending(id: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    db.run(
      `UPDATE pending_changes
       SET status = 'pending', resolved_at = NULL, resolved_by = NULL, error = NULL
       WHERE id = ? AND status = 'failed'`,
      [id],
      function (err) {
        if (err) reject(err);
        else resolve((this.changes ?? 0) > 0);
      }
    );
  });
}

export async function updatePendingChangePayload(
  id: string,
  updates: { body?: string | null; path?: string; query?: Record<string, string> }
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    if (updates.body !== undefined) {
      sets.push('body = ?');
      params.push(updates.body);
    }
    if (updates.path !== undefined) {
      sets.push('path = ?');
      params.push(updates.path);
    }
    if (updates.query !== undefined) {
      sets.push('query = ?');
      params.push(JSON.stringify(updates.query));
    }
    if (sets.length === 0) {
      resolve(false);
      return;
    }
    params.push(id);
    db.run(
      `UPDATE pending_changes SET ${sets.join(', ')} WHERE id = ? AND status IN ('pending', 'failed')`,
      params,
      function (err) {
        if (err) reject(err);
        else resolve((this.changes ?? 0) > 0);
      }
    );
  });
}

export async function deletePendingChange(id: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    db.run('DELETE FROM pending_changes WHERE id = ?', id, function (err) {
      if (err) reject(err);
      else resolve((this.changes ?? 0) > 0);
    });
  });
}

export async function deleteChangeset(id: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    
    // Changes will be deleted automatically due to ON DELETE CASCADE
    db.run('DELETE FROM changesets WHERE id = ?', id, function (err) {
      if (err) reject(err);
      else resolve((this.changes ?? 0) > 0);
    });
  });
}

export async function deleteChangesets(status?: ChangeStatus): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }

    const query = status
      ? 'DELETE FROM changesets WHERE status = ?'
      : 'DELETE FROM changesets';
    const params = status ? [status] : [];

    db.run(query, params, function (err) {
      if (err) {
        reject(err);
        return;
      }

      resolve(this.changes ?? 0);
    });
  });
}

// Opening balance operations. These are local proxy data (the e-Financials API
// has no endpoint for opening balances), scoped per API_BASE_URL so demo and
// production balances do not mix.
export async function getOpeningBalances(apiBaseUrl = getCurrentApiBaseUrl()): Promise<OpeningBalance[]> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }

    db.all(
      'SELECT * FROM opening_balances WHERE api_base_url = ? ORDER BY account ASC',
      [apiBaseUrl],
      (err, rows: any[]) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(rows.map(row => ({
          account: row.account,
          amount: row.amount,
          updatedAt: row.updated_at,
        })));
      }
    );
  });
}

export async function setOpeningBalance(
  account: string,
  amount: number,
  apiBaseUrl = getCurrentApiBaseUrl()
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }

    db.run(
      `INSERT INTO opening_balances (api_base_url, account, amount, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(api_base_url, account) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`,
      [apiBaseUrl, account, amount, new Date().toISOString()],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

export async function deleteOpeningBalance(
  account: string,
  apiBaseUrl = getCurrentApiBaseUrl()
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }

    db.run(
      'DELETE FROM opening_balances WHERE api_base_url = ? AND account = ?',
      [apiBaseUrl, account],
      function (err) {
        if (err) reject(err);
        else resolve((this.changes ?? 0) > 0);
      }
    );
  });
}

export async function replaceOpeningBalances(
  balances: { account: string; amount: number }[],
  apiBaseUrl = getCurrentApiBaseUrl()
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }

    const now = new Date().toISOString();
    db.serialize(() => {
      db!.run('BEGIN IMMEDIATE', (beginErr) => {
        if (beginErr) {
          reject(beginErr);
          return;
        }

        db!.run('DELETE FROM opening_balances WHERE api_base_url = ?', [apiBaseUrl], (delErr) => {
          if (delErr) {
            db!.run('ROLLBACK', () => reject(delErr));
            return;
          }

          if (balances.length === 0) {
            db!.run('COMMIT', (commitErr) => (commitErr ? reject(commitErr) : resolve()));
            return;
          }

          const stmt = db!.prepare(
            'INSERT INTO opening_balances (api_base_url, account, amount, updated_at) VALUES (?, ?, ?, ?)'
          );
          let failed = false;
          for (const b of balances) {
            stmt.run([apiBaseUrl, b.account, b.amount, now], (insErr) => {
              if (insErr && !failed) {
                failed = true;
                stmt.finalize(() => db!.run('ROLLBACK', () => reject(insErr)));
              }
            });
          }
          stmt.finalize((finErr) => {
            if (failed) return;
            if (finErr) {
              db!.run('ROLLBACK', () => reject(finErr));
              return;
            }
            db!.run('COMMIT', (commitErr) => (commitErr ? reject(commitErr) : resolve()));
          });
        });
      });
    });
  });
}

export async function moveChangesToChangeset(changeIds: string[], changesetId: string): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!db) {
      reject(new Error('Database not initialized'));
      return;
    }
    if (changeIds.length === 0) {
      resolve(0);
      return;
    }
    
    // Create placeholders for the IN clause
    const placeholders = changeIds.map(() => '?').join(',');
    
    db.run(
      `UPDATE pending_changes SET changeset_id = ? WHERE id IN (${placeholders}) AND status = 'pending'`,
      [changesetId, ...changeIds],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes ?? 0);
      }
    );
  });
}
