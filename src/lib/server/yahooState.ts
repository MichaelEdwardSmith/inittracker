// Shared in-memory state for the Yahoo! dice game.
// Lives in its own module so the Maps survive Vite HMR re-evaluation of the route
// handler (+server.ts), just like liarsDiceState.ts and sseState.ts.

import type { YahooGame } from '$lib/yahoo';

/** One game per DM game session, keyed by the 6-char public session ID. */
export const games = new Map<string, YahooGame>();

/** SSE subscribers per session. Yahoo has no hidden information, so everyone gets the same view. */
export const clients = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
