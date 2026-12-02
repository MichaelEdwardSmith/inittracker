<!-- Yahoo! dice game — DM modal. Thin shell around the shared YahooBoard: the DM opens the
     lobby, starts the game, and can optionally take a seat as a player. -->
<script lang="ts">
	import { focusTrap } from '$lib/actions/focusTrap';
	import YahooBoard from './YahooBoard.svelte';
	import type { YahooGame } from '$lib/yahoo';

	interface Props {
		sessionId: string;
		dmName: string;
		onclose: () => void;
	}
	let { sessionId, dmName, onclose }: Props = $props();

	let game = $state<YahooGame | null>(null);
	// The DM only has a seat if they chose to play when opening the lobby.
	const dmSeat = $derived(game?.players.some((p) => p.id === 'dm') ? 'dm' : null);
</script>

<!-- Backdrop -->
<div
	role="presentation"
	class="fixed inset-0 z-[150] bg-black/70 backdrop-blur-sm"
	onclick={(e) => e.target === e.currentTarget && onclose()}
></div>

<!-- Panel -->
<div
	role="dialog"
	aria-modal="true"
	aria-label="Yahoo!"
	tabindex="-1"
	use:focusTrap
	onkeydown={(e) => e.key === 'Escape' && onclose()}
	class="fixed top-[50%] left-[50%] z-[151] flex max-h-[92vh] w-full max-w-2xl translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-2xl border border-emerald-800/60 bg-gray-900 shadow-2xl"
>
	<div
		class="flex shrink-0 items-center justify-between border-b border-gray-700/60 bg-gradient-to-r from-emerald-950/60 to-gray-900 px-6 py-4"
	>
		<div class="flex items-center gap-3">
			<i class="fa-duotone fa-light fa-dice text-2xl" aria-hidden="true"></i>
			<div>
				<h2 class="text-lg font-black tracking-wider text-emerald-300 uppercase">Yahoo!</h2>
				<p class="text-xs text-gray-500">
					{#if !game}
						The five-dice classic
					{:else if game.status === 'lobby'}
						Lobby — {game.players.length} joined
					{:else if game.status === 'playing'}
						Round {game.round} of 13
					{:else}
						Game over
					{/if}
				</p>
			</div>
		</div>
		<button
			onclick={onclose}
			aria-label="Close"
			class="rounded-lg p-2 text-gray-500 hover:bg-gray-800 hover:text-white"
			><i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i></button
		>
	</div>

	<div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
		<YahooBoard {sessionId} playerId={dmSeat} playerName={dmName} isDm {dmName} bind:game />
	</div>
</div>
