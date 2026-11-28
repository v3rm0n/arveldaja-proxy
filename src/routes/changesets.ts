import { Router } from 'express';
import { randomUUID } from 'crypto';
import {
  createChangeset,
  getChangesets,
  getChangesetWithChanges,
  getPendingChangesByIds,
  updateChangesetStatus,
  updatePendingChangeStatus,
  resetFailedChangeToPending,
  syncChangesetStatus,
  deleteChangeset,
  deleteChangesets,
  moveChangesToChangeset,
} from '../db';
import { ChangeStatus } from '../types';
import { getCurrentApiBaseUrl } from '../utils/env';
import { executeChange } from '../utils/executor';
import { invalidateJournalsCache } from '../utils/journals';
import { tryAcquire, tryAcquireAll, releaseAll } from '../utils/locks';

const router = Router();

// List all changesets
router.get('/changesets', async (req, res) => {
  try {
    const status = req.query.status as ChangeStatus | undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;
    const pagination =
      limit !== undefined && Number.isInteger(limit) && limit > 0
        ? {
            limit: Math.min(limit, 500),
            offset: offset !== undefined && Number.isInteger(offset) && offset >= 0 ? offset : 0,
          }
        : undefined;
    const changesets = await getChangesets(status, pagination);
    res.json({ success: true, changesets });
  } catch (error) {
    console.error('Error fetching changesets:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch changesets' });
  }
});

// Get a specific changeset with all its changes
router.get('/changesets/:id', async (req, res) => {
  try {
    const result = await getChangesetWithChanges(req.params.id);
    if (!result) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Error fetching changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch changeset' });
  }
});

// Create a new changeset
router.post('/changesets', async (req, res) => {
  try {
    const { name, description } = req.body ?? {};
    
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Changeset name is required' });
    }
    
    const changeset = {
      id: randomUUID(),
      name: name.trim(),
      description: typeof description === 'string' ? description.trim() : undefined,
      status: 'pending' as const,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
    };
    
    await createChangeset(changeset);
    
    res.status(201).json({ 
      success: true, 
      message: 'Changeset created',
      changeset,
    });
  } catch (error) {
    console.error('Error creating changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to create changeset' });
  }
});

// Approve all changes in a changeset
router.post('/changesets/:id/approve', async (req, res) => {
  const csLock = `changeset:${req.params.id}`;
  // Serialize approval of a given changeset AND all of its child changes so
  // concurrent single-change and changeset requests can't execute the same
  // write twice.
  if (!tryAcquire(csLock)) {
    return res.status(409).json({
      success: false,
      error: 'Changeset is already being processed',
    });
  }

  const heldLocks = [csLock];
  try {
    const result = await getChangesetWithChanges(req.params.id);
    if (!result) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }

    const { changeset, changes } = result;

    if (changeset.status !== 'pending') {
      return res.status(400).json({
        success: false,
        error: `Changeset is already ${changeset.status}`,
      });
    }

    const resolvedBy = req.body?.resolvedBy || 'reviewer';
    const pendingChanges = changes.filter(c => c.status === 'pending');

    if (pendingChanges.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Changeset has no pending changes to approve',
      });
    }

    const currentBaseUrl = getCurrentApiBaseUrl();
    const mismatched = pendingChanges.find(
      c => c.apiBaseUrl && c.apiBaseUrl !== currentBaseUrl
    );
    if (mismatched) {
      return res.status(409).json({
        success: false,
        error: `Environment mismatch: change ${mismatched.id.slice(0, 8)} was captured for ${mismatched.apiBaseUrl}, but server is configured for ${currentBaseUrl}`,
      });
    }

    const childLocks = tryAcquireAll(pendingChanges.map(c => `change:${c.id}`));
    if (!childLocks) {
      return res.status(409).json({
        success: false,
        error: 'One or more changes in this changeset are already being processed',
      });
    }
    heldLocks.push(...childLocks);

    const results: { changeId: string; success: boolean; error?: string }[] = [];
    let hasErrors = false;

    // Execute all pending changes
    for (const change of pendingChanges) {
      try {
        const execResult = await executeChange(change);
        await updatePendingChangeStatus(
          change.id,
          'approved',
          resolvedBy,
          JSON.stringify(execResult)
        );
        results.push({ changeId: change.id, success: true });
      } catch (error) {
        hasErrors = true;
        const errorMsg = error instanceof Error ? error.message : 'Unknown error';
        await updatePendingChangeStatus(
          change.id,
          'failed',
          resolvedBy,
          undefined,
          errorMsg
        );
        results.push({ changeId: change.id, success: false, error: errorMsg });
      }
    }

    // Sync changeset status based on all child changes (including any previously
    // rejected changes in this changeset).
    const finalStatus = await syncChangesetStatus(changeset.id, resolvedBy);

    // A write may have created new journals; drop the cached journal list so
    // balance views reflect the change immediately.
    invalidateJournalsCache();

    const failed = results.filter(r => !r.success);
    const succeeded = results.length - failed.length;
    res.json({
      success: !hasErrors,
      message: hasErrors
        ? `${succeeded} of ${results.length} changes succeeded; ${failed.length} failed`
        : 'All changes approved and executed',
      ...(hasErrors
        ? {
            error: failed
              .map(f => `${f.changeId.slice(0, 8)}: ${f.error || 'Unknown error'}`)
              .join('; '),
          }
        : {}),
      changesetId: changeset.id,
      changesetStatus: finalStatus,
      results,
    });
  } catch (error) {
    console.error('Error approving changeset:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to approve changeset',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  } finally {
    releaseAll(heldLocks);
  }
});

