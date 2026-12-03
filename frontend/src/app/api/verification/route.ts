import { NextRequest, NextResponse } from 'next/server';
import { backendUrl, readBackendError, VERIFICATION_COOKIE, LABEL_TOKEN_COOKIE } from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

// Returns the server-stored verification record for this browser:
// ?stage=pending after ORCID login, ?stage=verified after Bluesky login
export async function GET(request: NextRequest) {
  try {
    const stage = request.nextUrl.searchParams.get('stage');
    const headers: Record<string, string> = { 'Accept': 'application/json' };

    if (stage === 'verified') {
      const labelToken = request.cookies.get(LABEL_TOKEN_COOKIE)?.value;
      if (!labelToken) {
        return NextResponse.json({ error: 'No completed verification found; please verify again' }, { status: 401 });
      }
      headers['X-Label-Token'] = labelToken;
    } else {
      const verificationId = request.cookies.get(VERIFICATION_COOKIE)?.value;
      if (!verificationId) {
        return NextResponse.json(
          { error: 'ORCID verification missing or expired; please sign in with ORCID again' },
          { status: 401 }
        );
      }
      headers['X-Verification-Id'] = verificationId;
    }

    const response = await fetch(`${backendUrl()}/verification`, { method: 'GET', headers, cache: 'no-store' });
    if (!response.ok) {
      return NextResponse.json(
        { error: await readBackendError(response, 'Failed to load verification') },
        { status: response.status }
      );
    }

    return NextResponse.json(await response.json());
  } catch (error) {
    console.error('Failed to load verification:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to load verification' },
      { status: 500 }
    );
  }
}
