import { Router } from 'express';
import {
  getPendingChanges,
  getPendingChangeById,
  updatePendingChangeStatus,
  resetFailedChangeToPending,
  updatePendingChangePayload,
  deletePendingChange,
  getChangesets,
  syncChangesetStatus,
} from '../db';
import { ChangeStatus } from '../types';
import { getCurrentApiBaseUrl } from '../utils/env';
import { executeChange } from '../utils/executor';
import { invalidateJournalsCache } from '../utils/journals';
import { tryAcquire, releaseAll } from '../utils/locks';

const router = Router();
const DEFAULT_BASE_URL = 'https://demo-rmp-api.rik.ee/v1';

// Server environment and configuration status (no secrets exposed)
router.get('/status', (_req, res) => {
  const apiBaseUrl = process.env.API_BASE_URL || DEFAULT_BASE_URL;
  const environment = /demo/i.test(apiBaseUrl) ? 'demo' : 'production';
  const authRequired = Boolean(process.env.APPROVAL_AUTH_TOKEN || process.env.PROXY_AUTH_TOKEN);
  const credentialsConfigured = Boolean(
    process.env.API_KEY_ID && process.env.API_KEY_PUBLIC && process.env.API_KEY_PASSWORD
  );

  res.json({
    success: true,
    environment,
    apiBaseUrl,
    authRequired,
    credentialsConfigured,
  });
});

// List all pending changes
router.get('/changes', async (req, res) => {
  try {
    const status = req.query.status as ChangeStatus | undefined;
    const changes = await getPendingChanges(status);
    res.json({ success: true, changes });
  } catch (error) {
    console.error('Error fetching changes:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch changes' });
  }
});

// Get a specific change
router.get('/changes/:id', async (req, res) => {
  try {
    const change = await getPendingChangeById(req.params.id);
    if (!change) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }
    res.json({ success: true, change });
  } catch (error) {
    console.error('Error fetching change:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch change' });
  }
});