// Reject all changes in a changeset
router.post('/changesets/:id/reject', async (req, res) => {
  const csLock = `changeset:${req.params.id}`;
  if (!tryAcquire(csLock)) {
    return res.status(409).json({
      success: false,
      error: 'Changeset is already being processed',
    });
  }

  const heldLocks = [csLock];
  try {
    const result = await getChangesetWithChanges(req.params.id);
    if (!result) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }
    
    const { changeset, changes } = result;
    
    if (changeset.status !== 'pending') {
      return res.status(400).json({ 
        success: false, 
        error: `Changeset is already ${changeset.status}` 
      });
    }

    const pendingChanges = changes.filter(c => c.status === 'pending');
    const childLocks = tryAcquireAll(pendingChanges.map(c => `change:${c.id}`));
    if (!childLocks) {
      return res.status(409).json({
        success: false,
        error: 'One or more changes in this changeset are already being processed',
      });
    }
    heldLocks.push(...childLocks);
    
    const resolvedBy = req.body?.resolvedBy || 'reviewer';
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : 'Changeset rejected';
    
    // Reject all pending changes
    for (const change of pendingChanges) {
      await updatePendingChangeStatus(
        change.id,
        'rejected',
        resolvedBy,
        undefined,
        undefined,
        reason
      );
    }
    
    // Update changeset status
    await updateChangesetStatus(changeset.id, 'rejected', resolvedBy);
    
    res.json({ 
      success: true, 
      message: 'Changeset rejected',
      changesetId: changeset.id,
    });
  } catch (error) {
    console.error('Error rejecting changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to reject changeset' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Add changes to a changeset
router.post('/changesets/:id/changes', async (req, res) => {
  const targetId = req.params.id;
  const { changeIds } = req.body ?? {};

  if (!Array.isArray(changeIds) || changeIds.length === 0) {
    return res.status(400).json({ success: false, error: 'changeIds array is required' });
  }

  const normalizedIds = [...new Set(changeIds.map(id => String(id)))];
  const initialLocks = tryAcquireAll([
    `changeset:${targetId}`,
    ...normalizedIds.map(id => `change:${id}`),
  ]);
  if (!initialLocks) {
    return res.status(409).json({
      success: false,
      error: 'Changeset or one of the specified changes is already being processed',
    });
  }

  const heldLocks = [...initialLocks];
  try {
    const changeset = await getChangesetWithChanges(targetId);
    if (!changeset) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }
    
    if (changeset.changeset.status !== 'pending') {
      return res.status(400).json({ 
        success: false, 
        error: 'Cannot add changes to a non-pending changeset' 
      });
    }

    const foundChanges = await getPendingChangesByIds(normalizedIds);
    if (foundChanges.length !== normalizedIds.length) {
      return res.status(404).json({
        success: false,
        error: 'One or more specified changes were not found',
      });
    }

    const nonPending = foundChanges.filter(c => c.status !== 'pending');
    if (nonPending.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'Only pending changes can be moved between changesets',
      });
    }

    const sourceChangesetIds = [
      ...new Set(
        foundChanges
          .map(c => c.changesetId)
          .filter((id): id is string => Boolean(id) && id !== targetId)
      ),
    ];

    if (sourceChangesetIds.length > 0) {
      const sourceLocks = tryAcquireAll(sourceChangesetIds.map(id => `changeset:${id}`));
      if (!sourceLocks) {
        return res.status(409).json({
          success: false,
          error: 'Source changeset is already being processed',
        });
      }
      heldLocks.push(...sourceLocks);
    }
    
    // Move changes to this changeset
    const movedCount = await moveChangesToChangeset(normalizedIds, targetId);

    // Re-sync any source changesets whose last pending change was moved out
    for (const sourceId of sourceChangesetIds) {
      await syncChangesetStatus(sourceId, 'reviewer');
    }
    
    res.json({ 
      success: true, 
      message: `Added ${movedCount} changes to changeset`,
    });
  } catch (error) {
    console.error('Error adding changes to changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to add changes to changeset' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Delete a changeset
router.delete('/changesets/:id', async (req, res) => {
  const csLock = `changeset:${req.params.id}`;
  if (!tryAcquire(csLock)) {
    return res.status(409).json({
      success: false,
      error: 'Changeset is already being processed',
    });
  }

  const heldLocks = [csLock];
  try {
    const existing = await getChangesetWithChanges(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }

    const childLocks = tryAcquireAll(existing.changes.map(c => `change:${c.id}`));
    if (!childLocks) {
      return res.status(409).json({
        success: false,
        error: 'One or more changes in this changeset are already being processed',
      });
    }
    heldLocks.push(...childLocks);

    await deleteChangeset(req.params.id);
    res.json({ success: true, message: 'Changeset deleted' });
  } catch (error) {
    console.error('Error deleting changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to delete changeset' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Retry all failed changes in a changeset
router.post('/changesets/:id/retry', async (req, res) => {
  const csLock = `changeset:${req.params.id}`;
  if (!tryAcquire(csLock)) {
    return res.status(409).json({
      success: false,
      error: 'Changeset is already being processed',
    });
  }

  const heldLocks = [csLock];
  try {
    const result = await getChangesetWithChanges(req.params.id);
    if (!result) {
      return res.status(404).json({ success: false, error: 'Changeset not found' });
    }

    const failedChanges = result.changes.filter(c => c.status === 'failed');
    if (failedChanges.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Changeset has no failed changes to retry',
      });
    }

    const childLocks = tryAcquireAll(failedChanges.map(c => `change:${c.id}`));
    if (!childLocks) {
      return res.status(409).json({
        success: false,
        error: 'One or more changes in this changeset are already being processed',
      });
    }
    heldLocks.push(...childLocks);

    for (const change of failedChanges) {
      await resetFailedChangeToPending(change.id);
    }

    const changesetStatus = await syncChangesetStatus(
      req.params.id,
      req.body?.resolvedBy || 'reviewer'
    );

    res.json({
      success: true,
      message: `Reset ${failedChanges.length} failed ${failedChanges.length === 1 ? 'change' : 'changes'} to pending`,
      changesetStatus,
    });
  } catch (error) {
    console.error('Error retrying changeset:', error);
    res.status(500).json({ success: false, error: 'Failed to retry changeset' });
  } finally {
    releaseAll(heldLocks);
  }
});

// Delete all changesets (optionally by status)
router.delete('/changesets', async (req, res) => {
  try {
    const status = req.query.status as ChangeStatus | undefined;
    const deletedCount = await deleteChangesets(status);

    res.json({
      success: true,
      message: `Deleted ${deletedCount} changeset${deletedCount === 1 ? '' : 's'}`,
      deletedCount,
      scope: status || 'all',
    });
  } catch (error) {
    console.error('Error deleting changesets:', error);
    res.status(500).json({ success: false, error: 'Failed to delete changesets' });
  }
});

export default router;
