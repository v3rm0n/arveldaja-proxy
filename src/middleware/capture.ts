import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { createPendingChange, createChangeset, getChangesetById } from '../db';
import { Changeset } from '../types';

// HTTP methods that modify data and require approval
const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const READ_METHODS = new Set(['GET']);

// Headers safe to persist in the audit log. Sensitive headers (Authorization,
// X-Proxy-Token, Cookie, etc.) must never be stored in SQLite or returned by
// read endpoints.
const SAFE_CAPTURED_HEADERS = new Set([
  'content-type',
  'accept',
  'accept-language',
  'user-agent',
  'x-changeset-id',
]);

export function isWriteOperation(method: string): boolean {
  return WRITE_METHODS.has(method.toUpperCase());
}

export function isReadOperation(method: string): boolean {
  return READ_METHODS.has(method.toUpperCase());
}

export function sanitizeCapturedHeaders(
  headers: Request['headers']
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!SAFE_CAPTURED_HEADERS.has(lower) || value === undefined) continue;
    sanitized[lower] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return sanitized;
}

export function captureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // Only capture write operations
  if (!isWriteOperation(req.method)) {
    return next();
  }

  // Generate unique ID for this change
  const changeId = randomUUID();
  
  // Store change ID on request for later use
  (req as any).changeId = changeId;

  // Get changeset ID from headers if provided
  const changesetId = req.headers['x-changeset-id'] as string | undefined;

  // Use the already-parsed body from express.json()
  const body = req.body ? JSON.stringify(req.body) : null;
  
  // Helper function to create the change
  const doCreateChange = (finalChangesetId: string) => {
    createPendingChange({
      id: changeId,
      changesetId: finalChangesetId,
      method: req.method,
      path: req.path,
      originalUrl: req.originalUrl,
      headers: sanitizeCapturedHeaders(req.headers),
      body: body,
      query: req.query as Record<string, string>,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      error: null,
    }).then(() => {
      console.log(`Captured ${req.method} ${req.path} as change ${changeId} in changeset ${finalChangesetId}`);
      
      // Return 202 Accepted with info about pending approval
      res.status(202).json({
        success: true,
        message: 'Change captured and pending approval',
        changeId,
        changesetId: finalChangesetId,
        status: 'pending',
        reviewUrl: `/review/${changeId}`,
      });
    }).catch((error) => {
      console.error('Failed to capture change:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to capture change for approval',
      });
    });
  };
  
  // If no changeset ID provided, auto-create a single-change changeset
  if (!changesetId) {
    const autoChangesetId = randomUUID();
    const changeset: Changeset = {
      id: autoChangesetId,
      name: `Change ${new Date().toLocaleString()}`,
      description: `Auto-created changeset for single change`,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
      resolvedBy: null,
    };
    
    createChangeset(changeset).then(() => {
      doCreateChange(autoChangesetId);
    }).catch((error) => {
      console.error('Failed to create auto-changeset:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create changeset for change',
      });
    });
  } else {
    getChangesetById(changesetId).then((existing) => {
      if (!existing) {
        res.status(404).json({
          success: false,
          error: `Changeset not found: ${changesetId}`,
        });
        return;
      }
      if (existing.status !== 'pending') {
        res.status(400).json({
          success: false,
          error: `Cannot add changes to a ${existing.status} changeset`,
        });
        return;
      }
      doCreateChange(existing.id);
    }).catch((error) => {
      console.error('Failed to validate changeset:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to validate changeset for change',
      });
    });
  }
}

export function getChangeId(req: Request): string | undefined {
  return (req as any).changeId;
}
