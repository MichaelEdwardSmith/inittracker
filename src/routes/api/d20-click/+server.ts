// POST /api/d20-click — counts a roll of the homepage d20. Public and fire-and-forget; the
// admin page shows the running total. A per-IP cooldown (a real roll animates for ~600ms)
// keeps a scripted loop from inflating the number too cheaply.
import type { RequestHandler } from './$types';
import { incrementSiteCounter } from '$lib/server/siteCounters';

const COOLDOWN_MS = 500;
const lastClickByIp = new Map<string, number>();

export const POST: RequestHandler = async ({ getClientAddress }) => {
	const ip = getClientAddress();
	const now = Date.now();
	const last = lastClickByIp.get(ip) ?? 0;
	if (now - last < COOLDOWN_MS) return new Response(null, { status: 204 });
	lastClickByIp.set(ip, now);

	// Keep the map from growing without bound on a long-running process.
	if (lastClickByIp.size > 10_000) {
		for (const [key, t] of lastClickByIp) if (now - t > COOLDOWN_MS) lastClickByIp.delete(key);
	}

	try {
		await incrementSiteCounter('homepageD20Rolls');
	} catch (err) {
		console.error('[d20-click] failed to increment', err);
	}
	return new Response(null, { status: 204 });
};
