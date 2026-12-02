// Yahoo! dice game API — in-memory game state + SSE broadcast.
// POST handles game actions; GET streams the game state to every participant.
// There is no hidden information in Yahoo, so all clients receive the same view.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { games, clients } from '$lib/server/yahooState';
import {
	DICE_COUNT,
	ROLLS_PER_TURN,
	TOTAL_ROUNDS,
	ALL_CATEGORIES,
	CATEGORY_LABELS,
	isYahoo,
	legalCategories,
	pointsFor,
	totals,
	type Category,
	type YahooGame,
	type YahooPlayer
} from '$lib/yahoo';
import { isValidSessionId } from '$lib/server/validate';

const encoder = new TextEncoder();
const MAX_PLAYERS = 8;
const GAME_OVER_TTL_MS = 5 * 60 * 1000;

// ── Helpers ──────────────────────────────────────────────────────────────────

function log(game: YahooGame, type: string, description: string): void {
	game.eventLog.push({ type, description, timestamp: Date.now() });
	if (game.eventLog.length > 40) game.eventLog.splice(0, game.eventLog.length - 40);
}

function filledCount(p: YahooPlayer): number {
	return ALL_CATEGORIES.filter((c) => p.sheet[c] !== undefined).length;
}

function activePlayers(game: YahooGame): YahooPlayer[] {
	return game.players.filter((p) => !p.left);
}

/** The round everyone is "in": the fewest completed turns among players still playing, plus one. */
function currentRound(game: YahooGame): number {
	const active = activePlayers(game);
	if (active.length === 0) return TOTAL_ROUNDS;
	return Math.min(TOTAL_ROUNDS, Math.min(...active.map(filledCount)) + 1);
}

function broadcast(game: YahooGame): void {
	game.round = currentRound(game);
	const subs = clients.get(game.sessionId);
	if (!subs) return;
	const msg = encoder.encode(`data: ${JSON.stringify(game)}\n\n`);
	for (const ctrl of subs) {
		try {
			ctrl.enqueue(msg);
		} catch {
			subs.delete(ctrl);
		}
	}
}

function broadcastInactive(sessionId: string): void {
	const subs = clients.get(sessionId);
	if (!subs) return;
	const msg = encoder.encode(`data: ${JSON.stringify({ status: 'inactive' })}\n\n`);
	for (const ctrl of subs) {
		try {
			ctrl.enqueue(msg);
		} catch {
			subs.delete(ctrl);
		}
	}
}

function resetDice(game: YahooGame): void {
	game.dice = Array(DICE_COUNT).fill(0);
	game.held = Array(DICE_COUNT).fill(false);
	game.rollsLeft = ROLLS_PER_TURN;
}

function endGame(game: YahooGame): void {
	game.status = 'game_over';
	game.currentPlayerId = null;
	const contenders = activePlayers(game);
	const best = Math.max(...contenders.map((p) => totals(p.sheet, p.yahooBonuses).grand), -1);
	game.winnerIds = contenders
		.filter((p) => totals(p.sheet, p.yahooBonuses).grand === best)
		.map((p) => p.id);
	if (game.winnerIds.length > 0) {
		const names = contenders
			.filter((p) => game.winnerIds.includes(p.id))
			.map((p) => p.name)
			.join(' & ');
		log(
			game,
			'game_over',
			`🏆 ${names} win${game.winnerIds.length === 1 ? 's' : ''} Yahoo with ${best}!`
		);
	} else {
		log(game, 'game_over', 'Game over — no players remain.');
	}
	broadcast(game);
	const sessionId = game.sessionId;
	setTimeout(() => {
		// Only clear it if it's still this finished game (a new one may have been created since).
		if (games.get(sessionId) === game) games.delete(sessionId);
	}, GAME_OVER_TTL_MS);
}

/** Pass the turn to the next player (in seating order) who still has boxes to fill. */
function advanceTurn(game: YahooGame, fromId: string): void {
	const n = game.players.length;
	const start = game.players.findIndex((p) => p.id === fromId);
	for (let step = 1; step <= n; step++) {
		const candidate = game.players[(start + step + n) % n];
		if (!candidate.left && filledCount(candidate) < TOTAL_ROUNDS) {
			game.currentPlayerId = candidate.id;
			resetDice(game);
			return;
		}
	}
	endGame(game);
}

