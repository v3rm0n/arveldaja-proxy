import { PendingChange, ApiCredentials } from '../types';

const DEFAULT_BASE_URL = 'https://demo-rmp-api.rik.ee/v1';
const DEFAULT_TIMEOUT_MS = 30_000;

export class UpstreamApiError extends Error {
  public readonly status: number;
  public readonly body: unknown;

  constructor(status: number, body: unknown) {
    const serialized = typeof body === 'string' ? body : JSON.stringify(body);
    super(`API error: ${status} - ${serialized}`);
    this.name = 'UpstreamApiError';
    this.status = status;
    this.body = body;
  }
}

function getTimeoutMs(): number {
  const parsed = Number(process.env.API_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function appendQueryParams(url: URL, query: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null && item !== '') {
          url.searchParams.append(key, String(item));
        }
      }
    } else if (value !== undefined && value !== null && value !== '') {
      url.searchParams.append(key, String(value));
    }
  }
}

async function parseUpstreamResponse(response: Response): Promise<any> {
  if (response.status === 204 || response.status === 205) {
    if (!response.ok) {
      throw new UpstreamApiError(response.status, null);
    }
    return null;
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    throw new UpstreamApiError(response.status, parsed);
  }

  return parsed;
}

export function transformJournalPayload(bodyObj: any): any {
  if (!bodyObj || typeof bodyObj !== 'object') return bodyObj;

  const normalize = (payload: any) => {
    const copy = { ...payload };
    if (copy.description && !copy.title) {
      copy.title = copy.description;
    }
    return copy;
  };

  if (Array.isArray(bodyObj.transactions) && !bodyObj.postings) {
    const postings = [];
    for (const tx of bodyObj.transactions) {
      const amount = parseFloat(String(tx.amount));
      if (!Number.isFinite(amount)) {
        throw new Error(`Invalid transaction amount: ${String(tx.amount)}`);
      }
      const currency = tx.cl_currencies_id || tx.currency || 'EUR';

      const buildPosting = (accountRaw: unknown, type: 'D' | 'C', dimensionRaw: unknown) => {
        const accountId = parseInt(String(accountRaw), 10);
        if (!Number.isInteger(accountId)) {
          throw new Error(`Invalid account code: ${String(accountRaw)}`);
        }
        const posting: Record<string, unknown> = {
          accounts_id: accountId,
          type,
          amount,
          base_amount: amount,
          cl_currencies_id: currency,
          is_deleted: false,
        };
        if (dimensionRaw !== undefined && dimensionRaw !== null && dimensionRaw !== '') {
          const dimId = Number(dimensionRaw);
          posting.accounts_dimensions_id = Number.isFinite(dimId) ? dimId : dimensionRaw;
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
        postings.push(
          buildPosting(tx.debit_account, 'D', tx.debit_dimension_id ?? tx.accounts_dimensions_id)
        );
      }
      if (tx.credit_account) {
        postings.push(
          buildPosting(tx.credit_account, 'C', tx.credit_dimension_id ?? tx.accounts_dimensions_id)
        );
      }
    }

    const apiBody = normalize({
      ...bodyObj,
      postings,
    });
    delete apiBody.transactions;
    return apiBody;
  }

  return normalize(bodyObj);
}

// Ensure a resolved request URL stays on the configured API host AND within
// its base path (e.g. /v1/). `new URL(path, base)` silently discards the base
// if `path` contains a scheme/authority ("https://evil.com/...") or escapes
// the base path via leading "//" or ".." segments.
export function resolveApiUrl(rawPath: string, rawBaseUrl: string): URL {
  const baseUrl = rawBaseUrl.endsWith('/') ? rawBaseUrl : `${rawBaseUrl}/`;
  const parsedBase = new URL(baseUrl);
  const basePathPrefix = parsedBase.pathname; // always ends with '/'

  const apiPath = rawPath.replace(/^\/proxy/, '');
  // Strip any leading base path prefix (e.g. /v1/) and all leading slashes
  // so relative resolution stays inside baseUrl.
  const withoutBasePrefix = apiPath.startsWith(basePathPrefix)
    ? apiPath.slice(basePathPrefix.length)
    : apiPath.replace(/^\/v1\//, '');
  const cleanPath = withoutBasePrefix.replace(/^\/+/, '');

  const url = new URL(cleanPath, baseUrl);
  if (url.origin !== parsedBase.origin) {
    throw new Error(`Refusing to forward request to non-allowlisted host: ${url.origin}`);
  }
  if (!url.pathname.startsWith(basePathPrefix)) {
    throw new Error(`Refusing to forward request outside API base path: ${url.pathname}`);
  }
  return url;
}

export async function executeChange(change: PendingChange): Promise<any> {
  // Get credentials from environment
  const credentials: ApiCredentials = {
    apiKeyId: process.env.API_KEY_ID || '',
    apiKeyPublic: process.env.API_KEY_PUBLIC || '',
    apiKeyPassword: process.env.API_KEY_PASSWORD || '',
    baseUrl: process.env.API_BASE_URL || DEFAULT_BASE_URL,
  };
  
  if (!credentials.apiKeyId || !credentials.apiKeyPublic || !credentials.apiKeyPassword) {
    throw new Error('API credentials not configured');
  }
  
  const url = resolveApiUrl(change.path, credentials.baseUrl);
  appendQueryParams(url, change.query || {});
  
  // Import auth module dynamically to avoid circular deps
  const { signRequest } = await import('./auth');
  
  // Generate fresh auth headers using the exact resolved pathname
  const authHeaders = signRequest(change.method, url.pathname, credentials);
  
  // Transform body format if needed (transactions -> postings)
  let requestBody = change.body;
  if (change.body && change.path.includes('/journals')) {
    const bodyObj = JSON.parse(change.body);
    requestBody = JSON.stringify(transformJournalPayload(bodyObj));
  }
  
  // Execute request
  const response = await fetch(url.toString(), {
    method: change.method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: requestBody || undefined,
    signal: AbortSignal.timeout(getTimeoutMs()),
  });
  
  return parseUpstreamResponse(response);
}

export async function forwardReadRequest(
  method: string,
  path: string,
  query: Record<string, unknown>,
  _headers: Record<string, string> = {}
): Promise<any> {
  const credentials: ApiCredentials = {
    apiKeyId: process.env.API_KEY_ID || '',
    apiKeyPublic: process.env.API_KEY_PUBLIC || '',
    apiKeyPassword: process.env.API_KEY_PASSWORD || '',
    baseUrl: process.env.API_BASE_URL || DEFAULT_BASE_URL,
  };
  
  if (!credentials.apiKeyId || !credentials.apiKeyPublic || !credentials.apiKeyPassword) {
    throw new Error('API credentials not configured');
  }
  
  const url = resolveApiUrl(path, credentials.baseUrl);
  appendQueryParams(url, query || {});
  
  const { signRequest } = await import('./auth');
  const authHeaders = signRequest(method, url.pathname, credentials);
  
  const response = await fetch(url.toString(), {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    signal: AbortSignal.timeout(getTimeoutMs()),
  });
  
  return parseUpstreamResponse(response);
}
