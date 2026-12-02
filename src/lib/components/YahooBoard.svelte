<!-- Yahoo! game board — shared by the DM modal and the player panel.
     Owns the SSE subscription, the lobby, the dice tray (3D roll + click-to-hold) and the
     scorecard. `isDm` adds the DM-only controls (open lobby, start, end, remove player). -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { triggerRoll, diceOverlay } from '$lib/diceOverlay.svelte';
	import {
		UPPER_CATEGORIES,
		LOWER_CATEGORIES,
		CATEGORY_LABELS,
		CATEGORY_HINTS,
		DICE_COUNT,
		ROLLS_PER_TURN,
		TOTAL_ROUNDS,
		UPPER_BONUS_THRESHOLD,
		legalCategories,
		pointsFor,
		totals,
		type Category,
		type YahooGame
	} from '$lib/yahoo';

	interface Props {
		sessionId: string;
		/** This viewer's player ID — null for spectators and the observing DM. */
		playerId: string | null;
		playerName: string | null;
		isDm?: boolean;
		dmName?: string;
		/** Bindable so a wrapper can show/hide itself depending on whether a game exists. */
		game?: YahooGame | null;
	}
	let {
		sessionId,
		playerId,
		playerName,
		isDm = false,
		dmName = 'Dungeon Master',
		game = $bindable(null)
	}: Props = $props();

	let error = $state<string | null>(null);
	let rolling = $state(false);
	let localHeld = $state<boolean[]>(Array(DICE_COUNT).fill(false));
	let selected = $state<Category | null>(null);
	let dmPlays = $state(false); // DM setup: also take a seat at the table

	// ── Live connection ──────────────────────────────────────────────────────
	function apply(data: YahooGame | { status: 'inactive' }) {
		game = data.status === 'inactive' ? null : (data as YahooGame);
	}

	$effect(() => {
		const source = new EventSource(`/api/yahoo?session=${encodeURIComponent(sessionId)}`);
		source.onmessage = (e) => {
			try {
				apply(JSON.parse(e.data));
			} catch {
				/* ignore malformed frame */
			}
		};
		source.onerror = () => {};
		return () => source.close();
	});

	// Polling fallback so a flaky SSE connection can't strand a player mid-turn.
	$effect(() => {
		if (!game) return;
		async function snapshot() {
			try {
				const r = await fetch(`/api/yahoo?session=${encodeURIComponent(sessionId)}&json=true`);
				if (r.ok) apply(await r.json());
			} catch {
				/* ignore */
			}
		}
		const id = setInterval(snapshot, 4000);
		return () => clearInterval(id);
	});

	async function post(body: Record<string, unknown>): Promise<boolean> {
		error = null;
		try {
			const r = await fetch('/api/yahoo', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...body, sessionId })
			});
			if (!r.ok) {
				const j = await r.json().catch(() => ({}));
				error = j.error ?? 'Something went wrong';
				setTimeout(() => (error = null), 6000);
				return false;
			}
			return true;
		} catch {
			error = 'Connection problem — try again';
			setTimeout(() => (error = null), 6000);
			return false;
		}
	}

	// ── Derived ──────────────────────────────────────────────────────────────
	const me = $derived(game?.players.find((p) => p.id === playerId) ?? null);
	const current = $derived(game?.players.find((p) => p.id === game?.currentPlayerId) ?? null);
	const isMyTurn = $derived(
		!!playerId && game?.status === 'playing' && game.currentPlayerId === playerId
	);
	const hasRolled = $derived(!!game && game.rollsLeft < ROLLS_PER_TURN);
	const legal = $derived(
		isMyTurn && hasRolled && me && game ? legalCategories(me.sheet, game.dice) : []
	);
	const rolledCount = $derived(
		game && hasRolled ? Math.max(1, localHeld.filter((h) => !h).length) : DICE_COUNT
	);

	// Reset hold/selection state whenever the turn or the roll count changes — keyed on a
	// string so unrelated state refreshes (polling) don't wipe a half-made selection.
	const turnKey = $derived(game ? `${game.currentPlayerId}:${game.rollsLeft}` : '');
	$effect(() => {
		turnKey;
		untrack(() => {
			localHeld = game ? [...game.held] : Array(DICE_COUNT).fill(false);
			selected = null;
		});
	});

	// ── Dice ─────────────────────────────────────────────────────────────────
	function toggleHold(i: number) {
		if (!isMyTurn || !hasRolled || rolling || (game?.rollsLeft ?? 0) <= 0) return;
		localHeld[i] = !localHeld[i];
	}

	function rollDice() {
		if (!game || !playerId || !isMyTurn || rolling || game.rollsLeft <= 0) return;
		const first = game.rollsLeft === ROLLS_PER_TURN;
		const held = first ? Array(DICE_COUNT).fill(false) : [...localHeld];
		const count = held.filter((h) => !h).length;
		if (count === 0) {
			error = 'Tap at least one die to re-roll';
			setTimeout(() => (error = null), 4000);
			return;
		}

		rolling = true;
		let done = false;
		const localRoll = () => Array.from({ length: count }, () => 1 + Math.floor(Math.random() * 6));
		const finish = async (values: number[]) => {
			if (done) return;
			done = true;
			clearTimeout(fallback);
			await post({ action: 'roll', playerId, held, values });
			rolling = false;
		};
		// If the 3D roller isn't ready (or never reports back) fall back to a plain random roll
		// so a player can never be stuck mid-turn.
		const fallback = setTimeout(() => finish(localRoll()), 9000);
		if (!diceOverlay.diceReady) {
			finish(localRoll());
			return;
		}
		triggerRoll(`${count}d6`, (rolls) => finish(rolls));
	}

	async function scoreSelected() {
		if (!selected || !playerId) return;
		const category = selected;
		selected = null;
		await post({ action: 'score', playerId, category });
	}

	const previewPoints = $derived(
		selected && me && game ? pointsFor(selected, game.dice, me.sheet) : 0
	);

	// ── Lobby / DM actions ───────────────────────────────────────────────────
	const joined = $derived(!!me);

	async function openLobby() {
		await post({ action: 'create', dmRole: dmPlays ? 'player' : 'observer', dmName });
	}
	function endGame() {
		post({ action: 'end_game' });
		game = null;
	}
	function removePlayer(id: string, name: string) {
		if (confirm(`Remove ${name} from the game?`)) post({ action: 'leave', playerId: id });
	}

	// ── Die face drawing ─────────────────────────────────────────────────────
	const PIPS: Record<number, [number, number][]> = {
		1: [[30, 30]],
		2: [
			[42, 18],
			[18, 42]
		],
		3: [
			[42, 18],
			[30, 30],
			[18, 42]
		],
		4: [
			[18, 18],
			[42, 18],
			[18, 42],
			[42, 42]
		],
		5: [
			[18, 18],
			[42, 18],
			[30, 30],
			[18, 42],
			[42, 42]
		],
		6: [
			[18, 16],
			[18, 30],
			[18, 44],
			[42, 16],
			[42, 30],
			[42, 44]
		]
	};

	function cellClass(cat: Category, playerIdx: number): string {
		if (!game) return '';
		const p = game.players[playerIdx];
		const isMe = p.id === playerId;
		const base = 'h-7 min-w-[3.25rem] px-1 text-center text-xs tabular-nums transition';
		if (p.sheet[cat] !== undefined) return `${base} font-bold text-gray-100`;
		if (isMe && legal.includes(cat)) {
			return `${base} cursor-pointer font-bold ${
				selected === cat
					? 'bg-emerald-600 text-white ring-2 ring-emerald-300'
					: 'bg-emerald-950/60 text-emerald-300 hover:bg-emerald-800/70'
			}`;
		}
		return `${base} text-gray-700`;
	}
