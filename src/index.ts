import './utils/env';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { initDatabase, closeDatabase } from './db';
import { captureMiddleware, isReadOperation, isWriteOperation } from './middleware/capture';
import apiRoutes from './routes/api';
import companyRoutes from './routes/company';
import changesetRoutes from './routes/changesets';
import mcpRoutes from './routes/mcp';
import { forwardReadRequest, UpstreamApiError } from './utils/executor';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// CORS: restrict to an explicit allowlist instead of reflecting any origin.
// Defaults to the local review UI. A wildcard policy would let any website the
// user visits issue cross-origin write/approval requests against this server.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || `http://localhost:${PORT}`)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser clients (no Origin header) and allowlisted origins only.
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
  })
);

app.use(express.json());

// Optional shared-secret guard for state-changing operations (and optionally reads).
// - PROXY_AUTH_TOKEN: gates proxy writes (/proxy/*) and MCP (/mcp), plus acts as
//   the fallback token for management/approval routes when APPROVAL_AUTH_TOKEN is unset.
// - APPROVAL_AUTH_TOKEN: when set, human management mutations (/api/*) require this
//   separate secret instead of PROXY_AUTH_TOKEN, so PROXY_AUTH_TOKEN can be placed
//   in MCP client configs without granting approval/execution capability.
// - REQUIRE_AUTH_FOR_READS=true: also require a valid token on read API/proxy routes.
const PROXY_AUTH_TOKEN = process.env.PROXY_AUTH_TOKEN;
const APPROVAL_AUTH_TOKEN = process.env.APPROVAL_AUTH_TOKEN;
const REQUIRE_AUTH_FOR_READS = process.env.REQUIRE_AUTH_FOR_READS === 'true';
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function timingSafeEqualStr(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function extractProvidedToken(req: express.Request): string | undefined {
  const authHeader = req.headers['authorization'];
  const bearer =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length)
      : undefined;
  return bearer || (req.headers['x-proxy-token'] as string | undefined);
}

app.use((req, res, next) => {
  const method = req.method.toUpperCase();
  const isMutating = MUTATING_METHODS.has(method);
  const isApiRoute = req.path.startsWith('/api/');
  const isProtectedRead =
    !isMutating &&
    REQUIRE_AUTH_FOR_READS &&
    (isApiRoute || req.path.startsWith('/proxy/') || req.path === '/test-connection') &&
    req.path !== '/api/status';

  if (!isMutating && !isProtectedRead) return next();

  const provided = extractProvidedToken(req);

  if (isMutating && isApiRoute) {
    // Management/approval mutations: require APPROVAL_AUTH_TOKEN if configured,
    // otherwise fall back to PROXY_AUTH_TOKEN.
    const requiredToken = APPROVAL_AUTH_TOKEN || PROXY_AUTH_TOKEN;
    if (!requiredToken) return next();
    if (provided && timingSafeEqualStr(provided, requiredToken)) {
      return next();
    }
    return res.status(401).json({
      success: false,
      error: APPROVAL_AUTH_TOKEN
        ? 'Unauthorized: a valid approval auth token is required for management operations'
        : 'Unauthorized: a valid proxy auth token is required for write operations',
    });
  }

  // Proxy writes, /mcp, or protected reads
  const allowedTokens = isProtectedRead
    ? [APPROVAL_AUTH_TOKEN, PROXY_AUTH_TOKEN].filter((t): t is string => Boolean(t))
    : [PROXY_AUTH_TOKEN].filter((t): t is string => Boolean(t));

  if (allowedTokens.length === 0) return next();

  if (provided && allowedTokens.some((t) => timingSafeEqualStr(provided, t))) {
    return next();
  }

  return res.status(401).json({
    success: false,
    error: 'Unauthorized: a valid proxy auth token is required',
  });
});

// Static assets and the review UI live in <root>/public. Resolve relative to
// the code (src/ and dist/ are both one level below the root), not the cwd,
// so the server works no matter where it is launched from.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

