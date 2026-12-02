import {NextResponse} from 'next/server';
import {requestDraftReroll} from '../../../../../lib/agent-bridge';
import {
  cookieValue,
  draftRerollEnabled,
  readSession,
  sameOriginWrite,
  sendSecretsConfigured
} from '../../../../../lib/owner-auth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const noStore = {'Cache-Control': 'no-store'};

function reject(status: number, code: string) {
  return NextResponse.json({ok: false, code}, {status, headers: noStore});
}

export async function POST(request: Request, context: {params: Promise<{draftId: string}>}) {
  if (!draftRerollEnabled()) return reject(403, 'REROLL_DISABLED');
  if (!sendSecretsConfigured()) return reject(503, 'NOT_CONFIGURED');
  if (!readSession(cookieValue(request.headers.get('cookie')))) return reject(401, 'UNAUTHORIZED');
  if (!sameOriginWrite(request)) return reject(403, 'UNAUTHORIZED');
  const {draftId} = await context.params;
  if (!/^\d+$/.test(draftId)) return reject(404, 'DRAFT_NOT_FOUND');
  const key = request.headers.get('idempotency-key') || '';
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(key)) return reject(422, 'INVALID_OPTION');
  const result = await requestDraftReroll(draftId, key);
  const ok = result.code === 'COMPLETED' || result.code === 'NOTIFICATION_FAILED' || result.code === 'NOTIFICATION_UNKNOWN';
  return NextResponse.json({
    ok,
    code: result.code,
    replacementDraftId: result.replacementDraftId || null
  }, {status: result.http, headers: noStore});
}
