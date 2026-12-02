<!-- Yahoo! panel on the player display page. The board stays mounted (hidden) so the SSE
     subscription is always live — the panel pops open as soon as the DM opens a lobby. -->
<script lang="ts">
	import YahooBoard from './YahooBoard.svelte';
	import type { YahooGame } from '$lib/yahoo';

	interface Props {
		sessionId: string;
		playerId: string | null;
		playerName: string | null;
		/** Forces the panel open (from the menu) even when no game is active. */
		show?: boolean;
		onclose?: () => void;
	}
	let { sessionId, playerId, playerName, show = false, onclose }: Props = $props();

	let game = $state<YahooGame | null>(null);
	let minimized = $state(false);

	const visible = $derived(show || !!game);
	const title = $derived(
		!game
			? 'Yahoo!'
			: game.status === 'lobby'
				? 'Yahoo! — Lobby'
				: game.status === 'game_over'
					? 'Yahoo! — Game Over'
					: `Yahoo! — Round ${game.round}/13`
	);
</script>

<div
	class={visible
		? 'fixed right-2 bottom-2 z-[120] flex max-h-[92vh] w-[calc(100vw-1rem)] max-w-xl flex-col overflow-hidden rounded-2xl border border-emerald-800/60 bg-gray-950/95 shadow-2xl backdrop-blur-md sm:right-6 sm:bottom-6'
		: 'hidden'}
	style="box-shadow: 0 0 40px rgba(5,150,105,0.25), 0 20px 60px rgba(0,0,0,0.7)"
>
	<div
		class="flex shrink-0 items-center gap-2 border-b border-gray-800/60 bg-gradient-to-r from-emerald-950/70 to-gray-950 px-4 py-2.5"
	>
		<i class="fa-duotone fa-light fa-dice text-base" aria-hidden="true"></i>
		<span class="flex-1 text-sm font-black tracking-wider text-emerald-300 uppercase">{title}</span>
		{#if !game && onclose}
			<button
				onclick={onclose}
				class="rounded p-1 text-gray-500 transition hover:text-red-400"
				aria-label="Close"
			>
				<i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i>
			</button>
		{:else}
			<button
				onclick={() => (minimized = !minimized)}
				class="rounded p-1 text-gray-500 transition hover:text-emerald-400"
				aria-label={minimized ? 'Expand' : 'Minimize'}
			>
				{minimized ? '▲' : '▼'}
			</button>
		{/if}
	</div>

	<div class="min-h-0 flex-1 overflow-y-auto p-4 {minimized ? 'hidden' : ''}">
		<YahooBoard {sessionId} {playerId} {playerName} bind:game />
	</div>
</div>
