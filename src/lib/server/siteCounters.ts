// Tiny named counters for site-wide trivia (e.g. how many times the homepage d20 was rolled).
// One document per counter in the `siteCounters` collection: { _id: name, count }.
import { getDb } from './db';

type CounterDoc = { _id: string; count: number };

export type SiteCounterName = 'homepageD20Rolls';

async function counters() {
	return (await getDb()).collection<CounterDoc>('siteCounters');
}

export async function incrementSiteCounter(name: SiteCounterName): Promise<void> {
	await (await counters()).updateOne({ _id: name }, { $inc: { count: 1 } }, { upsert: true });
}

export async function getSiteCounter(name: SiteCounterName): Promise<number> {
	const doc = await (await counters()).findOne({ _id: name });
	return doc?.count ?? 0;
}

// ── Mini Adventure easter egg ────────────────────────────────────────────────────────────────
// One document per DM who has opened it (the dashboard clock), keyed by their auth session ID,
// so the admin page can show how many distinct DMs found it as well as the total opens.
type EasterEggDoc = { _id: string; opens: number; firstAt: Date; lastAt: Date };

async function easterEggOpens() {
	return (await getDb()).collection<EasterEggDoc>('miniAdventureOpens');
}

export async function recordMiniAdventureOpen(dmSessionId: string): Promise<void> {
	const now = new Date();
	await (
		await easterEggOpens()
	).updateOne(
		{ _id: dmSessionId },
		{ $inc: { opens: 1 }, $set: { lastAt: now }, $setOnInsert: { firstAt: now } },
		{ upsert: true }
	);
}

export async function getMiniAdventureStats(): Promise<{ dms: number; opens: number }> {
	const [row] = await (await easterEggOpens())
		.aggregate<{
			dms: number;
			opens: number;
		}>([{ $group: { _id: null, dms: { $sum: 1 }, opens: { $sum: '$opens' } } }])
		.toArray();
	return { dms: row?.dms ?? 0, opens: row?.opens ?? 0 };
}
