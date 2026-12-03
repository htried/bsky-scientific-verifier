import { NextRequest, NextResponse } from 'next/server';
import {
  backendUrl,
  readBackendError,
  setSecretCookie,
  clearSecretCookie,
  ORCID_STATE_COOKIE,
  VERIFICATION_COOKIE
} from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

function errorRedirect(request: NextRequest, message: string) {
  const res = NextResponse.redirect(new URL(`/?error=${encodeURIComponent(message)}`, request.url));
  clearSecretCookie(res, ORCID_STATE_COOKIE);
  return res;
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');

    if (error) {
      return errorRedirect(request, error);
    }

    if (!code || !state) {
      return errorRedirect(request, 'Missing required parameters');
    }

    if (state !== request.cookies.get(ORCID_STATE_COOKIE)?.value) {
      return errorRedirect(request, 'ORCID login was not started from this browser; please try again');
    }

    const params = new URLSearchParams({ code, state, provider: 'orcid' });
    const response = await fetch(`${backendUrl()}/oauth/callback?${params}`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      cache: 'no-store'
    });

    if (!response.ok) {
      return errorRedirect(request, await readBackendError(response, 'Failed to handle ORCID callback'));
    }

    const { verificationId } = await response.json();
    if (!verificationId) {
      return errorRedirect(request, 'Missing verification id in response');
    }

    // The verify page loads the ORCID record from the backend with this id, so nothing
    // about the scientist travels through the URL
    const res = NextResponse.redirect(new URL('/verify', request.url));
    clearSecretCookie(res, ORCID_STATE_COOKIE);
    setSecretCookie(res, VERIFICATION_COOKIE, verificationId);
    return res;
  } catch (error) {
    console.error('Error handling ORCID callback:', error);
    return errorRedirect(request, error instanceof Error ? error.message : 'Failed to handle ORCID callback');
  }
}
