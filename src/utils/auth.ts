import crypto from 'crypto';
import { ApiCredentials } from '../types';

export function signRequest(
  method: string,
  path: string,
  credentials: ApiCredentials
): { 'X-AUTH-QUERYTIME': string; 'X-AUTH-KEY': string } {
  const timestamp = getUtcTimestamp();
  
  // Sign only the path (not query params)
  const pathToSign = path.split('?')[0];
  const payload = `${credentials.apiKeyId}:${timestamp}:${pathToSign}`;
  
  const signature = crypto
    .createHmac('sha384', credentials.apiKeyPassword)
    .update(payload)
    .digest('base64');
  
  return {
    'X-AUTH-QUERYTIME': timestamp,
    'X-AUTH-KEY': `${credentials.apiKeyPublic}:${signature}`,
  };
}

function getUtcTimestamp(): string {
  const now = new Date();
  return now.toISOString().replace(/\.\d{3}Z$/, '');
}
