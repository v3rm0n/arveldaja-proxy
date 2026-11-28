import { PendingChange, ApiCredentials } from '../types';

const DEFAULT_BASE_URL = 'https://demo-rmp-api.rik.ee/v1';

// Ensure a resolved request URL stays on the configured API host AND within
// its base path (e.g. /v1/). `new URL(path, base)` silently discards the base
// if `path` contains a scheme/authority ("https://evil.com/...") or escapes
// the base path via leading "//" or ".." segments.
function resolveApiUrl(rawPath: string, rawBaseUrl: string): URL {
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
  Object.entries(change.query).forEach(([key, value]) => {
    if (value) url.searchParams.append(key, value);
  });
  
  // Import auth module dynamically to avoid circular deps
  const { signRequest } = await import('./auth');
  
  // Generate fresh auth headers using the exact resolved pathname
  const authHeaders = signRequest(change.method, url.pathname, credentials);
  
  // Transform body format if needed (transactions -> postings)
  let requestBody = change.body;
  if (change.body && change.path.includes('/journals')) {
    try {
      const bodyObj = JSON.parse(change.body);
      const normalizeJournalPayload = (payload: any) => {
        if (payload.description && !payload.title) {
          payload.title = payload.description;
        }
        return payload;
      };

      if (bodyObj.transactions && !bodyObj.postings) {
        // Convert simplified format to API format
        const postings = [];
        for (const tx of bodyObj.transactions) {
          if (tx.debit_account) {
            postings.push({
              accounts_id: parseInt(tx.debit_account),
              type: 'D',
              amount: parseFloat(tx.amount),
              base_amount: parseFloat(tx.amount),
              cl_currencies_id: 'EUR',
              is_deleted: false,
            });
          }
          if (tx.credit_account) {
            postings.push({
              accounts_id: parseInt(tx.credit_account),
              type: 'C',
              amount: parseFloat(tx.amount),
              base_amount: parseFloat(tx.amount),
              cl_currencies_id: 'EUR',
              is_deleted: false,
            });
          }
        }
        
        const apiBody = normalizeJournalPayload({
          ...bodyObj,
          postings,
        });
        delete apiBody.transactions;
        requestBody = JSON.stringify(apiBody);
      } else {
        requestBody = JSON.stringify(normalizeJournalPayload(bodyObj));
      }
    } catch (e) {
      console.error('Failed to transform body:', e);
    }
  }
  
  // Execute request
  const response = await fetch(url.toString(), {
    method: change.method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: requestBody || undefined,
  });
  
  const responseData = await response.json();
  
  if (!response.ok) {
    throw new Error(`API error: ${response.status} - ${JSON.stringify(responseData)}`);
  }
  
  return responseData;
}

export async function forwardReadRequest(
  method: string,
  path: string,
  query: Record<string, string>,
  _headers: Record<string, string>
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
  Object.entries(query).forEach(([key, value]) => {
    if (value) url.searchParams.append(key, value);
  });
  
  const { signRequest } = await import('./auth');
  const authHeaders = signRequest(method, url.pathname, credentials);
  
  const response = await fetch(url.toString(), {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
  });
  
  const responseData = await response.json();
  
  if (!response.ok) {
    throw new Error(`API error: ${response.status} - ${JSON.stringify(responseData)}`);
  }
  
  return responseData;
}
