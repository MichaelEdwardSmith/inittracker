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
