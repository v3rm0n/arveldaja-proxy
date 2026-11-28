import dotenv from 'dotenv';
import path from 'path';

// Load credentials from the project root .env regardless of the launch cwd.
// MCP client configs (e.g. claude_desktop_config.json) must not carry the API
// secrets in their env blocks — the agent host can read its own config, while
// only this node process should ever see the credentials. Real environment
// variables still take precedence: dotenv never overrides existing values.
// Both src/utils (tsx) and dist/utils (compiled) are two levels below root.
dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

export const DEFAULT_API_BASE_URL = 'https://demo-rmp-api.rik.ee/v1';

export function getCurrentApiBaseUrl(): string {
  const raw = (process.env.API_BASE_URL || DEFAULT_API_BASE_URL).trim();
  return raw.replace(/\/+$/, '');
}
