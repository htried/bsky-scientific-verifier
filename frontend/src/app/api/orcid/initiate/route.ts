import { NextResponse } from 'next/server';
import { backendUrl, readBackendError, setSecretCookie, ORCID_STATE_COOKIE } from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const response = await fetch(`${backendUrl()}/oauth/authorize?provider=orcid`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      cache: 'no-store'
    });

    if (!response.ok) {
      throw new Error(await readBackendError(response, 'Failed to initiate ORCID authentication'));
    }

    const { authUrl, state } = await response.json();
    if (!authUrl || !state) {
      throw new Error('No authorization URL in response');
    }

    // Pin the ORCID login to this browser; the callback rejects a state it didn't start
    const res = NextResponse.json({ authUrl });
    setSecretCookie(res, ORCID_STATE_COOKIE, state);
    return res;
  } catch (error) {
    console.error('Failed to initiate ORCID authentication:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to initiate ORCID authentication' },
      { status: 500 }
    );
  }
}