</script>

<div class="flex flex-col gap-3 text-gray-200">
	<!-- ── No game ─────────────────────────────────────────────────────────── -->
	{#if !game}
		{#if isDm}
			<div class="flex flex-col items-center gap-5 py-4">
				<p class="max-w-md text-center text-sm text-gray-400">
					Roll five dice up to three times a turn, keep the ones you like, and fill all 13 boxes on
					your scorecard. Highest total wins. Players join from the display screen.
				</p>
				<label class="flex cursor-pointer items-center gap-2 text-sm text-gray-300">
					<input type="checkbox" bind:checked={dmPlays} class="h-4 w-4 accent-emerald-500" />
					I'll play too (otherwise I just run the table)
				</label>
				<button
					onclick={openLobby}
					class="rounded-xl bg-emerald-600 px-8 py-3 font-black tracking-wider text-white uppercase transition hover:bg-emerald-500 active:scale-95"
				>
					Open Lobby
				</button>
			</div>
		{:else}
			<div class="flex flex-col items-center gap-3 py-4 text-center">
				<i class="fa-duotone fa-light fa-dice text-4xl opacity-50" aria-hidden="true"></i>
				<p class="text-sm font-semibold text-gray-300">No game in progress</p>
				<p class="text-xs text-gray-500">Waiting for the DM to open a Yahoo! lobby…</p>
			</div>
		{/if}

		<!-- ── Lobby ───────────────────────────────────────────────────────────── -->
	{:else if game.status === 'lobby'}
		<div class="rounded-xl border border-gray-700/60 bg-gray-800/40 p-4">
			<h3 class="mb-2 text-xs font-bold tracking-widest text-gray-400 uppercase">
				Players ({game.players.length})
			</h3>
			{#if game.players.length === 0}
				<p class="text-sm text-gray-500 italic">Waiting for players to join…</p>
			{:else}
				<ul class="flex flex-col gap-1.5">
					{#each game.players as p (p.id)}
						<li class="flex items-center gap-2 text-sm">
							<i class="fa-duotone fa-light fa-dice text-emerald-500" aria-hidden="true"></i>
							<span class={p.id === playerId ? 'font-bold text-emerald-300' : 'text-gray-200'}>
								{p.name}{p.id === playerId ? ' (You)' : ''}
							</span>
							{#if p.id === 'dm'}
								<span
									class="rounded-full border border-purple-700/60 bg-purple-950/40 px-2 py-0.5 text-[10px] font-bold text-purple-400"
									>DM</span
								>
							{/if}
							{#if isDm && p.id !== 'dm'}
								<button
									onclick={() => post({ action: 'leave', playerId: p.id })}
									class="ml-auto text-xs text-gray-600 hover:text-red-400"
									aria-label="Remove {p.name}"
								>
									<i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i>
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</div>

		{#if !isDm}
			{#if !joined && playerId && playerName}
				<button
					onclick={() => post({ action: 'join', playerId, playerName })}
					class="w-full rounded-xl bg-emerald-700 py-2.5 text-sm font-black tracking-wider text-white uppercase transition hover:bg-emerald-600 active:scale-95"
				>
					Join Game
				</button>
			{:else if joined}
				<div class="flex items-center justify-between gap-2">
					<p class="text-xs text-emerald-400 italic">
						<i class="fa-duotone fa-light fa-check" aria-hidden="true"></i> You're in! Waiting for the
						DM to start…
					</p>
					<button
						onclick={() => post({ action: 'leave', playerId })}
						class="text-xs text-gray-500 hover:text-red-400">Leave</button
					>
				</div>
			{:else}
				<p class="text-center text-xs text-gray-500 italic">
					Pick your character to join the game.
				</p>
			{/if}
		{:else}
			<div class="flex gap-3">
				<button
					onclick={() => post({ action: 'start' })}
					disabled={game.players.length < 1}
					class="flex-1 rounded-xl bg-emerald-700 py-3 font-black tracking-wider text-white uppercase transition hover:bg-emerald-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
				>
					Start Game ({game.players.length}
					{game.players.length === 1 ? 'player' : 'players'})
				</button>
				<button
					onclick={endGame}
					class="rounded-xl border border-gray-600 bg-gray-800 px-4 py-3 text-sm text-gray-400 transition hover:text-white"
				>
					Cancel
				</button>
			</div>
		{/if}

		<!-- ── Playing / game over ─────────────────────────────────────────────── -->
	{:else}
		{#if game.status === 'game_over'}
			{@const winners = game.players.filter((p) => game!.winnerIds.includes(p.id))}
			<div
				class="flex flex-col items-center gap-1 rounded-xl border border-amber-700/60 bg-amber-950/30 px-4 py-3 text-center"
			>
				<i class="fa-duotone fa-light fa-trophy text-3xl" aria-hidden="true"></i>
				<p class="text-lg font-black text-amber-300">
					{winners.map((w) => w.name).join(' & ') || 'Nobody'}
					{winners.length > 1 ? 'tie!' : 'wins!'}
				</p>
				{#if winners[0]}
					<p class="text-xs text-gray-400">
						{totals(winners[0].sheet, winners[0].yahooBonuses).grand} points
					</p>
				{/if}
			</div>
		{:else}
			<!-- Turn banner -->
			<div
				class="flex items-center justify-between rounded-xl border px-3 py-2 {isMyTurn
					? 'border-emerald-500/60 bg-emerald-950/40'
					: 'border-gray-700/50 bg-gray-800/30'}"
			>
				<p class="text-sm font-black {isMyTurn ? 'text-emerald-300' : 'text-gray-300'}">
					{#if isMyTurn}
						<i class="fa-duotone fa-light fa-bolt" aria-hidden="true"></i> YOUR TURN
					{:else}
						{current?.name ?? '…'}'s turn
					{/if}
				</p>
				<p class="text-[11px] tracking-wide text-gray-500 uppercase">
					Round {game.round} / {TOTAL_ROUNDS}
				</p>
			</div>

			<!-- Dice tray -->
			<div class="rounded-2xl border border-emerald-900/60 bg-emerald-950/30 px-3 py-4">
				<div class="flex flex-wrap items-center justify-center gap-2.5">
					{#each game.dice as face, i}
						{@const held = isMyTurn ? localHeld[i] : game.held[i] && hasRolled}
						{@const spinning = isMyTurn && rolling && !localHeld[i] && hasRolled}
						<button
							type="button"
							onclick={() => toggleHold(i)}
							disabled={!isMyTurn || !hasRolled || rolling || game.rollsLeft <= 0}
							aria-pressed={held}
							aria-label="Die {i + 1}: {face || 'not rolled'}{held ? ', held' : ''}"
							class="flex flex-col items-center gap-1 disabled:cursor-default {isMyTurn &&
							hasRolled &&
							!rolling &&
							game.rollsLeft > 0
								? 'cursor-pointer hover:-translate-y-0.5'
								: ''} transition"
						>
							<svg
								width="56"
								height="56"
								viewBox="0 0 60 60"
								class={spinning ? 'animate-pulse opacity-60' : ''}
								style="filter: drop-shadow(0 3px 6px rgba(0,0,0,0.6)){held
									? ' drop-shadow(0 0 8px rgba(251,191,36,0.7))'
									: ''}"
							>
								<rect
									x="2"
									y="2"
									width="56"
									height="56"
									rx="11"
									fill={held ? '#78350f' : '#1e293b'}
									stroke={held ? '#fbbf24' : '#4b5563'}
									stroke-width="3"
								/>
								{#if face > 0 && !spinning}
									{#each PIPS[face] ?? [] as [cx, cy]}
										<circle {cx} {cy} r="6.5" fill={held ? '#fde68a' : '#e5e7eb'} />
									{/each}
								{:else}
									<text
										x="30"
										y="40"
										text-anchor="middle"
										font-size="28"
										font-weight="900"
										fill="#4b5563">?</text
									>
								{/if}
							</svg>
							<span
								class="h-3 text-[9px] font-black tracking-widest uppercase {held
									? 'text-amber-400'
									: 'text-transparent'}">Held</span
							>
						</button>
					{/each}
				</div>

				<!-- Roll controls -->
				<div class="mt-2 flex flex-col items-center gap-2">
					<div class="flex items-center gap-1.5" aria-label="{game.rollsLeft} rolls left">
						{#each { length: ROLLS_PER_TURN } as _, i}
							<span
								class="h-2.5 w-2.5 rounded-full {i < game.rollsLeft
									? 'bg-emerald-400'
									: 'bg-gray-700'}"
							></span>
						{/each}
						<span class="ml-1 text-[11px] text-gray-500">{game.rollsLeft} left</span>
					</div>

					{#if isMyTurn}
						{#if game.rollsLeft > 0}
							<button
								onclick={rollDice}
								disabled={rolling}
								class="rounded-xl bg-emerald-600 px-8 py-2.5 text-sm font-black tracking-wider text-white uppercase transition hover:bg-emerald-500 active:scale-95 disabled:cursor-wait disabled:opacity-50"
							>
								{#if rolling}
									Rolling…
								{:else if !hasRolled}
									<i class="fa-duotone fa-light fa-dice" aria-hidden="true"></i> Roll Dice
								{:else}
									<i class="fa-duotone fa-light fa-dice" aria-hidden="true"></i>
									Re-roll {rolledCount}
									{rolledCount === 1 ? 'die' : 'dice'}
								{/if}
							</button>
						{/if}
						<p class="text-center text-[11px] text-gray-500">
							{#if !hasRolled}
								Roll to begin your turn.
							{:else if game.rollsLeft > 0}
								Tap dice to keep them, then re-roll — or pick a box on your scorecard.
							{:else}
								Out of rolls — pick a box on your scorecard.
							{/if}
						</p>
					{/if}
				</div>
			</div>

			{#if isMyTurn && hasRolled}
				<button
					onclick={scoreSelected}
					disabled={!selected || rolling}
					class="rounded-xl bg-amber-600 py-2.5 text-sm font-black tracking-wider text-white uppercase transition hover:bg-amber-500 active:scale-95 disabled:cursor-not-allowed disabled:bg-gray-700 disabled:text-gray-500"
				>
					{#if selected}
						Score {previewPoints} in {CATEGORY_LABELS[selected]}
					{:else}
						Choose a box to score
					{/if}
				</button>
			{/if}
		{/if}

		<!-- Scorecard -->
		<div class="overflow-x-auto rounded-xl border border-gray-700/60 bg-gray-900/60">
			<table class="w-full border-collapse text-left">
				<thead>
					<tr class="border-b border-gray-700/60">
						<th class="px-2 py-1.5 text-[10px] font-bold tracking-widest text-gray-500 uppercase"
							>Scorecard</th
						>
						{#each game.players as p (p.id)}
							<th
								class="max-w-[5rem] px-1 py-1.5 text-center text-[11px] font-bold {p.left
									? 'text-gray-600 line-through'
									: p.id === game.currentPlayerId
										? 'text-emerald-300'
										: p.id === playerId
											? 'text-amber-300'
											: 'text-gray-300'}"
							>
								<span class="block truncate" title={p.name}>{p.name}</span>
								{#if isDm && game.status === 'playing' && !p.left && p.id !== 'dm'}
									<button
										onclick={() => removePlayer(p.id, p.name)}
										class="text-[9px] font-normal text-gray-600 hover:text-red-400"
										aria-label="Remove {p.name}">remove</button
									>
								{/if}
							</th>
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each UPPER_CATEGORIES as cat}
						{@render row(cat)}
					{/each}
					<tr class="border-y border-gray-700/60 bg-gray-800/40 text-[11px]">
						<td class="px-2 py-1 text-gray-400">Bonus (≥{UPPER_BONUS_THRESHOLD} = +35)</td>
						{#each game.players as p (p.id)}
							{@const t = totals(p.sheet, p.yahooBonuses)}
							<td
								class="px-1 text-center tabular-nums {t.upperBonus
									? 'font-bold text-amber-300'
									: 'text-gray-500'}"
								>{t.upperBonus ? '+35' : `${t.upper}/${UPPER_BONUS_THRESHOLD}`}</td
							>
						{/each}
					</tr>
					{#each LOWER_CATEGORIES as cat}
						{@render row(cat)}
					{/each}
					<tr class="border-t border-gray-700/60 text-[11px]">
						<td class="px-2 py-1 text-gray-400">Yahoo bonus (+100 each)</td>
						{#each game.players as p (p.id)}
							<td class="px-1 text-center text-amber-300 tabular-nums"
								>{p.yahooBonuses ? `+${p.yahooBonuses * 100}` : ''}</td
							>
						{/each}
					</tr>
					<tr class="border-t-2 border-gray-600 bg-gray-800/60">
						<td class="px-2 py-1.5 text-xs font-black tracking-wider text-gray-300 uppercase"
							>Total</td
						>
						{#each game.players as p (p.id)}
							<td
								class="px-1 py-1.5 text-center text-sm font-black tabular-nums {game.winnerIds.includes(
									p.id
								)
									? 'text-amber-300'
									: 'text-white'}">{totals(p.sheet, p.yahooBonuses).grand}</td
							>
						{/each}
					</tr>
				</tbody>
			</table>
		</div>

		<!-- Log -->
		<div class="rounded-xl border border-gray-700/40 bg-gray-800/20 px-3 py-2">
			<div class="flex flex-col gap-0.5 text-[11px] text-gray-400">
				{#each game.eventLog.slice(-4).reverse() as entry}
					<p class="truncate">{entry.description}</p>
				{/each}
			</div>
		</div>

		{#if isDm}
			<div class="flex justify-end">
				<button
					onclick={() => {
						if (game?.status === 'game_over' || confirm('End the Yahoo! game for everyone?'))
							endGame();
					}}
					class="rounded-lg border border-gray-600 px-3 py-1.5 text-xs text-gray-400 transition hover:border-red-700 hover:text-red-400"
				>
					{game.status === 'game_over' ? 'Close Game' : 'End Game'}
				</button>
			</div>
		{/if}
	{/if}

	{#if error}
		<p class="text-center text-xs text-red-400" role="alert">{error}</p>
	{/if}
</div>

{#snippet row(cat: Category)}
	{#if game}
		<tr class="border-b border-gray-800/80">
			<td class="px-2 py-0.5 text-xs text-gray-300" title={CATEGORY_HINTS[cat]}
				>{CATEGORY_LABELS[cat]}</td
			>
			{#each game.players as p, idx (p.id)}
				{@const mine = p.id === playerId}
				<td class="p-0 text-center {p.left ? 'opacity-40' : ''}">
					{#if p.sheet[cat] !== undefined}
						<span class={cellClass(cat, idx)} style="display:block;line-height:1.75rem"
							>{p.sheet[cat]}</span
						>
					{:else if mine && legal.includes(cat) && game.status === 'playing'}
						<button
							class="block w-full {cellClass(cat, idx)}"
							onclick={() => (selected = selected === cat ? null : cat)}
							aria-label="Score {pointsFor(cat, game.dice, p.sheet)} in {CATEGORY_LABELS[cat]}"
							>{pointsFor(cat, game.dice, p.sheet)}</button
						>
					{:else}
						<span class={cellClass(cat, idx)} style="display:block;line-height:1.75rem">·</span>
					{/if}
				</td>
			{/each}
		</tr>
	{/if}
{/snippet}
