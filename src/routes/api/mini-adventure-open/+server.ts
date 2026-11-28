// POST /api/mini-adventure-open — records that a DM opened the Mini Adventure easter egg (by
// clicking the dashboard clock). Fire-and-forget from the dashboard; the admin page shows how
// many distinct DMs have found it. Uses the real dm_auth account and skips admin impersonation,
// so support sessions don't count as the impersonated DM discovering it.
import type { RequestHandler } from './$types';
import { getDMBySessionId } from '$lib/server/dmModel';
import { recordMiniAdventureOpen } from '$lib/server/siteCounters';

export const POST: RequestHandler = async ({ cookies }) => {
	const sessionId = cookies.get('dm_auth');
	if (!sessionId) return new Response('Unauthorized', { status: 401 });
	if (cookies.get('dm_impersonate')) return new Response(null, { status: 204 });

	try {
		if (!(await getDMBySessionId(sessionId))) {
			return new Response('Unauthorized', { status: 401 });
		}
		await recordMiniAdventureOpen(sessionId);
	} catch (err) {
		console.error('[mini-adventure-open] failed to record', err);
	}
	return new Response(null, { status: 204 });
};