app.use(express.static(PUBLIC_DIR));

// API Routes
app.use('/api', apiRoutes);
app.use('/api', companyRoutes);
app.use('/api', changesetRoutes);

// MCP endpoint (Streamable HTTP). Every MCP message arrives as a POST, so when
// PROXY_AUTH_TOKEN is set the auth guard above applies to all MCP traffic —
// clients must send the token even for read-only tools.
app.use(mcpRoutes);

// Proxy endpoint - captures writes, forwards reads.
// Express 5 (path-to-regexp v8) requires named wildcards: '/proxy/*' -> '/proxy/*splat'.
app.all('/proxy/*splat', captureMiddleware, async (req, res) => {
  // If it's a write operation, captureMiddleware already responded
  if (isWriteOperation(req.method)) {
    return;
  }

  // Only allow explicit read methods (GET) to pass through to upstream
  if (!isReadOperation(req.method)) {
    return res.status(405).json({
      success: false,
      error: `Method ${req.method} is not allowed on proxy endpoint`,
    });
  }

  // Forward read requests to the actual API
  try {
    // Remove /proxy prefix - the base URL already includes /v1
    const targetPath = req.path.replace(/^\/proxy/, '');
    const result = await forwardReadRequest(
      req.method,
      targetPath,
      req.query as Record<string, unknown>
    );
    
    res.json(result);
  } catch (error) {
    if (error instanceof UpstreamApiError) {
      if (error.body !== null && typeof error.body === 'object') {
        return res.status(error.status).json(error.body);
      }
      return res.status(error.status).json({
        success: false,
        error: error.message,
      });
    }
    console.error('Proxy error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to forward request',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// Serve review UI. Express 5 dropped the '?' optional modifier; use a brace group.
// Pass the file relative to a root option: sendFile's dotfile check then only
// applies to 'index.html', not to every segment of the absolute path (a
// project under a dot-directory would otherwise 404).
app.get('/review{/:id}', (req, res) => {
  res.sendFile('index.html', { root: PUBLIC_DIR });
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Test API connectivity
app.get('/test-connection', async (req, res) => {
  try {
    const { forwardReadRequest } = await import('./utils/executor');
    const result = await forwardReadRequest(
      'GET',
      '/accounts',
      {},
      {}
    );
    res.json({ 
      success: true, 
      message: 'Successfully connected to e-Financials API',
      data: result
    });
  } catch (error) {
    res.status(500).json({ 
      success: false, 
      error: 'Failed to connect to e-Financials API',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// Global JSON error handler (malformed JSON, CORS rejections, unexpected errors)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ success: false, error: 'Not allowed by CORS' });
  }
  if (err instanceof SyntaxError && 'status' in err && (err as any).status === 400) {
    return res.status(400).json({ success: false, error: 'Invalid JSON request body' });
  }
  console.error('Unhandled request error:', err);
  return res.status(500).json({ success: false, error: 'Internal server error' });
});

// Initialize and start
async function start() {
  try {
    await initDatabase();
    console.log('Database initialized');
    
    const server = app.listen(PORT, HOST, () => {
      console.log(`
╔══════════════════════════════════════════════════════════╗
║           e-arveldaja Proxy Server                       ║
╠══════════════════════════════════════════════════════════╣
║  Bind:        ${`${HOST}:${PORT}`.padEnd(45)}║
║  API:         http://localhost:${PORT}/api${' '.repeat(23)}║
║  Review UI:   http://localhost:${PORT}/review${' '.repeat(20)}║
║  Proxy:       http://localhost:${PORT}/proxy${' '.repeat(21)}║
║  MCP:         http://localhost:${PORT}/mcp${' '.repeat(23)}║
╚══════════════════════════════════════════════════════════╝
      `);
    });

    const shutdown = (signal: string) => {
      console.log(`Received ${signal}, shutting down gracefully...`);
      server.close(() => {
        closeDatabase()
          .catch((err) => console.error('Error closing database:', err))
          .finally(() => process.exit(0));
      });
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

start();