function newGame(sessionId: string, dmRole: 'player' | 'observer'): YahooGame {
	return {
		sessionId,
		status: 'lobby',
		dmRole,
		players: [],
		currentPlayerId: null,
		round: 0,
		dice: Array(DICE_COUNT).fill(0),
		held: Array(DICE_COUNT).fill(false),
		rollsLeft: ROLLS_PER_TURN,
		winnerIds: [],
		eventLog: []
	};
}

function newPlayer(id: string, name: string): YahooPlayer {
	return { id, name: name.slice(0, 40), sheet: {}, yahooBonuses: 0, left: false };
}

// ── GET — SSE stream / JSON snapshot ─────────────────────────────────────────

export const GET: RequestHandler = ({ url }) => {
	const sessionId = url.searchParams.get('session');
	if (!sessionId || !isValidSessionId(sessionId)) {
		return new Response('Missing or invalid session', { status: 400 });
	}

	// JSON snapshot path — polling fallback for clients whose SSE is unreliable
	if (url.searchParams.get('json') === 'true') {
		const game = games.get(sessionId);
		return json(game ?? { status: 'inactive' });
	}

	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	let ping: ReturnType<typeof setInterval> | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			ctrl = c;
			if (!clients.has(sessionId)) clients.set(sessionId, new Set());
			clients.get(sessionId)!.add(ctrl);

			const game = games.get(sessionId);
			ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(game ?? { status: 'inactive' })}\n\n`));

			ping = setInterval(() => {
				try {
					ctrl.enqueue(encoder.encode(': ping\n\n'));
				} catch {
					clearInterval(ping);
				}
			}, 25000);
		},
		cancel() {
			clearInterval(ping);
			clients.get(sessionId)?.delete(ctrl);
		}
	});

	return new Response(stream, {
		headers: {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		}
	});
};

// ── POST — game actions ──────────────────────────────────────────────────────

export const POST: RequestHandler = async ({ request }) => {
	const body = await request.json().catch(() => null);
	if (!body?.action || !body?.sessionId || !isValidSessionId(body.sessionId)) {
		return json({ error: 'Missing action or valid sessionId' }, { status: 400 });
	}
	const { action, sessionId } = body as { action: string; sessionId: string };

	// ── create ────────────────────────────────────────────────────────────────
	if (action === 'create') {
		const dmRole: 'player' | 'observer' = body.dmRole === 'player' ? 'player' : 'observer';
		const dmName = typeof body.dmName === 'string' && body.dmName ? body.dmName : 'Dungeon Master';
		const game = newGame(sessionId, dmRole);
		if (dmRole === 'player') {
			game.players.push(newPlayer('dm', dmName));
			log(game, 'joined', `${dmName} (DM) joined the lobby.`);
		}
		games.set(sessionId, game);
		broadcast(game);
		return json({ ok: true });
	}

	const game = games.get(sessionId);
	if (!game) return json({ error: 'No active game for this session' }, { status: 404 });

	// ── join ──────────────────────────────────────────────────────────────────
	if (action === 'join') {
		const { playerId, playerName } = body as { playerId?: string; playerName?: string };
		if (!playerId || !playerName)
			return json({ error: 'Missing playerId or playerName' }, { status: 400 });
		if (game.status !== 'lobby') return json({ error: 'Game already started' }, { status: 400 });
		if (game.players.some((p) => p.id === playerId)) return json({ ok: true });
		if (game.players.length >= MAX_PLAYERS)
			return json({ error: `Table is full (${MAX_PLAYERS} players)` }, { status: 400 });
		game.players.push(newPlayer(playerId, playerName));
		log(game, 'joined', `${playerName} joined the lobby.`);
		broadcast(game);
		return json({ ok: true });
	}

	// ── leave (a player leaving, or the DM removing someone) ──────────────────
	if (action === 'leave') {
		const { playerId } = body as { playerId?: string };
		const player = game.players.find((p) => p.id === playerId);
		if (!player) return json({ ok: true });
		if (game.status === 'lobby') {
			game.players = game.players.filter((p) => p.id !== playerId);
			broadcast(game);
		} else if (game.status === 'playing' && !player.left) {
			player.left = true;
			log(game, 'left', `${player.name} left the game.`);
			if (game.currentPlayerId === player.id) advanceTurn(game, player.id);
			else if (activePlayers(game).length === 0) endGame(game);
			broadcast(game);
		}
		return json({ ok: true });
	}

	// ── start ─────────────────────────────────────────────────────────────────
	if (action === 'start') {
		if (game.status !== 'lobby') return json({ error: 'Game already started' }, { status: 400 });
		if (game.players.length < 1) return json({ error: 'Need at least 1 player' }, { status: 400 });
		game.status = 'playing';
		game.currentPlayerId = game.players[0].id;
		resetDice(game);
		log(
			game,
			'game_start',
			`Game on! ${game.players.length} player${game.players.length === 1 ? '' : 's'} — ${game.players[0].name} rolls first.`
		);
		broadcast(game);
		return json({ ok: true });
	}

	// ── roll — client reports the 3D dice results for the dice being rolled ───
	if (action === 'roll') {
		const { playerId, held, values } = body as {
			playerId?: string;
			held?: boolean[];
			values?: number[];
		};
		if (game.status !== 'playing')
			return json({ error: 'Game is not in progress' }, { status: 400 });
		if (game.currentPlayerId !== playerId) return json({ error: 'Not your turn' }, { status: 400 });
		if (game.rollsLeft <= 0)
			return json({ error: 'No rolls left — pick a category' }, { status: 400 });

		const firstRoll = game.rollsLeft === ROLLS_PER_TURN;
		const keep: boolean[] = firstRoll
			? Array(DICE_COUNT).fill(false)
			: Array.isArray(held) && held.length === DICE_COUNT
				? held.map(Boolean)
				: Array(DICE_COUNT).fill(false);
		const rolling = keep.filter((k) => !k).length;
		if (rolling === 0) return json({ error: 'Select at least one die to roll' }, { status: 400 });
		if (
			!Array.isArray(values) ||
			values.length !== rolling ||
			values.some((v) => !Number.isInteger(v) || v < 1 || v > 6)
		) {
			return json({ error: 'Invalid dice values' }, { status: 400 });
		}

		let next = 0;
		game.dice = game.dice.map((d, i) => (keep[i] ? d : values[next++]));
		game.held = keep;
		game.rollsLeft--;

		const player = game.players.find((p) => p.id === playerId)!;
		log(game, 'roll', `${player.name} rolled ${game.dice.join(' ')}.`);
		if (isYahoo(game.dice))
			log(game, 'yahoo', `🎉 YAHOO! ${player.name} rolled five ${game.dice[0]}s!`);
		broadcast(game);
		return json({ ok: true });
	}

	// ── score — lock the dice into a category and end the turn ────────────────
	if (action === 'score') {
		const { playerId, category } = body as { playerId?: string; category?: string };
		if (game.status !== 'playing')
			return json({ error: 'Game is not in progress' }, { status: 400 });
		if (game.currentPlayerId !== playerId) return json({ error: 'Not your turn' }, { status: 400 });
		if (game.rollsLeft === ROLLS_PER_TURN)
			return json({ error: 'Roll the dice first' }, { status: 400 });
		if (!ALL_CATEGORIES.includes(category as Category))
			return json({ error: 'Unknown category' }, { status: 400 });

		const player = game.players.find((p) => p.id === playerId)!;
		const cat = category as Category;
		if (!legalCategories(player.sheet, game.dice).includes(cat))
			return json({ error: "You can't score in that box right now" }, { status: 400 });

		const points = pointsFor(cat, game.dice, player.sheet);
		const bonus = isYahoo(game.dice) && player.sheet.yahoo === 50;
		if (bonus) player.yahooBonuses++;
		player.sheet[cat] = points;

		log(
			game,
			'score',
			`${player.name} scored ${points} in ${CATEGORY_LABELS[cat]}${bonus ? ' (+100 Yahoo bonus!)' : ''}.`
		);
		advanceTurn(game, player.id);
		broadcast(game);
		return json({ ok: true });
	}

	// ── end_game ──────────────────────────────────────────────────────────────
	if (action === 'end_game') {
		games.delete(sessionId);
		broadcastInactive(sessionId);
		return json({ ok: true });
	}

	return json({ error: 'Unknown action' }, { status: 400 });
};
