import { NextRequest, NextResponse } from 'next/server';
import {
  backendUrl,
  readBackendError,
  setSecretCookie,
  clearSecretCookie,
  VERIFICATION_COOKIE,
  LABEL_TOKEN_COOKIE
} from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

function errorRedirect(request: NextRequest, message: string) {
  return NextResponse.redirect(new URL(`/?error=${encodeURIComponent(message)}`, request.url));
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const iss = searchParams.get('iss');
    const error = searchParams.get('error');

    if (error) {
      return errorRedirect(request, error);
    }

    if (!code || !state || !iss) {
      return errorRedirect(request, 'Missing required parameters');
    }

    const verificationId = request.cookies.get(VERIFICATION_COOKIE)?.value;
    if (!verificationId) {
      return errorRedirect(request, 'ORCID verification missing or expired; please sign in with ORCID again');
    }

    // Forward the callback to our backend, which binds the logged-in DID to this
    // browser's ORCID verification
    const params = new URLSearchParams({ code, state, iss, provider: 'atproto' });
    const response = await fetch(`${backendUrl()}/oauth/callback?${params}`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'X-Verification-Id': verificationId
      },
      cache: 'no-store'
    });

    if (!response.ok) {
      return errorRedirect(request, await readBackendError(response, 'Failed to handle Bluesky callback'));
    }

    const { labelToken } = await response.json();
    if (!labelToken) {
      return errorRedirect(request, 'Missing label token in response');
    }

    const res = NextResponse.redirect(new URL('/verified', request.url));
    clearSecretCookie(res, VERIFICATION_COOKIE);
    setSecretCookie(res, LABEL_TOKEN_COOKIE, labelToken);
    return res;
  } catch (error) {
    console.error('Error handling Bluesky callback:', error);
    return errorRedirect(request, error instanceof Error ? error.message : 'Failed to handle Bluesky callback');
  }
}
