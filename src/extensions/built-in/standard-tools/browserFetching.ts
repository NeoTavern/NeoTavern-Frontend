import { getRequestHeaders } from '../../../utils/client';

/** The server plugin's browser fetching install state (Camoufox, used when a site blocks plain requests). */
export interface BrowserStatus {
  state: 'not-installed' | 'installing' | 'installed';
  progress?: string;
  error?: string;
}

async function readStatus(response: Response): Promise<BrowserStatus> {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }
  return response.json();
}

export async function getBrowserStatus(): Promise<BrowserStatus> {
  return readStatus(await fetch('/api/plugins/neo/browser', { headers: getRequestHeaders(), cache: 'no-cache' }));
}

export async function installBrowser(): Promise<BrowserStatus> {
  return readStatus(await fetch('/api/plugins/neo/browser/install', { method: 'POST', headers: getRequestHeaders() }));
}
