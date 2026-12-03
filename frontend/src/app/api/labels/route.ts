import { NextRequest, NextResponse } from 'next/server';
import { backendUrl, readBackendError, LABEL_TOKEN_COOKIE } from '@/lib/server-api';

// Every response carries per-request secrets; never prerender or cache it
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const { action } = await request.json();

    if (action !== 'add' && action !== 'update' && action !== 'delete') {
      return NextResponse.json({ error: 'action must be add, update, or delete' }, { status: 400 });
    }

    // The backend works out the DID and labels from the verification this token belongs to
    const labelToken = request.cookies.get(LABEL_TOKEN_COOKIE)?.value;
    if (!labelToken) {
      return NextResponse.json({ error: 'No completed verification found; please verify again' }, { status: 401 });
    }

    const response = await fetch(`${backendUrl()}/labels`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Label-Token': labelToken
      },
      body: JSON.stringify({ action }),
      cache: 'no-store'
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: await readBackendError(response, 'Failed to handle labels') },
        { status: response.status }
      );
    }

    return NextResponse.json(await response.json());
  } catch (error) {
    console.error('Failed to handle labels:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to handle labels' },
      { status: 500 }
    );
  }
}