// Approve a change
router.post('/changes/:id/approve', async (req, res) => {
  const changeLock = `change:${req.params.id}`;
  // Serialize approval of a given change (and coordinate with its parent
  // changeset) so concurrent single-change and changeset approvals cannot
  // execute the underlying write twice.
  if (!tryAcquire(changeLock)) {
    return res.status(409).json({
      success: false,
      error: 'Change is already being processed',
    });
  }

  const heldLocks = [changeLock];
  const resolvedBy = req.body?.resolvedBy || 'reviewer';
  let loadedChange: Awaited<ReturnType<typeof getPendingChangeById>> = null;
  try {
    loadedChange = await getPendingChangeById(req.params.id);
    if (!loadedChange) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }

    if (loadedChange.changesetId) {
      const csLock = `changeset:${loadedChange.changesetId}`;
      if (!tryAcquire(csLock)) {
        return res.status(409).json({
          success: false,
          error: 'Parent changeset is already being processed',
        });
      }
      heldLocks.push(csLock);
    }

    if (loadedChange.status !== 'pending') {
      return res.status(400).json({
        success: false,
        error: `Change is already ${loadedChange.status}`,
      });
    }

    const currentBaseUrl = getCurrentApiBaseUrl();
    if (loadedChange.apiBaseUrl && loadedChange.apiBaseUrl !== currentBaseUrl) {
      return res.status(409).json({
        success: false,
        error: `Environment mismatch: change was captured for ${loadedChange.apiBaseUrl}, but server is configured for ${currentBaseUrl}`,
      });
    }

    // Execute the change
    const result = await executeChange(loadedChange);

    // Update status
    await updatePendingChangeStatus(
      loadedChange.id,
      'approved',
      resolvedBy,
      JSON.stringify(result)
    );

    const changesetStatus = loadedChange.changesetId
      ? await syncChangesetStatus(loadedChange.changesetId, resolvedBy)
      : null;

    // A write may have created new journals; refresh cached balances next read.
    invalidateJournalsCache();

    res.json({
      success: true,
      message: 'Change approved and executed',
      result,
      changesetStatus,
    });
  } catch (error) {
    console.error('Error approving change:', error);

    // Mark as 'failed' (distinct from human 'rejected') so it can be retried or edited
    await updatePendingChangeStatus(
      req.params.id,
      'failed',
      resolvedBy,
      undefined,
      error instanceof Error ? error.message : 'Unknown error'
    );

    if (loadedChange?.changesetId) {
      await syncChangesetStatus(loadedChange.changesetId, resolvedBy);
    }

    res.status(500).json({
      success: false,
      error: 'Failed to approve change',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  } finally {
    releaseAll(heldLocks);
  }
});

// Retry a failed change (resets status back to pending)
router.post('/changes/:id/retry', async (req, res) => {
  const changeLock = `change:${req.params.id}`;
  if (!tryAcquire(changeLock)) {
    return res.status(409).json({
      success: false,
      error: 'Change is already being processed',
    });
  }

  const heldLocks = [changeLock];
  try {
    const change = await getPendingChangeById(req.params.id);
    if (!change) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }
    if (change.changesetId) {
      const csLock = `changeset:${change.changesetId}`;
      if (!tryAcquire(csLock)) {
        return res.status(409).json({
          success: false,
          error: 'Parent changeset is already being processed',
        });
      }
      heldLocks.push(csLock);
    }
    if (change.status !== 'failed') {
      return res.status(400).json({
        success: false,
        error: `Only failed changes can be retried (current status: ${change.status})`,
      });
    }

    await resetFailedChangeToPending(change.id);
    const changesetStatus = change.changesetId
      ? await syncChangesetStatus(change.changesetId, req.body?.resolvedBy || 'reviewer')
      : null;

    res.json({
      success: true,
      message: 'Change reset to pending for retry',
      changesetStatus,
    });
  } catch (error) {
    console.error('Error retrying change:', error);
    res.status(500).json({ success: false, error: 'Failed to retry change' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Edit a pending or failed change before approving
router.patch('/changes/:id', async (req, res) => {
  const changeLock = `change:${req.params.id}`;
  if (!tryAcquire(changeLock)) {
    return res.status(409).json({
      success: false,
      error: 'Change is already being processed',
    });
  }

  const heldLocks = [changeLock];
  try {
    const change = await getPendingChangeById(req.params.id);
    if (!change) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }
    if (change.changesetId) {
      const csLock = `changeset:${change.changesetId}`;
      if (!tryAcquire(csLock)) {
        return res.status(409).json({
          success: false,
          error: 'Parent changeset is already being processed',
        });
      }
      heldLocks.push(csLock);
    }
    if (change.status !== 'pending' && change.status !== 'failed') {
      return res.status(400).json({
        success: false,
        error: `Cannot edit a ${change.status} change`,
      });
    }

    const { body, path, query } = req.body ?? {};
    const updates: { body?: string | null; path?: string; query?: Record<string, string> } = {};

    if (body !== undefined) {
      if (body === null) {
        updates.body = null;
      } else if (typeof body === 'string') {
        try {
          JSON.parse(body);
        } catch {
          return res.status(400).json({ success: false, error: 'body must be valid JSON' });
        }
        updates.body = body;
      } else if (typeof body === 'object') {
        updates.body = JSON.stringify(body);
      } else {
        return res.status(400).json({ success: false, error: 'body must be a JSON object, JSON string, or null' });
      }
    }

    if (path !== undefined) {
      if (typeof path !== 'string' || !path.trim()) {
        return res.status(400).json({ success: false, error: 'path must be a non-empty string' });
      }
      updates.path = path.trim();
    }

    if (query !== undefined) {
      if (!query || typeof query !== 'object' || Array.isArray(query)) {
        return res.status(400).json({ success: false, error: 'query must be an object' });
      }
      updates.query = Object.fromEntries(
        Object.entries(query).map(([k, v]) => [k, String(v)])
      );
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'Provide body, path, or query to update' });
    }

    await updatePendingChangePayload(change.id, updates);
    const updated = await getPendingChangeById(change.id);
    res.json({ success: true, message: 'Change updated', change: updated });
  } catch (error) {
    console.error('Error editing change:', error);
    res.status(500).json({ success: false, error: 'Failed to edit change' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Reject a change
router.post('/changes/:id/reject', async (req, res) => {
  const changeLock = `change:${req.params.id}`;
  if (!tryAcquire(changeLock)) {
    return res.status(409).json({
      success: false,
      error: 'Change is already being processed',
    });
  }

  const heldLocks = [changeLock];
  try {
    const change = await getPendingChangeById(req.params.id);
    if (!change) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }

    if (change.changesetId) {
      const csLock = `changeset:${change.changesetId}`;
      if (!tryAcquire(csLock)) {
        return res.status(409).json({
          success: false,
          error: 'Parent changeset is already being processed',
        });
      }
      heldLocks.push(csLock);
    }
    
    if (change.status !== 'pending') {
      return res.status(400).json({ 
        success: false, 
        error: `Change is already ${change.status}` 
      });
    }
    
    const resolvedBy = req.body?.resolvedBy || 'reviewer';
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : undefined;
    
    await updatePendingChangeStatus(
      change.id,
      'rejected',
      resolvedBy,
      undefined,
      undefined,
      reason
    );

    const changesetStatus = change.changesetId
      ? await syncChangesetStatus(change.changesetId, resolvedBy)
      : null;
    
    res.json({ 
      success: true, 
      message: 'Change rejected',
      changesetStatus,
    });
  } catch (error) {
    console.error('Error rejecting change:', error);
    res.status(500).json({ success: false, error: 'Failed to reject change' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Delete a change
router.delete('/changes/:id', async (req, res) => {
  const changeLock = `change:${req.params.id}`;
  if (!tryAcquire(changeLock)) {
    return res.status(409).json({
      success: false,
      error: 'Change is already being processed',
    });
  }

  const heldLocks = [changeLock];
  try {
    const change = await getPendingChangeById(req.params.id);
    if (!change) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }

    if (change.changesetId) {
      const csLock = `changeset:${change.changesetId}`;
      if (!tryAcquire(csLock)) {
        return res.status(409).json({
          success: false,
          error: 'Parent changeset is already being processed',
        });
      }
      heldLocks.push(csLock);
    }

    const deleted = await deletePendingChange(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Change not found' });
    }

    if (change.changesetId) {
      await syncChangesetStatus(change.changesetId, 'reviewer');
    }

    res.json({ success: true, message: 'Change deleted' });
  } catch (error) {
    console.error('Error deleting change:', error);
    res.status(500).json({ success: false, error: 'Failed to delete change' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Get statistics
router.get('/stats', async (_req, res) => {
  try {
    const [pending, approved, rejected, failed, changesets] = await Promise.all([
      getPendingChanges('pending'),
      getPendingChanges('approved'),
      getPendingChanges('rejected'),
      getPendingChanges('failed'),
      getChangesets(),
    ]);

    const csPending = changesets.filter(c => c.status === 'pending').length;
    const csApproved = changesets.filter(c => c.status === 'approved').length;
    const csRejected = changesets.filter(c => c.status === 'rejected').length;
    const csFailed = changesets.filter(c => c.status === 'failed').length;
    
    res.json({
      success: true,
      stats: {
        pending: pending.length,
        approved: approved.length,
        rejected: rejected.length,
        failed: failed.length,
        total: pending.length + approved.length + rejected.length + failed.length,
      },
      changesets: {
        pending: csPending,
        approved: csApproved,
        rejected: csRejected,
        failed: csFailed,
        total: changesets.length,
      },
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch stats' });
  }
});

export default router;
