import { NextResponse } from 'next/server';

// Server-only helpers for the Next.js API routes. The verification secrets live in
// httpOnly cookies so they never appear in URLs, browser history, or page JavaScript.

export const ORCID_STATE_COOKIE = 'bsv_orcid_state';
export const VERIFICATION_COOKIE = 'bsv_verification';
export const LABEL_TOKEN_COOKIE = 'bsv_label_token';

const COOKIE_PATHS: Record<string, string> = {
  [ORCID_STATE_COOKIE]: '/api/orcid',
  [VERIFICATION_COOKIE]: '/api',
  [LABEL_TOKEN_COOKIE]: '/api'
};

// Keep in sync with the TTLs in backend/src/lambda/verification-store.ts
const COOKIE_MAX_AGE: Record<string, number> = {
  [ORCID_STATE_COOKIE]: 10 * 60,
  [VERIFICATION_COOKIE]: 30 * 60,
  [LABEL_TOKEN_COOKIE]: 30 * 24 * 60 * 60
};

export function backendUrl(): string {
  const apiUrl = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL;
  if (!apiUrl) {
    throw new Error('API URL not configured');
  }
  return apiUrl.replace(/\/$/, '');
}

export function setSecretCookie(response: NextResponse, name: string, value: string) {
  response.cookies.set(name, value, {
    httpOnly: true,
    secure: true,
    // Lax so the cookie is sent on the top-level redirect back from ORCID/Bluesky
    sameSite: 'lax',
    path: COOKIE_PATHS[name],
    maxAge: COOKIE_MAX_AGE[name]
  });
}

export function clearSecretCookie(response: NextResponse, name: string) {
  response.cookies.set(name, '', { httpOnly: true, secure: true, sameSite: 'lax', path: COOKIE_PATHS[name], maxAge: 0 });
}

export async function readBackendError(response: Response, fallback: string): Promise<string> {
  try {
    const data = await response.json();
    return data.error || fallback;
  } catch {
    return fallback;
  }
}
