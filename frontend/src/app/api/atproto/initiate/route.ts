import { NextRequest, NextResponse } from 'next/server';
import { backendUrl, readBackendError, VERIFICATION_COOKIE } from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const { handle } = await request.json();

    if (!handle || typeof handle !== 'string') {
      return NextResponse.json({ error: 'Handle is required' }, { status: 400 });
    }

    const verificationId = request.cookies.get(VERIFICATION_COOKIE)?.value;
    if (!verificationId) {
      return NextResponse.json(
        { error: 'ORCID verification missing or expired; please sign in with ORCID again' },
        { status: 401 }
      );
    }

    const params = new URLSearchParams({ provider: 'atproto', handle });
    const response = await fetch(`${backendUrl()}/oauth/authorize?${params}`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'X-Verification-Id': verificationId
      },
      cache: 'no-store'
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: await readBackendError(response, 'Failed to initiate Bluesky authentication') },
        { status: response.status }
      );
    }

    const { authUrl } = await response.json();
    if (!authUrl) {
      throw new Error('No authorization URL in response');
    }

    return NextResponse.json({ authUrl });
  } catch (error) {
    console.error('Failed to initiate Bluesky authentication:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to initiate Bluesky authentication' },
      { status: 500 }
    );
  }
}
