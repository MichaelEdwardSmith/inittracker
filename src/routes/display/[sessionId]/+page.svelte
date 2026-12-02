<!-- Public player viewer at /display/[sessionId]. Subscribes to the DM's combat state
     via SSE, renders the initiative order with HP bars and conditions (ADV_CONDITIONS hidden),
     and provides a form for players to send messages to the DM. No auth required. -->
<script lang="ts">
	import { useCombatAnnouncements } from '$lib/combatAnnouncer.svelte';
	import { conditionColors, sortCombatants, hpPercent, hpBarColor, batteryIcon } from '$lib/utils';
	import { getMonsterEmoji, getMonsterStyle } from '$lib/monsterAvatars';
	import { getMonsterDetail, preloadMonsterDetails } from '$lib/enemies';
	import { getMonsterDetail2024, preloadMonsterDetails2024 } from '$lib/enemies2024';
	import type { StorageState, Combatant } from '$lib/types';
	import ConditionInfoModal from '$lib/components/ConditionInfoModal.svelte';
	import PlayerSchedulingView from '$lib/components/PlayerSchedulingView.svelte';
	import type { DmReply } from '$lib/components/PlayerInboxModal.svelte';
	import DiceOverlay from '$lib/components/DiceOverlay.svelte';
	import LiarsDicePlayerView from '$lib/components/LiarsDicePlayerView.svelte';
	import YahooPlayerView from '$lib/components/YahooPlayerView.svelte';
	import PollView from '$lib/components/PollView.svelte';
	import TurnTimer from '$lib/components/TurnTimer.svelte';
	import ChaseTrackerOverlay from '$lib/components/ChaseTrackerOverlay.svelte';
	import StatusPillBadge from '$lib/components/StatusPillBadge.svelte';
	import StatusIcon from '$lib/components/StatusIcon.svelte';
	import AvatarPreviewModal from '$lib/components/AvatarPreviewModal.svelte';
	import type { Stroke } from '$lib/docShareTypes';
	import type {
		BattleMapViewState,
		BattleMapToken,
		BattleMapRuler,
		BattleMapStroke
	} from '$lib/battleMapTypes';
	import { onMount } from 'svelte';
	import { fly, fade } from 'svelte/transition';
	import { renderFogOfWarCanvas } from '$lib/dungeonRender';
	import type { DungeonMapState } from '$lib/dungeonRender';

	let { data } = $props();

	let combatState: StorageState = $state({ combatants: [], currentTurnId: null, round: 1 });
	useCombatAnnouncements(() => combatState, {
		includeEnemyHp: false,
		includeDmOnlyStatuses: false
	});
	let connected = $state(false);
	let conditionInfo = $state<string | null>(null);
	let ruleset = $state<'2014' | '2024'>('2014');
	let avatarPreviewUrl = $state<string | null>(null);
	let avatarPreviewName = $state('');
	function openAvatarPreview(url: string, name: string) {
		avatarPreviewUrl = url;
		avatarPreviewName = name;
	}

	$effect(() => {
		fetch(`/api/session-ruleset?session=${data.sessionId}`)
			.then((r) => (r.ok ? r.json() : null))
			.then((d) => {
				if (d?.ruleset === '2024') ruleset = '2024';
			})
			.catch(() => {});
	});

	// This viewer route never mounts EnemyPanel (the DM-only component that normally triggers
	// this), so without preloading here, built-in monsters' images never resolve for a player
	// loading the display fresh — only combatants with their own directly-stored imgUrl
	// (custom monsters) would show a picture.
	onMount(() => {
		preloadMonsterDetails();
		preloadMonsterDetails2024();
	});

	function builtinMonsterImgUrl(templateName: string | undefined): string | undefined {
		return ruleset === '2024'
			? getMonsterDetail2024(templateName ?? '')?.imgUrl
			: getMonsterDetail(templateName ?? '')?.imgUrl;
	}

	// ── Logged-in player identity ────────────────────────────────────────
	let myPlayerName = $state<string | null>(null);
	let myCharacterId = $state<string | null>(null);
	let showCharPicker = $state(false);

	$effect(() => {
		const saved = localStorage.getItem(`player_char_${data.sessionId}`);
		if (saved) myCharacterId = saved;
		fetch('/api/player-me')
			.then((r) => (r.ok ? r.json() : null))
			.then((p) => {
				if (p?.name) {
					myPlayerName = p.name;
					// Re-announce presence on every page load so the server's in-memory
					// map is populated even after a server restart or fresh page visit.
					if (saved) {
						fetch('/api/player-presence', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ sessionId: data.sessionId, characterId: saved })
						}).catch(() => {});
					}
				}
			})
			.catch(() => {});
	});

	function selectCharacter(id: string) {
		myCharacterId = id;
		localStorage.setItem(`player_char_${data.sessionId}`, id);
		showCharPicker = false;
		fetch('/api/player-presence', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ sessionId: data.sessionId, characterId: id })
		}).catch(() => {});
	}

	// ── Player → DM messaging ───────────────────────────────────────────
	let showMsgModal = $state(false);
	let showNotesModal = $state(false);
	let schedulingActive = $state(false);
	let schedulingCollapsed = $state(true);
	let showEmojiPicker = $state(false);
	let showDiceRoller = $state(false);
	let showLiarsDice = $state(false);
	let showYahoo = $state(false);
	let pollActive = $state(false);
	let pollCollapsed = $state(true);

	// ── DM → Player inbox ────────────────────────────────────────────────
	let dmMessages = $state<DmReply[]>([]);
	let dmUnread = $state(0);
	let showDmInbox = $state(false);
	let dmNotif = $state<{ text: string; to: string } | null>(null);
	let dmNotifTimer: ReturnType<typeof setTimeout> | null = null;

	function showDmNotifBanner(text: string, to: string) {
		if (dmNotifTimer) clearTimeout(dmNotifTimer);
		dmNotif = { text, to };
		dmNotifTimer = setTimeout(() => {
			dmNotif = null;
		}, 5000);
	}

	// ── Fog-of-war dungeon map ────────────────────────────────────────────
	let fogMapCanvas = $state<HTMLCanvasElement | null>(null);
	let fogMapExpanded = $state(false);

	$effect(() => {
		const ms = combatState.dungeonMapState as DungeonMapState | null | undefined;
		if (ms && fogMapCanvas) {
			renderFogOfWarCanvas(fogMapCanvas, ms);
		}
	});

	// ── Initiative rolling ────────────────────────────
	let showInitModal = $state(false);
	let showMobileMenu = $state(false);

	// ── Flash overlay ──────────────────────────────────────────────────
	let flashColor = $state<string | null>(null);
	let flashKey = $state(0);
	let flashTimer: ReturnType<typeof setTimeout> | null = null;
	// Bumped each time combat or a chase starts; re-keys the start flash so its animation replays.
	let startFlashKey = $state(0);

	// ── Focus animation — temporarily pan to the affected combatant ────
	let focusCombatantId = $state<string | null>(null);
	let focusTimer: ReturnType<typeof setTimeout> | null = null;

	// CSS colors for each condition flash (brighter than the badge bg so they read on a dark screen)
	const conditionFlashColors: Record<string, string> = {
		Blinded: 'rgba(107, 114, 128, 1)', // gray-500
		Charmed: 'rgba(219,  39, 119, 1)', // pink-600
		Concentrating: 'rgba(  8, 145, 178, 1)', // cyan-600
		Deafened: 'rgba(202, 138,   4, 1)', // yellow-600
		Dead: 'rgba( 75,  85,  99, 1)', // gray-600
		Exhausted: 'rgba(194,  65,  12, 1)', // orange-700
		Frightened: 'rgba(147,  51, 234, 1)', // purple-600
		Grappled: 'rgba(234,  88,  12, 1)', // orange-600
		Incapacitated: 'rgba(220,  38,  38, 1)', // red-600
		Invisible: 'rgba( 37,  99, 235, 1)', // blue-600
		Paralyzed: 'rgba(185,  28,  28, 1)', // red-700
		Petrified: 'rgba(120, 113, 108, 1)', // stone-500
		Poisoned: 'rgba( 22, 163,  74, 1)', // green-500
		Prone: 'rgba(161,  98,   7, 1)', // yellow-700
		Restrained: 'rgba(217, 119,   6, 1)', // amber-600
		Stunned: 'rgba(234, 179,   8, 1)', // yellow-500
		Unconscious: 'rgba( 75,  85,  99, 1)', // gray-600
		'Advantage For': 'rgba( 16, 185, 129, 1)', // emerald-500
		'Advantage Against': 'rgba(225,  29,  72, 1)', // rose-600
		'Disadvantage For': 'rgba(234,  88,  12, 1)', // orange-600
		'Disadvantage Against': 'rgba( 20, 184, 166, 1)' // teal-500
	};

	// ── Audio ──────────────────────────────────────────────────────────
	let joined = $state(false);
	let audioEnabled = $state(true);
	// Separate mute just for the looping chase track — lets a player silence the chase without
	// muting damage/heal/turn sounds too. Toggled from a button on ChaseTrackerOverlay itself.
	let chaseMuted = $state(false);

	const sounds: Record<string, HTMLAudioElement> = {};

	// Starts/stops/mutes the looping chase track to match whether a chase is currently active —
	// reruns whenever any of the three change, so it covers chase start/end, the global sound
	// toggle, and the chase-specific mute button in one place instead of three call sites.
	const CHASE_VOLUME = 0.5;
	const CHASE_FADE_MS = 2500;
	let chaseFadeTimer: ReturnType<typeof setInterval> | null = null;

	function cancelChaseFade() {
		if (chaseFadeTimer) clearInterval(chaseFadeTimer);
		chaseFadeTimer = null;
	}

	function stopChaseTrack(track: HTMLAudioElement) {
		cancelChaseFade();
		track.pause();
		track.currentTime = 0;
		track.volume = CHASE_VOLUME;
	}

	// Ramps the chase track down to silence, then stops it. Used when the chase ends so the music
	// trails off instead of cutting out.
	function fadeOutChaseTrack(track: HTMLAudioElement) {
		if (chaseFadeTimer) return;
		const startVolume = track.volume;
		const startTime = performance.now();
		chaseFadeTimer = setInterval(() => {
			const progress = (performance.now() - startTime) / CHASE_FADE_MS;
			if (progress >= 1) stopChaseTrack(track);
			else track.volume = startVolume * (1 - progress);
		}, 50);
	}

	$effect(() => {
		if (!joined) return;
		const track = sounds['chase'];
		if (!track) return;
		const chaseActive = !!combatState.chaseState;
		const shouldPlay = chaseActive && audioEnabled && !chaseMuted;
		if (shouldPlay) {
			// A chase restarting mid-fade picks the music back up at full volume.
			if (chaseFadeTimer) {
				cancelChaseFade();
				track.volume = CHASE_VOLUME;
			}
			if (track.paused) {
				track.loop = true;
				track.play().catch(() => {});
			}
		} else if (!track.paused) {
			// The chase ending fades out; muting (chase mute or the global toggle) cuts immediately.
			if (!chaseActive && audioEnabled && !chaseMuted) fadeOutChaseTrack(track);
			else stopChaseTrack(track);
		}
	});

	// ── Combat music: battlestart.mp3 stinger, then warfare.mp3 loops until combat ends ──
	const WARFARE_VOLUME = 0.5;
	const WARFARE_FADE_MS = 2000;
	let warfareLoopActive = $state(false);
	let warfareFadeTimer: ReturnType<typeof setInterval> | null = null;
	let warfareStartTimer: ReturnType<typeof setTimeout> | null = null;

	function cancelWarfareFade() {
		if (warfareFadeTimer) clearInterval(warfareFadeTimer);
		warfareFadeTimer = null;
	}

	function cancelWarfareStart() {
		if (warfareStartTimer) clearTimeout(warfareStartTimer);
		warfareStartTimer = null;
	}

	function stopWarfareTrack(track: HTMLAudioElement) {
		cancelWarfareFade();
		track.pause();
		track.currentTime = 0;
		track.volume = WARFARE_VOLUME;
	}

	function fadeOutWarfareTrack(track: HTMLAudioElement) {
		if (warfareFadeTimer) return;
		const startVolume = track.volume;
		const startTime = performance.now();
		warfareFadeTimer = setInterval(() => {
			const progress = (performance.now() - startTime) / WARFARE_FADE_MS;
			if (progress >= 1) stopWarfareTrack(track);
			else track.volume = startVolume * (1 - progress);
		}, 50);
	}

	// Waits for battlestart.mp3's runtime (however long that clip actually is) before
	// flipping the warfare loop on, so the stinger always finishes before the loop starts.
	// Idempotent — a redundant "combat begins" transition (e.g. an SSE reconnect racing with
	// in-flight state) can never re-queue the stinger or restart the loop on top of itself.
	function scheduleWarfareStart() {
		if (warfareLoopActive || warfareStartTimer) return;
		const bs = sounds['battlestart'];
		const activate = () => {
			warfareStartTimer = null;
			warfareLoopActive = true;
		};
		if (bs && isFinite(bs.duration) && bs.duration > 0) {
			warfareStartTimer = setTimeout(activate, bs.duration * 1000);
		} else if (bs) {
			bs.addEventListener(
				'loadedmetadata',
				() => {
					warfareStartTimer = setTimeout(
						activate,
						(isFinite(bs.duration) ? bs.duration : 0) * 1000
					);
				},
				{ once: true }
			);
		} else {
			activate();
		}
	}

	// How much to duck the warfare loop while the low-HP heartbeat is also playing, so the two
	// ambient loops layering on top of each other doesn't read as a sudden volume jump.
	const WARFARE_DUCK_MULTIPLIER = 0.5;

	$effect(() => {
		if (!joined) return;
		const track = sounds['warfare'];
		if (!track) return;
		const shouldPlay = warfareLoopActive && audioEnabled;
		if (shouldPlay) {
			if (warfareFadeTimer) cancelWarfareFade();
			track.volume = lowHpActive ? WARFARE_VOLUME * WARFARE_DUCK_MULTIPLIER : WARFARE_VOLUME;
			if (track.paused) {
				track.loop = true;
				track.play().catch(() => {});
			}
		} else if (!track.paused) {
			// Combat ending fades the loop out; muting (the global toggle) cuts it immediately.
			if (warfareLoopActive) stopWarfareTrack(track);
			else fadeOutWarfareTrack(track);
		}
	});

	// ── Low-HP heartbeat — pulsing vignette + looping heartbeat while the spotlighted
	// combatant is a conscious player who's critically low (same "red zone" threshold as the
	// HP bar coloring). Tied to whoever's actually on screen, so it drops out the moment the
	// display pans to someone else instead of droning on for the whole fight. ──
	const HEARTBEAT_VOLUME = 0.675;
	const lowHpActive = $derived.by(() => {
		const dc = displayCombatant ?? current;
		return (
			combatState.currentTurnId !== null &&
			!!dc &&
			dc.type === 'player' &&
			dc.inCombat !== false &&
			dc.currentHp > 0 &&
			hpPercent(dc) <= 25
		);
	});

	$effect(() => {
		if (!joined) return;
		const track = sounds['heartbeat'];
		if (!track) return;
		const shouldPlay = lowHpActive && audioEnabled;
		if (shouldPlay) {
			if (track.paused) {
				track.loop = true;
				track.play().catch(() => {});
			}
		} else if (!track.paused) {
			track.pause();
			track.currentTime = 0;
		}
	});

	// ── Mixer track storage (plain Map — managed imperatively) ─────────
	const viewerTracks = new Map<
		string,
		{ name: string; blobUrl: string; audio: HTMLAudioElement }
	>();

	async function downloadTrack(id: string, name: string) {
		try {
			const res = await fetch(`/api/mixer/track?session=${data.sessionId}&id=${id}`);
			if (!res.ok) return;
			const blob = await res.blob();
			const existing = viewerTracks.get(id);
			if (existing) {
				existing.audio.pause();
				URL.revokeObjectURL(existing.blobUrl);
			}
			const blobUrl = URL.createObjectURL(blob);
			const audio = new Audio(blobUrl);
			audio.loop = true;
			viewerTracks.set(id, { name, blobUrl, audio });
		} catch {
			/* ignore */
		}
	}

	function revokeTrack(id: string) {
		const t = viewerTracks.get(id);
		if (!t) return;
		t.audio.pause();
		URL.revokeObjectURL(t.blobUrl);
		viewerTracks.delete(id);
	}

	function applyMixerState(state: {
		masterVolume: number;
		channels: Array<{
			id: string;
			playing: boolean;
			volume: number;
			muted: boolean;
			solo: boolean;
		}>;
	}) {
		const anySolo = state.channels.some((c) => c.solo);
		for (const ch of state.channels) {
			const t = viewerTracks.get(ch.id);
			if (!t) continue;
			const shouldPlay = ch.playing;
			const effVol = ch.muted ? 0 : anySolo && !ch.solo ? 0 : state.masterVolume * ch.volume;
			t.audio.volume = Math.max(0, Math.min(1, effVol));
			if (shouldPlay && t.audio.paused) t.audio.play().catch(() => {});
			else if (!shouldPlay && !t.audio.paused) t.audio.pause();
		}
	}

	// ── Document Share — DM's local image/PDF, relayed through an in-memory-only server
	// slot (see docShareState.ts). Single doc at a time; page images are fetched lazily and
	// cached by page index, reset whenever the doc's id changes. ──
	interface DocShareView {
		id: string;
		name: string;
		pageCount: number;
		currentPage: number;
		visible: boolean;
	}
	let docShareView = $state<DocShareView | null>(null);
	let docSharePageUrls = $state<(string | null)[]>([]);
	let docShareAnnotations = $state<Record<number, Stroke[]>>({});
	let docShareNaturalW = $state(0);
	let docShareNaturalH = $state(0);

	async function downloadDocSharePage(id: string, page: number) {
		try {
			const res = await fetch(`/api/docshare/page?session=${data.sessionId}&id=${id}&page=${page}`);
			if (!res.ok) return;
			const blob = await res.blob();
			docSharePageUrls[page] = URL.createObjectURL(blob);
		} catch {
			/* ignore */
		}
	}

	function applyDocShareState(state: DocShareView | null) {
		if (!state) {
			for (const u of docSharePageUrls) if (u) URL.revokeObjectURL(u);
			docSharePageUrls = [];
			docShareView = null;
			docShareAnnotations = {};
			return;
		}
		if (docShareView?.id !== state.id) {
			for (const u of docSharePageUrls) if (u) URL.revokeObjectURL(u);
			docSharePageUrls = Array(state.pageCount).fill(null);
			docShareAnnotations = {};
		}
		if (docShareView?.currentPage !== state.currentPage) {
			docShareNaturalW = 0;
			docShareNaturalH = 0;
		}
		docShareView = state;
		if (state.visible && !docSharePageUrls[state.currentPage]) {
			downloadDocSharePage(state.id, state.currentPage);
		}
	}

	function applyDocShareAnnotation(msg: { docId: string; page: number; strokes: Stroke[] }) {
		if (!docShareView || msg.docId !== docShareView.id) return;
		docShareAnnotations = { ...docShareAnnotations, [msg.page]: msg.strokes };
	}

	// ── Battle Map — DM's map image + combatant tokens, relayed through an in-memory-only
	// server slot (see battleMapState.ts). Single map at a time. Appears as a corner badge when
	// live; players expand it full-screen to see it, same idea as the fog-of-war dungeon map. ──
	let battleMapView = $state<BattleMapViewState | null>(null);
	let battleMapImageUrl = $state<string | null>(null);
	let battleMapTokens = $state<BattleMapToken[]>([]);
	let battleMapRuler = $state<BattleMapRuler | null>(null);
	let battleMapStrokes = $state<BattleMapStroke[]>([]);
	let battleMapExpanded = $state(false);

	// Guards against out-of-order resolution when the map switches twice in quick succession —
	// without it, a slower fetch for an older map can resolve after a newer one and overwrite
	// (and revoke the blob URL of) the map that's actually supposed to be showing.
	let battleMapImageRequestId = 0;
	async function downloadBattleMapImage(id: string) {
		const requestId = ++battleMapImageRequestId;
		try {
			const res = await fetch(`/api/battlemap/image?session=${data.sessionId}&id=${id}`);
			if (!res.ok) return;
			const blob = await res.blob();
			if (requestId !== battleMapImageRequestId) return;
			if (battleMapImageUrl) URL.revokeObjectURL(battleMapImageUrl);
			battleMapImageUrl = URL.createObjectURL(blob);
		} catch {
			/* ignore */
		}
	}

	function applyBattleMapState(state: BattleMapViewState | null) {
		if (!state) {
			if (battleMapImageUrl) URL.revokeObjectURL(battleMapImageUrl);
			battleMapImageUrl = null;
			battleMapView = null;
			battleMapTokens = [];
			battleMapRuler = null;
			battleMapStrokes = [];
			battleMapExpanded = false;
			return;
		}
		// A fresh viewer's battleMapView starts null even when a map already exists but is still
		// hidden — tokens/strokes drawn before the DM hits "Show" already arrived via their own
		// broadcasts by this point, so only wipe them when this is an actual map REPLACEMENT
		// (we previously had a different id), not on the null → first-state transition.
		const isDifferentMap = battleMapView !== null && battleMapView.id !== state.id;
		if (battleMapView?.id !== state.id) {
			downloadBattleMapImage(state.id);
		}
		if (isDifferentMap) {
			battleMapTokens = [];
			battleMapRuler = null;
			battleMapStrokes = [];
		}
		battleMapView = state;
	}

	function applyBattleMapTokens(tokens: BattleMapToken[]) {
		battleMapTokens = tokens;
	}

	function applyBattleMapRuler(ruler: BattleMapRuler | null) {
		battleMapRuler = ruler;
	}

	function applyBattleMapDraw(strokes: BattleMapStroke[]) {
		battleMapStrokes = strokes;
	}

	const JOINED_KEY = $derived(`viewer-joined-${data.sessionId}`);

	function joinSession() {
		for (const name of [
			'damage',
			'heal',
			'condition',
			'battlestart',
			'fanfare',
			'sword',
			'temphp',
			'chase',
			'warfare',
			'heartbeat'
		]) {
			const a = new Audio(`/audio/${name}.mp3`);
			a.preload = 'auto';
			// The chase/warfare/heartbeat tracks loop for the whole encounter, so they play quieter
			// than the one-shot SFX to avoid drowning out everything else on the screen.
			if (name === 'chase') a.volume = CHASE_VOLUME;
			else if (name === 'warfare') a.volume = WARFARE_VOLUME;
			else if (name === 'heartbeat') a.volume = HEARTBEAT_VOLUME;
			sounds[name] = a;
		}
		const roomReveal = new Audio('/audio/room-reveal.wav');
		roomReveal.preload = 'auto';
		sounds['room-reveal'] = roomReveal;
		const bloodied = new Audio('/audio/bloodied.wav');
		bloodied.preload = 'auto';
		sounds['bloodied'] = bloodied;
		joined = true;
		sessionStorage.setItem(JOINED_KEY, '1');
		// Download any tracks already uploaded before this viewer joined
		fetch(`/api/mixer/tracks?session=${data.sessionId}`)
			.then((r) => (r.ok ? r.json() : []))
			.then(async (tracks: Array<{ id: string; name: string }>) => {
				for (const t of tracks) await downloadTrack(t.id, t.name);
			})
			.catch(() => {});
		// Pick up a document already prepared/shown before this viewer joined
		fetch(`/api/docshare/state?session=${data.sessionId}`)
			.then((r) => (r.ok ? r.json() : null))
			.then(async (state: DocShareView | null) => {
				applyDocShareState(state);
				if (!state) return;
				const res = await fetch(`/api/docshare/annotate?session=${data.sessionId}`);
				if (!res.ok) return;
				const anno = (await res.json()) as {
					docId: string;
					pageStrokes: Record<number, Stroke[]>;
				} | null;
				if (anno && anno.docId === state.id) docShareAnnotations = anno.pageStrokes;
			})
			.catch(() => {});
		// Pick up a battle map already prepared/shown before this viewer joined
		fetch(`/api/battlemap/state?session=${data.sessionId}`)
			.then((r) => (r.ok ? r.json() : null))
			.then(async (state: BattleMapViewState | null) => {
				applyBattleMapState(state);
				if (!state) return;
				const res = await fetch(`/api/battlemap/tokens?session=${data.sessionId}`);
				if (res.ok) battleMapTokens = await res.json();
				const dRes = await fetch(`/api/battlemap/draw?session=${data.sessionId}`);
				if (dRes.ok) battleMapStrokes = await dRes.json();
			})
			.catch(() => {});
	}

	// Auto-join if the user already dismissed the gate in this browser session
	$effect(() => {
		if (!joined && sessionStorage.getItem(JOINED_KEY)) {
			joinSession();
		}
	});

	function toggleAudio() {
		audioEnabled = !audioEnabled;
	}

	function playSound(name: string) {
		if (!audioEnabled) return;
		const src = sounds[name];
		if (!src) return;
		(src.cloneNode(true) as HTMLAudioElement).play().catch(() => {});
	}

	// Pans the spotlight to `id` if it isn't already showing, so a background event (damage
	// on an off-screen combatant, a crit, going bloodied) still reads clearly. Returns whether
	// a pan was started, so callers can delay their flash/sound/banner until it settles.
	function panToCombatant(id: string): boolean {
		const willPan = !!(current && id !== current.id);
		if (willPan) {
			if (focusTimer) clearTimeout(focusTimer);
			focusCombatantId = id;
			focusTimer = setTimeout(() => {
				focusCombatantId = null;
			}, 2200);
		}
		return willPan;
	}

	// ── Floating damage/heal numbers — spawned over the spotlight avatar ───────
	let floatingNumbers = $state<Array<{ key: number; text: string; positive: boolean }>>([]);
	let floatKeyCounter = 0;

	function spawnFloatingNumber(amount: number) {
		if (!amount) return;
		const key = ++floatKeyCounter;
		floatingNumbers = [
			...floatingNumbers,
			{ key, text: amount > 0 ? `+${amount}` : `${amount}`, positive: amount > 0 }
		];
		setTimeout(() => {
			floatingNumbers = floatingNumbers.filter((f) => f.key !== key);
		}, 1400);
	}

	function triggerEffect(
		soundType: 'damage' | 'heal' | 'condition',
		color: string,
		affectedId?: string,
		amount?: number
	) {
		const willPan = affectedId ? panToCombatant(affectedId) : false;

		// Delay flash and sound until the fly-in transition finishes (500 ms), or fire immediately
		setTimeout(
			() => {
				if (flashTimer) clearTimeout(flashTimer);
				flashColor = color;
				flashKey++;
				flashTimer = setTimeout(() => {
					flashColor = null;
				}, 750);
				if (soundType === 'damage') playSound('damage');
				else if (soundType === 'heal') playSound('heal');
				else playSound('condition');
				if (amount) spawnFloatingNumber(amount);
			},
			willPan ? 500 : 0
		);
	}

	// ── Big banner — bloodied/death-save stinger overlay ───────────────────────
	let bigBanner = $state<{
		key: number;
		kind: 'bloodied' | 'stable' | 'dead';
		text: string;
		sub?: string;
	} | null>(null);
	let bigBannerTimer: ReturnType<typeof setTimeout> | null = null;

	const BIG_BANNER_ICON: Record<NonNullable<typeof bigBanner>['kind'], string> = {
		bloodied: 'fa-droplet',
		stable: 'fa-heart',
		dead: 'fa-skull'
	};
	const BIG_BANNER_CLASS: Record<NonNullable<typeof bigBanner>['kind'], string> = {
		bloodied: 'border-red-600/70 shadow-red-600/30 text-red-400',
		stable: 'border-green-600/70 shadow-green-600/30 text-green-400',
		dead: 'border-red-800/70 shadow-red-900/40 text-red-500'
	};

	function showBigBanner(kind: NonNullable<typeof bigBanner>['kind'], text: string, sub?: string) {
		if (bigBannerTimer) clearTimeout(bigBannerTimer);
		bigBanner = { key: Date.now(), kind, text, sub };
		bigBannerTimer = setTimeout(
			() => {
				bigBanner = null;
			},
			kind === 'bloodied' ? 2600 : 2000
		);
	}

	// ── Death save pip pulse — brief flourish on the exact pip that just filled ─
	let deathPipPulse = $state<{
		targetId: string;
		kind: 'success' | 'failure';
		index: number;
		key: number;
	} | null>(null);

	function pulseDeathPip(targetId: string, kind: 'success' | 'failure', index: number) {
		deathPipPulse = { targetId, kind, index, key: Date.now() };
		setTimeout(() => {
			deathPipPulse = null;
		}, 700);
	}

	function triggerBanner(
		kind: NonNullable<typeof bigBanner>['kind'],
		targetId: string | undefined,
		text: string,
		sub?: string,
		extraDelay = 0
	) {
		const willPan = targetId ? panToCombatant(targetId) : false;
		setTimeout(
			() => {
				showBigBanner(kind, text, sub);
				// Stable/dead are death-save banners — silent, visual-only (no deathsave sounds).
				if (kind === 'bloodied') playSound(kind);
			},
			(willPan ? 500 : 0) + extraDelay
		);
	}

	// Prevents fanfares from firing when the viewer first loads into an already-active combat
	let firstMessageReceived = false;

	$effect(() => {
		const source = new EventSource(`/api/state?session=${data.sessionId}`);

		source.onopen = () => {
			connected = true;
		};

		source.onmessage = (e) => {
			try {
				const newState = JSON.parse(e.data) as StorageState;

				if (firstMessageReceived) {
					// Combat begins (null → active)
					if (combatState.currentTurnId === null && newState.currentTurnId !== null) {
						playSound('battlestart');
						startFlashKey++;
						scheduleWarfareStart();
					}
					// Combat ends (active → null)
					if (combatState.currentTurnId !== null && newState.currentTurnId === null) {
						playSound('fanfare');
						cancelWarfareStart();
						warfareLoopActive = false;
					}
					// Turn advances (one combatant → another)
					if (
						combatState.currentTurnId !== null &&
						newState.currentTurnId !== null &&
						combatState.currentTurnId !== newState.currentTurnId
					) {
						playSound('sword');
					}
					// Chase begins — flash over the chase takeover as it appears
					if (!combatState.chaseState && newState.chaseState) {
						startFlashKey++;
					}
				} else if (newState.currentTurnId !== null) {
					// Joining mid-combat — pick up the warfare loop directly, skipping the
					// battlestart stinger that already played for everyone else.
					warfareLoopActive = true;
				}
				firstMessageReceived = true;

				// Safety net: if a synced state ever says combat isn't active while we still think
				// the warfare loop should be running, correct it. The "combat ends" branch above
				// only fires on the exact null-transition message — if that one message is ever
				// dropped (a flaky SSE delivery), this self-heals on the very next message instead
				// of leaving warfare stuck looping until the page is refreshed.
				if (newState.currentTurnId === null && warfareLoopActive) {
					cancelWarfareStart();
					warfareLoopActive = false;
				}

				// Play sound when room description is revealed
				if (!combatState.dungeonRoomDescription && newState.dungeonRoomDescription) {
					playSound('room-reveal');
				}

				// Chase: a participant changed lanes or gained exhaustion. Only checked once a
				// chase was already running locally, so this never fires on first page load into
				// an already-active chase (every participant would look "new").
				if (combatState.chaseState && newState.chaseState) {
					const oldParticipants = combatState.chaseState.participants;
					for (const np of newState.chaseState.participants) {
						const op = oldParticipants.find((p) => p.id === np.id);
						if (!op) continue;
						if (op.band !== np.band) playSound('sword');
						if (np.exhaustionPips > op.exhaustionPips) playSound('damage');
					}
				}

				// Detect changes — skip on the very first message (empty initial state)
				if (combatState.combatants.length > 0) {
					if (newState.aoeEvents && newState.aoeEvents.length > 0) {
						// AoE action — animate each affected combatant in sequence
						const INTERVAL = 1200;
						const isDamage = newState.aoeEvents.some((ev) => ev.delta < 0);
						const color = isDamage ? 'rgba(239, 68, 68, 1)' : 'rgba(34, 197, 94, 1)';
						const soundType = isDamage ? 'damage' : 'heal';
						newState.aoeEvents.forEach((ev, i) => {
							setTimeout(() => {
								triggerEffect(soundType, color, ev.id, ev.delta);
							}, i * INTERVAL);
						});
					} else {
						// Normal single-target detection
						let hadDamage = false;
						let hadHeal = false;
						let hadTempHp = false;
						let affectedId: string | null = null;
						let effAmount = 0;
						let addedCondition: string | null = null;
						let conditionTargetId: string | null = null;
						let bloodiedTarget: { id: string; name: string } | null = null;
						let deathSaveEvent: {
							id: string;
							name: string;
							kind: 'success' | 'failure' | 'stable' | 'dead';
							index?: number;
						} | null = null;
						for (const nc of newState.combatants) {
							const oc = combatState.combatants.find((c) => c.id === nc.id);
							if (!oc) continue;
							const oldEff = oc.currentHp + (oc.tempHp ?? 0);
							const newEff = nc.currentHp + (nc.tempHp ?? 0);
							if (newEff < oldEff) {
								if (!hadDamage) {
									affectedId = nc.id;
									effAmount = newEff - oldEff;
								}
								hadDamage = true;
							} else if (nc.currentHp > oc.currentHp) {
								if (!hadHeal) {
									affectedId = nc.id;
									effAmount = nc.currentHp - oc.currentHp;
								}
								hadHeal = true;
							}
							if ((nc.tempHp ?? 0) > (oc.tempHp ?? 0)) hadTempHp = true;
							if (!addedCondition) {
								addedCondition = nc.statuses.find((s) => !oc.statuses.includes(s)) ?? null;
								if (addedCondition) conditionTargetId = nc.id;
							}

							// Bloodied — an enemy's HP crosses from above 50% down to at/below it
							if (!bloodiedTarget && nc.type === 'enemy' && nc.maxHp > 0 && nc.currentHp > 0) {
								const wasAbove = oc.currentHp / oc.maxHp > 0.5;
								const nowAtOrBelow = nc.currentHp / nc.maxHp <= 0.5;
								if (wasAbove && nowAtOrBelow) bloodiedTarget = { id: nc.id, name: nc.name };
							}

							// Death saves — only compares once a player already has a death-save tracker
							// (i.e. this isn't the hit that just dropped them to 0), so it only reacts
							// to actual save rolls, not the HP change that started them.
							if (!deathSaveEvent && nc.type === 'player' && nc.deathSaves && oc.deathSaves) {
								const oldS = oc.deathSaves.successes;
								const newS = nc.deathSaves.successes;
								const oldF = oc.deathSaves.failures;
								const newF = nc.deathSaves.failures;
								const wasStable = oc.deathSaves.stable || oldS >= 3;
								const nowStable = nc.deathSaves.stable || newS >= 3;
								if (newF >= 3 && oldF < 3) {
									deathSaveEvent = { id: nc.id, name: nc.name, kind: 'dead' };
								} else if (nowStable && !wasStable) {
									deathSaveEvent = { id: nc.id, name: nc.name, kind: 'stable' };
								} else if (newF > oldF) {
									deathSaveEvent = { id: nc.id, name: nc.name, kind: 'failure', index: newF - 1 };
								} else if (newS > oldS) {
									deathSaveEvent = { id: nc.id, name: nc.name, kind: 'success', index: newS - 1 };
								}
							}
						}
						if (hadDamage)
							triggerEffect('damage', 'rgba(239, 68, 68, 1)', affectedId ?? undefined, effAmount);
						else if (hadHeal)
							triggerEffect('heal', 'rgba(34, 197, 94, 1)', affectedId ?? undefined, effAmount);
						else if (hadTempHp) {
							playSound('temphp');
						} else if (addedCondition) {
							const color = conditionFlashColors[addedCondition] ?? 'rgba(168, 85, 247, 1)';
							triggerEffect('condition', color, conditionTargetId ?? undefined);
						}
						if (bloodiedTarget) {
							triggerBanner('bloodied', bloodiedTarget.id, 'Bloodied!', bloodiedTarget.name, 400);
						}
						if (deathSaveEvent) {
							if (deathSaveEvent.kind === 'dead') {
								triggerBanner('dead', deathSaveEvent.id, 'Dead', deathSaveEvent.name);
							} else if (deathSaveEvent.kind === 'stable') {
								triggerBanner('stable', deathSaveEvent.id, 'Stabilized!', deathSaveEvent.name);
							} else {
								const willPan = panToCombatant(deathSaveEvent.id);
								const id = deathSaveEvent.id;
								const kind = deathSaveEvent.kind;
								const index = deathSaveEvent.index ?? 0;
								setTimeout(
									() => {
										pulseDeathPip(id, kind, index);
									},
									willPan ? 500 : 0
								);
							}
						}
					}
				}

				combatState = newState;
			} catch {
				// Malformed message — ignore.
			}
		};

		source.onerror = () => {
			connected = false;
			// EventSource automatically retries — no manual reconnect needed.
		};

		source.addEventListener('track', (e) => {
			const { id, name } = JSON.parse((e as MessageEvent).data);
			downloadTrack(id, name);
		});
		source.addEventListener('trackRemoved', (e) => {
			const { id } = JSON.parse((e as MessageEvent).data);
			revokeTrack(id);
		});
		source.addEventListener('mixer', (e) => {
			applyMixerState(JSON.parse((e as MessageEvent).data));
		});

		source.addEventListener('docshareState', (e) => {
			applyDocShareState(JSON.parse((e as MessageEvent).data));
		});
		source.addEventListener('docshareRemoved', () => {
			applyDocShareState(null);
		});
		source.addEventListener('docshareAnnotation', (e) => {
			applyDocShareAnnotation(JSON.parse((e as MessageEvent).data));
		});

		source.addEventListener('battleMapState', (e) => {
			applyBattleMapState(JSON.parse((e as MessageEvent).data));
		});
		source.addEventListener('battleMapRemoved', () => {
			applyBattleMapState(null);
		});
		source.addEventListener('battleMapTokens', (e) => {
			applyBattleMapTokens(JSON.parse((e as MessageEvent).data));
		});
		source.addEventListener('battleMapRuler', (e) => {
			applyBattleMapRuler(JSON.parse((e as MessageEvent).data));
		});
		source.addEventListener('battleMapDraw', (e) => {
			applyBattleMapDraw(JSON.parse((e as MessageEvent).data));
		});

		source.addEventListener('dmMessage', (e) => {
			const msg = JSON.parse((e as MessageEvent).data) as DmReply;
			const isForMe = msg.to === 'all' || msg.to === myCharacter?.name || msg.to === myPlayerName;
			if (isForMe) {
				dmMessages = [...dmMessages, msg];
				dmUnread++;
				showDmNotifBanner(msg.text, msg.to);
				if ('vibrate' in navigator) navigator.vibrate(60);
			}
		});

		return () => source.close();
	});

	let isFullscreen = $state(false);

	$effect(() => {
		function onFsChange() {
			isFullscreen = !!document.fullscreenElement;
		}
		document.addEventListener('fullscreenchange', onFsChange);
		return () => document.removeEventListener('fullscreenchange', onFsChange);
	});

	function toggleFullscreen() {
		if (!document.fullscreenElement) document.documentElement.requestFullscreen();
		else document.exitFullscreen();
	}

	// Clock + battery
	let currentTime = $state('');
	let batteryLevel = $state<number | null>(null);
	let batteryCharging = $state(false);
	let isTouchDevice = $state(false);

	$effect(() => {
		function formatTime() {
			return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		}
		currentTime = formatTime();
		const id = setInterval(() => {
			currentTime = formatTime();
		}, 10000);
		return () => clearInterval(id);
	});

	$effect(() => {
		isTouchDevice = navigator.maxTouchPoints > 0;
		if (!isTouchDevice || !('getBattery' in navigator)) return;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(navigator as any).getBattery().then((battery: any) => {
			batteryLevel = Math.round(battery.level * 100);
			batteryCharging = battery.charging;
			battery.addEventListener('levelchange', () => {
				batteryLevel = Math.round(battery.level * 100);
			});
			battery.addEventListener('chargingchange', () => {
				batteryCharging = battery.charging;
			});
		});
	});

	// ── Idle screen ambiance (shown only while awaiting combat) ─────────
	const IDLE_FLAVOR_LINES = [
		'A natural 20 always hits, no matter the target’s AC.',
		'Darkness stirs beyond the torchlight…',
		'Even the bravest adventurer checks their spell slots twice.',
		'A short rest restores more than you’d think.',
		'Legends are forged in the space between turns.',
		'Keep your dice close and your rations closer.',
		'The dragon remembers every scar it’s given.',
		'A locked door is just a puzzle with a lockpick-shaped answer.',
		'Somewhere, a bard is tuning a lute for this very moment.',
		'Advantage means roll twice, take the higher.',
		'Every legend started as someone’s first session.',
		'Gold spends the same whether it was earned or looted.',
		'Dungeons & Dragons was first published in 1974.',
		'The icosahedral die dates back to Ptolemaic Egypt.',
		'A critical hit doubles the damage dice, not the modifiers.',
		'The owlbear was inspired by a cheap plastic toy from Hong Kong.',
		'Mimics exist so you never trust a chest again.',
		'The tarrasque has ended entire campaigns single-handedly.',
		'Vecna was once just a lich in someone’s home game.',
		'A flat roll of 10 is neither lucky nor cursed — just average.',
		'Inspiration doesn’t stack, so spend it before you earn more.',
		'Death saving throws reset the instant you’re healed above zero.',
		'A well-timed shove can end a fight faster than a blade.',
		'The DM’s silence is rarely as empty as it sounds.',
		'A flumph’s stench is a defense mechanism, not an accident.',
		'“No plan survives contact with a d20.”',
		'“The dice don’t hate you. Probably.”',
		'Roll high, roll low, roll with it.',
		'The first roll of the night sets the tone for the whole session.',
		'A well-placed silence can be scarier than a monster’s roar.'
	];
	let idleTipIndex = $state(Math.floor(Math.random() * IDLE_FLAVOR_LINES.length));

	$effect(() => {
		const id = setInterval(() => {
			idleTipIndex = (idleTipIndex + 1) % IDLE_FLAVOR_LINES.length;
		}, 6500);
		return () => clearInterval(id);
	});

	// Floating embers — shown on every screen state; positions/timing randomized once per page load.
	const EMBERS = Array.from({ length: 20 }, (_, i) => ({
		left: Math.random() * 100,
		delay: Math.random() * 12,
		duration: 9 + Math.random() * 8,
		size: 2 + Math.random() * 3,
		drift: (Math.random() - 0.5) * 60
	}));

	// Small sparks that briefly ignite and burst outward — a quicker, snappier accent alongside
	// the slow-rising embers. Each spark sits dormant most of its cycle, then flashes and flies
	// outward along its own fixed angle/distance (--dx/--dy) before fading, so bursts read as
	// scattered and occasional rather than a constant shower.
	const SPARKS = Array.from({ length: 12 }, () => {
		const angle = Math.random() * Math.PI * 2;
		const distance = 24 + Math.random() * 48;
		return {
			left: Math.random() * 100,
			top: 15 + Math.random() * 65,
			delay: Math.random() * 10,
			duration: 6 + Math.random() * 6,
			size: 2 + Math.random() * 2,
			dx: Math.cos(angle) * distance,
			dy: Math.sin(angle) * distance
		};
	});

	const sorted = $derived(sortCombatants(combatState.combatants));
	const players = $derived(sorted.filter((c) => c.type === 'player'));
	const myCharacter = $derived(players.find((p) => p.id === myCharacterId) ?? null);

	// Show character picker once joined, logged in, players exist, and no valid selection yet
	$effect(() => {
		if (!joined || !myPlayerName || players.length === 0) return;
		const valid = myCharacterId && players.some((p) => p.id === myCharacterId);
		if (!valid) showCharPicker = true;
	});

	const currentIndex = $derived(sorted.findIndex((c) => c.id === combatState.currentTurnId));
	const current = $derived<Combatant | null>(currentIndex >= 0 ? sorted[currentIndex] : null);

	const upNext = $derived.by<Combatant[]>(() => {
		if (currentIndex < 0 || sorted.length <= 1) return [];
		const count = Math.min(4, sorted.length - 1);
		return Array.from(
			{ length: count },
			(_, i) => sorted[(currentIndex + i + 1) % sorted.length]
		).filter((c) => !(c.type === 'enemy' && c.currentHp <= 0));
	});

	const wrapIndex = $derived.by<number | null>(() => {
		if (currentIndex < 0 || sorted.length <= 1) return null;
		const count = Math.min(4, sorted.length - 1);
		const idx = sorted.length - currentIndex - 1;
		return idx < count ? idx : null;
	});

	// ── Turn notifications ─────────────────────────────────────────────
	let turnNotif = $state<'yours' | 'upnext' | null>(null);
	let turnNotifTimer: ReturnType<typeof setTimeout> | null = null;
	let _prevTurnId: string | null | undefined = undefined;

	function showTurnNotif(type: 'yours' | 'upnext') {
		if (turnNotifTimer) clearTimeout(turnNotifTimer);
		turnNotif = type;
		turnNotifTimer = setTimeout(() => {
			turnNotif = null;
		}, 4000);
		if (type === 'yours' && 'vibrate' in navigator) navigator.vibrate([80, 40, 80]);
	}

	$effect(() => {
		const newTurnId = combatState.currentTurnId;
		if (_prevTurnId === undefined) {
			_prevTurnId = newTurnId;
			return;
		}
		if (_prevTurnId !== newTurnId && newTurnId !== null && myCharacterId && myPlayerName) {
			if (newTurnId === myCharacterId) {
				showTurnNotif('yours');
			} else {
				const idx = sorted.findIndex((c) => c.id === newTurnId);
				if (idx >= 0) {
					const next = sorted[(idx + 1) % sorted.length];
					if (next?.id === myCharacterId) showTurnNotif('upnext');
				}
			}
		}
		_prevTurnId = newTurnId;
	});

	/** The combatant shown in the main display — temporarily overridden when a hit/heal is detected. */
	const displayCombatant = $derived.by<Combatant | null>(() => {
		if (focusCombatantId) {
			return combatState.combatants.find((c) => c.id === focusCombatantId) ?? current;
		}
		return current;
	});

	const backgroundGlow = $derived.by(() => {
		const c = displayCombatant ?? current;
		if (!c) return '';
		return c.type === 'player'
			? 'radial-gradient(ellipse 80% 60% at 50% 40%, rgba(37,99,235,0.12) 0%, transparent 70%)'
			: 'radial-gradient(ellipse 80% 60% at 50% 40%, rgba(185,28,28,0.14) 0%, transparent 70%)';
	});

	// Drifting background orbs recolor and reposition to match whose turn it is: blues/
	// purples drifting from their "player" corners for a player, oranges/reds from a
	// different set of corners for an enemy or lair. With no current combatant (before
	// combat starts, or after it ends) they settle into a third, neutral arrangement.
	type OrbSide = 'player' | 'enemy' | 'idle';
	const orbSide = $derived.by<OrbSide>(() => {
		const c = displayCombatant ?? current;
		if (!c) return 'idle';
		return c.type === 'player' ? 'player' : 'enemy';
	});

	const ORB_COLORS: Record<OrbSide, string[]> = {
		player: [
			'rgba(88, 28, 135, 0.45)', // purple
			'rgba(30, 58, 138, 0.45)', // blue
			'rgba(67, 56, 202, 0.35)', // violet
			'rgba(49, 46, 129, 0.4)' // indigo
		],
		enemy: [
			'rgba(153, 27, 27, 0.45)', // red
			'rgba(194, 65, 12, 0.45)', // orange
			'rgba(120, 53, 15, 0.35)', // amber/brown
			'rgba(127, 29, 29, 0.4)' // dark red
		],
		// No current combatant (before combat starts, or after it ends) — blues/purples only.
		idle: [
			'rgba(30, 58, 138, 0.45)', // blue
			'rgba(88, 28, 135, 0.45)', // purple
			'rgba(67, 56, 202, 0.35)', // violet
			'rgba(49, 46, 129, 0.4)' // indigo
		]
	};
	const orbColors = $derived(ORB_COLORS[orbSide]);

	// Anchor point (top/left/right/bottom, in %) each orb drifts from; `null` means that
	// side is 'auto' so switching anchors fully replaces the old one instead of leaving a
	// stale value behind. These are the base per-side anchors; a random per-turn jitter
	// (below) is added on top so consecutive same-side turns don't land on an identical
	// layout.
	type OrbAnchor = {
		top: number | null;
		right: number | null;
		bottom: number | null;
		left: number | null;
	};
	const BASE_ORB_POSITIONS: Record<OrbSide, OrbAnchor[]> = {
		player: [
			{ top: -15, right: null, bottom: null, left: -12 },
			{ top: null, right: -10, bottom: -18, left: null },
			{ top: 35, right: null, bottom: null, left: 42 },
			{ top: 15, right: 18, bottom: null, left: null }
		],
		enemy: [
			{ top: -12, right: -14, bottom: null, left: null },
			{ top: null, right: null, bottom: -15, left: -8 },
			{ top: 62, right: null, bottom: null, left: 60 },
			{ top: null, right: null, bottom: 18, left: 20 }
		],
		idle: [
			{ top: 8, right: null, bottom: null, left: 32 },
			{ top: null, right: 22, bottom: 2, left: null },
			{ top: 55, right: null, bottom: null, left: 6 },
			{ top: 4, right: 6, bottom: null, left: null }
		]
	};
	// Percentage-point jitter applied to each orb's anchor, so it moves around within its
	// side's general region on every turn rather than only when the side changes.
	const ORB_JITTER = [9, 9, 12, 9];

	// Small deterministic hash → [0, 1), so every viewer on the same session renders the
	// same "random" jitter for a given combatant/orb instead of each picking their own.
	function seededRandom(seed: string): number {
		let h = 0;
		for (let i = 0; i < seed.length; i++) h = (Math.imul(h, 31) + seed.charCodeAt(i)) | 0;
		h = Math.imul(h ^ (h >>> 15), h | 1);
		h ^= h + Math.imul(h ^ (h >>> 7), h | 61);
		return ((h ^ (h >>> 14)) >>> 0) / 4294967296;
	}

	const orbPositions = $derived.by(() => {
		const c = displayCombatant ?? current;
		const seedKey = c ? c.id : 'idle';
		return BASE_ORB_POSITIONS[orbSide].map((anchor, i) => {
			const jitter = ORB_JITTER[i];
			const dx = (seededRandom(`${seedKey}:${i}:x`) * 2 - 1) * jitter;
			const dy = (seededRandom(`${seedKey}:${i}:y`) * 2 - 1) * jitter;
			return {
				top: anchor.top === null ? 'auto' : `${anchor.top + dy}%`,
				right: anchor.right === null ? 'auto' : `${anchor.right + dx}%`,
				bottom: anchor.bottom === null ? 'auto' : `${anchor.bottom - dy}%`,
				left: anchor.left === null ? 'auto' : `${anchor.left + dx}%`
			};
		});
	});

	const typeAccent = $derived.by(() => {
		const c = displayCombatant ?? current;
		if (!c) return { badge: 'text-gray-400 border-gray-600', label: '' };
		return c.type === 'player'
			? { badge: 'text-blue-300 border-blue-600 bg-blue-950/60', label: 'PLAYER CHARACTER' }
			: c.type === 'lair'
				? { badge: 'text-purple-300 border-purple-600 bg-purple-950/60', label: 'LAIR' }
				: { badge: 'text-red-300 border-red-700 bg-red-950/60', label: 'ENEMY' };
	});
</script>

<svelte:head>
	<title>Initiative Display</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div
	id="main-content"
	tabindex="-1"
	class="flex h-screen flex-col overflow-hidden bg-gray-950 font-sans text-white"
>
	<!-- Drifting atmospheric orbs -->
	<div aria-hidden="true" class="pointer-events-none absolute inset-0 z-0 overflow-hidden">
		{#each [0, 1, 2, 3] as i (i)}
			{@const pos = orbPositions[i]}
			<div
				class="bg-orb orb-{i + 1}"
				style="background: {orbColors[
					i
				]}; top: {pos.top}; right: {pos.right}; bottom: {pos.bottom}; left: {pos.left};"
			></div>
		{/each}
		<!-- Floating embers — always visible, idle or in combat -->
		{#each EMBERS as ember, i (i)}
			<span
				class="ember"
				style="left: {ember.left}%; width: {ember.size}px; height: {ember.size}px; animation-duration: {ember.duration}s; animation-delay: -{ember.delay}s; --drift: {ember.drift}px;"
			></span>
		{/each}
		<!-- Small sparks — occasional bursts alongside the embers -->
		{#each SPARKS as spark, i (i)}
			<span
				class="spark"
				style="left: {spark.left}%; top: {spark.top}%; width: {spark.size}px; height: {spark.size}px; animation-duration: {spark.duration}s; animation-delay: -{spark.delay}s; --dx: {spark.dx}px; --dy: {spark.dy}px;"
			></span>
		{/each}
	</div>

	<!-- Fog-of-war dungeon map — full-screen, opened via hamburger menu -->
	{#if combatState.dungeonMapState && fogMapExpanded}
		{@const ms = combatState.dungeonMapState}
		<div class="fixed inset-0 z-[150] flex flex-col bg-gray-950">
			<!-- header -->
			<div
				class="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 py-2"
			>
				<span class="text-sm font-semibold text-gray-200">
					<i class="fa-duotone fa-light fa-map" aria-hidden="true"></i>
					{ms.dungeonName || 'Dungeon Map'}
				</span>
				<button
					onclick={() => (fogMapExpanded = false)}
					class="rounded p-1 text-gray-500 hover:bg-white/10 hover:text-white"
					aria-label="Close map"
					><i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i></button
				>
			</div>
			<!-- canvas — fills remaining space, letterboxed to preserve aspect ratio -->
			<div class="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2 sm:p-4">
				<canvas
					aria-label="Dungeon map shared by the DM"
					bind:this={fogMapCanvas}
					class="block max-h-full max-w-full"
					style="image-rendering: pixelated; width: auto; height: auto;"
				></canvas>
			</div>
			{#if ms.floors.length > 1}
				<div
					class="shrink-0 border-t border-white/10 px-2 py-1 text-center text-[10px] text-gray-500"
				>
					Floor {ms.currentFloor + 1} of {ms.floors.length}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Battle Map — full-screen, opened via the corner badge or hamburger menu -->
	{#if battleMapView && battleMapExpanded && battleMapImageUrl}
		<div class="fixed inset-0 z-[150] flex flex-col bg-gray-950">
			<div
				class="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 py-2"
			>
				<span class="text-sm font-semibold text-gray-200">
					<i class="fa-duotone fa-light fa-swords" aria-hidden="true"></i>
					Battle Map
				</span>
				<button
					onclick={() => (battleMapExpanded = false)}
					class="rounded p-1 text-gray-500 hover:bg-white/10 hover:text-white"
					aria-label="Close map"
					><i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i></button
				>
			</div>
			<div class="relative min-h-0 flex-1 overflow-hidden">
				{#await import('$lib/components/BattleGridCanvas.svelte') then { default: BattleGridCanvas }}
					<BattleGridCanvas
						imageUrl={battleMapImageUrl}
						naturalWidth={battleMapView.naturalWidth}
						naturalHeight={battleMapView.naturalHeight}
						gridSquaresAcross={battleMapView.gridSquaresAcross}
						gridSquaresDown={battleMapView.gridSquaresDown}
						feetPerSquare={battleMapView.feetPerSquare}
						showGrid={battleMapView.showGrid}
						tokens={battleMapTokens}
						combatants={combatState.combatants}
						ruler={battleMapRuler}
						strokes={battleMapStrokes}
						{ruleset}
					/>
				{/await}
			</div>
		</div>
	{/if}

	<!-- Battle Map corner badge — appears while the DM has the map shown; tap to open full-screen -->
	{#if battleMapView?.visible && !battleMapExpanded}
		<button
			onclick={() => (battleMapExpanded = true)}
			transition:fly={{ y: 20, duration: 300 }}
			class="fixed right-4 bottom-4 z-[140] flex items-center gap-2 rounded-full border border-blue-600/60 bg-gray-900/95 px-3 py-2 text-xs font-bold tracking-wide text-blue-300 uppercase shadow-2xl transition hover:border-blue-400 hover:text-blue-200"
		>
			<span class="relative flex h-2 w-2">
				<span
					class="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400 opacity-75"
				></span>
				<span class="relative inline-flex h-2 w-2 rounded-full bg-blue-400"></span>
			</span>
			<i class="fa-duotone fa-light fa-swords" aria-hidden="true"></i>
			Battle Map
		</button>
	{/if}

	<ChaseTrackerOverlay
		chaseState={combatState.chaseState}
		muted={chaseMuted}
		onToggleMute={() => (chaseMuted = !chaseMuted)}
		endFadeMs={CHASE_FADE_MS}
	/>

	<!-- Dungeon room description overlay - shown when DM opens a room in the dungeon generator -->
	{#if combatState.dungeonRoomDescription}
		{@const rd = combatState.dungeonRoomDescription}
		{@const bodyWords = rd.body.split(' ')}
		{@const nameWords = rd.name.split(' ')}
		<div
			class="fixed inset-0 z-[200] flex items-center justify-center bg-gray-950/95 backdrop-blur-sm"
			transition:fade={{ duration: 1200 }}
		>
			<div
				class="room-reveal-panel mx-4 w-full max-w-sm rounded-2xl border border-white/10 bg-gray-900 p-8 text-center shadow-2xl"
			>
				<div
					class="room-reveal-meta mb-1 text-xs font-semibold tracking-widest text-gray-500 uppercase"
				>
					{rd.theme} · {rd.label}
				</div>
				<h2 class="mb-5 text-2xl font-bold text-white">
					{#each nameWords as word, i}
						<span class="room-word" style="animation-delay: {400 + i * 120}ms"
							>{word}{i < nameWords.length - 1 ? ' ' : ''}</span
						>
					{/each}
				</h2>
				<p class="text-base leading-relaxed text-gray-300 italic">
					{#each bodyWords as word, i}
						<span class="room-word" style="animation-delay: {800 + i * 80}ms"
							>{word}{i < bodyWords.length - 1 ? ' ' : ''}</span
						>
					{/each}
				</p>
				{#if rd.hazard}
					{@const hazardWords = rd.hazard.split(' ')}
					<div
						class="mt-5 flex items-start gap-2 rounded-lg border border-orange-900/40 bg-orange-950/30 px-3 py-2 text-left text-xs text-orange-300"
					>
						<span class="mt-0.5 shrink-0">&#x26A0;</span>
						<span class="leading-relaxed italic">
							{#each hazardWords as word, i}
								<span
									class="room-word"
									style="animation-delay: {800 + bodyWords.length * 80 + 400 + i * 80}ms"
									>{word}{i < hazardWords.length - 1 ? ' ' : ''}</span
								>
							{/each}
						</span>
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<!-- Document Share — DM shows a local image/PDF handout full-screen -->
	{#if docShareView?.visible}
		<div
			class="fixed inset-0 z-[197] flex items-center justify-center bg-gray-950/97 p-6 backdrop-blur-sm"
			transition:fade={{ duration: 400 }}
		>
			{#if docSharePageUrls[docShareView.currentPage]}
				<div class="relative h-full w-full">
					{#key `${docShareView.id}:${docShareView.currentPage}`}
						<img
							src={docSharePageUrls[docShareView.currentPage]}
							alt={docShareView.name}
							class="h-full w-full rounded-lg object-contain shadow-2xl"
							transition:fade={{ duration: 250 }}
							onload={(e) => {
								docShareNaturalW = (e.currentTarget as HTMLImageElement).naturalWidth;
								docShareNaturalH = (e.currentTarget as HTMLImageElement).naturalHeight;
							}}
						/>
					{/key}
					{#if docShareNaturalW > 0}
						{#await import('$lib/components/AnnotationCanvas.svelte') then { default: AnnotationCanvas }}
							<AnnotationCanvas
								naturalWidth={docShareNaturalW}
								naturalHeight={docShareNaturalH}
								strokes={docShareAnnotations[docShareView.currentPage] ?? []}
							/>
						{/await}
					{/if}
				</div>
			{:else}
				<i
					class="fa-duotone fa-light fa-spinner-third animate-spin text-5xl text-gray-600"
					aria-hidden="true"
				></i>
			{/if}
			{#if docShareView.pageCount > 1}
				<div
					class="absolute bottom-8 left-1/2 -translate-x-1/2 rounded-full border border-gray-700 bg-gray-900/90 px-4 py-1.5 text-sm font-semibold text-gray-300 shadow-lg"
				>
					Page {docShareView.currentPage + 1} / {docShareView.pageCount}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Join Session gate — satisfies browser autoplay policy -->
	{#if !joined}
		<div
			class="fixed inset-0 z-[100] flex items-center justify-center bg-gray-950/95 backdrop-blur-sm"
		>
			<div class="flex flex-col items-center gap-8 px-8 text-center">
				<i class="fa-duotone fa-light fa-swords text-7xl opacity-60" aria-hidden="true"></i>
				<div>
					<p class="text-3xl font-black tracking-[0.25em] text-amber-400 uppercase">
						Battle Awaits
					</p>
					<p class="mt-3 text-sm tracking-widest text-gray-500 uppercase">
						Tap to join this session with live audio
					</p>
				</div>
				<button
					onclick={joinSession}
					class="rounded-lg border border-amber-600/60 bg-amber-950/60 px-10 py-4 text-base font-bold tracking-widest text-amber-300 uppercase transition hover:border-amber-500 hover:bg-amber-900/60 hover:text-amber-200 active:scale-95"
				>
					Join Session
				</button>
				<button
					onclick={() => {
						joined = true;
						audioEnabled = false;
						sessionStorage.setItem(JOINED_KEY, '1');
					}}
					class="text-xs tracking-widest text-gray-700 uppercase underline-offset-2 hover:text-gray-500 hover:underline"
				>
					Continue without sound
				</button>
			</div>
		</div>
	{/if}

	<!-- Character picker — shown to logged-in players who haven't selected their character yet -->
	{#if showCharPicker && joined}
		<div class="fixed inset-0 z-[150] flex items-end justify-center bg-black/60 backdrop-blur-sm">
			<div
				class="w-full max-w-md rounded-t-2xl border-t border-gray-700 bg-gray-900 px-5 pt-5 pb-10 shadow-2xl"
			>
				<div class="mx-auto mb-1 h-1 w-10 rounded-full bg-gray-700"></div>
				<div class="mt-4 mb-5 text-center">
					<p class="text-lg font-black tracking-wide text-white">Who are you?</p>
					<p class="mt-1 text-xs text-gray-500">
						Select your character to pre-fill initiative rolls and messages.
					</p>
				</div>
				<div class="space-y-2">
					{#each players as player}
						<button
							onclick={() => selectCharacter(player.id)}
							class="hover:bg-gray-750 flex w-full items-center gap-4 rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-left transition hover:border-blue-500/60 active:scale-[0.98]"
						>
							{#if player.avatarUrl}
								<img
									src={player.avatarUrl}
									alt={player.name}
									class="h-11 w-11 shrink-0 rounded-full object-cover ring-2 ring-gray-600"
								/>
							{:else}
								<div
									class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-blue-900 text-base font-bold text-blue-300"
								>
									{player.name[0].toUpperCase()}
								</div>
							{/if}
							<span class="text-base font-semibold text-white">{player.name}</span>
						</button>
					{/each}
				</div>
				<button
					onclick={() => (showCharPicker = false)}
					class="mt-5 w-full text-center text-xs text-gray-600 transition hover:text-gray-400"
				>
					Skip for now
				</button>
			</div>
		</div>
	{/if}

	<!-- Full-screen flash overlay -->
	{#key flashKey}
		{#if flashColor}
			<div
				class="flash-overlay pointer-events-none fixed inset-0 z-50"
				style="background: {flashColor};"
			></div>
		{/if}
	{/key}

	<!-- Combat/chase-start flash — above the chase overlay (z-180) so it reads over the takeover -->
	{#key startFlashKey}
		{#if startFlashKey > 0}
			<div class="start-flash pointer-events-none fixed inset-0 z-[185]" aria-hidden="true"></div>
		{/if}
	{/key}

	<!-- Big banner — crit/fumble/bloodied/death-save stinger -->
	{#if bigBanner}
		<div class="pointer-events-none fixed inset-0 z-[290] flex items-center justify-center">
			{#key bigBanner.key}
				<div
					in:fly={{ y: -20, duration: 350 }}
					out:fly={{ y: 20, duration: 250 }}
					class="flex flex-col items-center gap-2 rounded-2xl border bg-gray-950/90 px-12 py-8 text-center shadow-2xl backdrop-blur-md {BIG_BANNER_CLASS[
						bigBanner.kind
					]}"
				>
					<i
						class="fa-duotone fa-light {BIG_BANNER_ICON[bigBanner.kind]} text-6xl"
						aria-hidden="true"
					></i>
					<p class="text-4xl font-black tracking-[0.15em] uppercase">{bigBanner.text}</p>
					{#if bigBanner.sub}
						<p class="text-sm text-gray-400">{bigBanner.sub}</p>
					{/if}
				</div>
			{/key}
		</div>
	{/if}

	<!-- Atmospheric background glow -->
	{#if current}
		<div
			class="pointer-events-none absolute inset-0 z-0 transition-all duration-700"
			style="background: {backgroundGlow};"
		></div>
	{/if}

	<!-- DM message notification -->
	{#if dmNotif}
		<div
			transition:fade={{ duration: 300 }}
			class="pointer-events-none fixed inset-0 z-[275] flex items-end justify-center px-6 pb-24"
		>
			{#key dmNotif}
				<button
					transition:fly={{ y: 30, duration: 350 }}
					onclick={() => {
						dmNotif = null;
						showDmInbox = true;
					}}
					class="pointer-events-auto flex w-full max-w-sm flex-col gap-1.5 rounded-2xl border border-purple-500/50 bg-gray-950/95 px-5 py-4 text-left shadow-2xl shadow-purple-900/30 backdrop-blur-md"
				>
					<div class="flex items-center gap-2">
						<i
							class="fa-duotone fa-light fa-envelope shrink-0 text-base text-purple-400"
							aria-hidden="true"
						></i>
						<span class="text-xs font-bold tracking-widest text-purple-400 uppercase"
							>Message from DM</span
						>
						<span class="ml-auto text-xs text-gray-600">tap to view</span>
					</div>
					<p class="line-clamp-2 text-sm leading-relaxed text-gray-200">{dmNotif.text}</p>
				</button>
			{/key}
		</div>
	{/if}

	<!-- Turn notifications -->
	{#if turnNotif}
		<div
			transition:fade={{ duration: 300 }}
			class="pointer-events-none fixed inset-0 z-[280] flex items-start justify-center px-6 pt-20"
		>
			{#key turnNotif}
				<button
					transition:fly={{ y: -30, duration: 350 }}
					onclick={() => {
						turnNotif = null;
					}}
					class="pointer-events-auto flex flex-col items-center gap-2 rounded-2xl border px-10 py-7 text-center shadow-2xl backdrop-blur-md
						{turnNotif === 'yours'
						? 'border-amber-500/60 bg-gray-950/90 shadow-amber-500/20'
						: 'border-blue-500/60 bg-gray-950/90 shadow-blue-500/20'}"
				>
					{#if turnNotif === 'yours'}
						<i class="fa-duotone fa-light fa-swords animate-bounce text-5xl" aria-hidden="true"></i>
						<p class="text-2xl font-black tracking-widest text-amber-400 uppercase">
							It's Your Turn!
						</p>
						{#if myCharacter}
							<p class="text-sm font-semibold text-amber-300/70">{myCharacter.name}</p>
						{/if}
					{:else}
						<i class="fa-duotone fa-light fa-dice text-5xl" aria-hidden="true"></i>
						<p class="text-2xl font-black tracking-widest text-blue-400 uppercase">
							You're Up Next!
						</p>
						{#if myCharacter}
							<p class="text-sm font-semibold text-blue-300/70">Get ready, {myCharacter.name}!</p>
						{/if}
					{/if}
					<p class="mt-1 text-xs text-gray-600">tap to dismiss</p>
				</button>
			{/key}
		</div>
	{/if}

	<!-- Header bar -->
	<header
		class="relative z-10 flex shrink-0 items-center justify-between border-b border-gray-800/60 bg-gray-900/80 px-4 py-3 backdrop-blur-sm sm:px-8"
	>
		<div class="flex items-center gap-3">
			<i class="fa-duotone fa-light fa-swords text-lg" aria-hidden="true"></i>
			<span class="hidden text-sm font-bold tracking-[0.3em] text-amber-400 uppercase sm:inline"
				>Initiative Tracker</span
			>
			<span
				class="flex items-center gap-1.5 text-xs {connected ? 'text-green-500' : 'text-gray-600'}"
			>
				<span
					class="inline-block h-1.5 w-1.5 rounded-full {connected ? 'bg-green-500' : 'bg-gray-600'}"
				></span>
				{connected ? 'Live' : 'Connecting…'}
			</span>
		</div>
		<div class="flex items-center gap-2 sm:gap-3">
			{#if combatState.currentTurnId}
				<div class="flex items-center gap-2">
					<span class="text-xs tracking-widest text-gray-500 uppercase">Round</span>
					<span class="text-2xl font-black text-amber-400">{combatState.round}</span>
				</div>
				<TurnTimer
					seconds={combatState.turnTimerSeconds ?? null}
					startedAt={combatState.turnStartedAt ?? null}
					onExpire={() => playSound('condition')}
				/>
			{/if}
			<!-- Time + battery -->
			{#if currentTime}
				<div class="flex items-center gap-1.5 text-xs text-gray-500">
					<span class="font-mono tabular-nums">{currentTime}</span>
					{#if isTouchDevice && batteryLevel !== null}
						<span
							class="flex items-center gap-0.5 {batteryLevel <= 20
								? 'text-red-400'
								: batteryCharging
									? 'text-green-400'
									: ''}"
						>
							<i
								class="fa-duotone fa-light {batteryIcon(batteryLevel, batteryCharging)} text-sm"
								aria-hidden="true"
							></i>
							<span>{batteryLevel}%</span>
						</span>
					{/if}
				</div>
			{/if}
			<!-- Hamburger (with unread DM message badge) -->
			<div class="relative">
				<button
					onclick={() => (showMobileMenu = !showMobileMenu)}
					title="Menu"
					class="flex items-center justify-center rounded border border-gray-800 bg-gray-900/60 p-1.5 text-gray-500 transition hover:border-gray-600 hover:text-gray-300"
				>
					{#if showMobileMenu}
						<i class="fa-duotone fa-light fa-xmark text-base" aria-hidden="true"></i>
					{:else}
						<i class="fa-duotone fa-light fa-bars text-base" aria-hidden="true"></i>
					{/if}
				</button>
				{#if dmUnread > 0}
					<span
						class="pointer-events-none absolute -top-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-purple-600 text-[9px] font-bold text-white"
						>{dmUnread}</span
					>
				{/if}
			</div>
		</div>
	</header>

	<!-- Viewer nav dropdown â€" styled to match DM hamburger -->
	{#if showMobileMenu}
		<div
			role="presentation"
			class="fixed inset-0 z-[190]"
			onclick={() => (showMobileMenu = false)}
		></div>
	{/if}
	<div
		class="fixed top-14 right-2 z-[200] w-52 overflow-hidden rounded-xl border border-gray-700 bg-gray-800 shadow-2xl {showMobileMenu
			? ''
			: 'hidden'}"
	>
		{#if joined}
			<button
				onclick={toggleAudio}
				class="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm transition {audioEnabled
					? 'text-amber-400 hover:bg-amber-900/30'
					: 'text-gray-300 hover:bg-gray-700 hover:text-white'}"
			>
				{#if audioEnabled}
					<i class="fa-duotone fa-light fa-volume-high shrink-0 text-base" aria-hidden="true"></i>
					Sound On
				{:else}
					<i class="fa-duotone fa-light fa-volume-xmark shrink-0 text-base" aria-hidden="true"></i>
					Sound Off
				{/if}
			</button>
		{/if}
		<button
			onclick={() => {
				showEmojiPicker = true;
				showMobileMenu = false;
			}}
			class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i class="fa-duotone fa-light fa-face-smile shrink-0 text-base" aria-hidden="true"></i>
			React to DM
		</button>
		<button
			onclick={() => {
				showDiceRoller = true;
				showMobileMenu = false;
			}}
			class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i class="fa-duotone fa-light fa-dice-five shrink-0 text-base" aria-hidden="true"></i>
			Dice Roller
		</button>
		<button
			onclick={() => {
				showLiarsDice = true;
				showMobileMenu = false;
			}}
			class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i
				class="fa-duotone fa-light fa-dice h-4 w-4 shrink-0 text-center text-base leading-none"
				aria-hidden="true"
			></i>
			Liar's Dice
		</button>
		<button
			onclick={() => {
				showYahoo = true;
				showMobileMenu = false;
			}}
			class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i
				class="fa-duotone fa-light fa-dice h-4 w-4 shrink-0 text-center text-base leading-none"
				aria-hidden="true"
			></i>
			Yahoo!
		</button>
		{#if pollActive}
			<button
				onclick={() => {
					pollCollapsed = false;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-indigo-300 transition hover:bg-indigo-900/30 hover:text-indigo-200"
			>
				<i class="fa-duotone fa-light fa-square-poll-vertical shrink-0 text-base" aria-hidden="true"
				></i>
				View Poll
			</button>
		{/if}
		{#if combatState.dungeonMapState}
			<button
				onclick={() => {
					fogMapExpanded = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				<i class="fa-duotone fa-light fa-map shrink-0 text-base" aria-hidden="true"></i>
				View Map
			</button>
		{/if}
		{#if battleMapView}
			<button
				onclick={() => {
					battleMapExpanded = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				<i class="fa-duotone fa-light fa-swords shrink-0 text-base" aria-hidden="true"></i>
				Battle Map
			</button>
		{/if}
		{#if myPlayerName && players.length > 0}
			<button
				onclick={() => {
					showCharPicker = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				{#if myCharacter?.avatarUrl}
					<img
						src={myCharacter.avatarUrl}
						alt={myCharacter.name}
						class="h-4 w-4 shrink-0 rounded-full object-cover"
					/>
				{:else}
					<i class="fa-duotone fa-light fa-user shrink-0 text-base" aria-hidden="true"></i>
				{/if}
				{myCharacter ? myCharacter.name : 'Choose Character'}
			</button>
		{/if}
		{#if players.length > 0}
			<button
				onclick={() => {
					showMsgModal = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				<i class="fa-duotone fa-light fa-envelope shrink-0 text-base" aria-hidden="true"></i>
				Message DM
			</button>
			<button
				onclick={() => {
					showInitModal = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				<i class="fa-duotone fa-light fa-cube shrink-0 text-base" aria-hidden="true"></i>
				Roll Initiative
			</button>
		{/if}
		{#if myPlayerName}
			<button
				onclick={() => {
					showNotesModal = true;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
			>
				<i class="fa-duotone fa-light fa-pen-to-square shrink-0 text-base" aria-hidden="true"></i>
				My Notes
			</button>
		{/if}
		{#if schedulingActive}
			<button
				onclick={() => {
					schedulingCollapsed = false;
					showMobileMenu = false;
				}}
				class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-teal-300 transition hover:bg-teal-900/30 hover:text-teal-200"
			>
				<i class="fa-duotone fa-light fa-calendar-days shrink-0 text-base" aria-hidden="true"></i>
				Session Times
			</button>
		{/if}
		<button
			onclick={() => {
				showDmInbox = true;
				dmUnread = 0;
				showMobileMenu = false;
			}}
			class="relative flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm transition
				{dmUnread > 0
				? 'text-purple-400 hover:bg-purple-900/30'
				: 'text-gray-300 hover:bg-gray-700 hover:text-white'}"
		>
			<i class="fa-duotone fa-light fa-envelope shrink-0 text-base" aria-hidden="true"></i>
			DM Messages
			{#if dmUnread > 0}
				<span
					class="ml-auto flex h-5 w-5 items-center justify-center rounded-full bg-purple-500 text-[10px] font-black text-black"
				>
					{dmUnread}
				</span>
			{/if}
		</button>
		<a
			href="mailto:dm@inittracker.com"
			onclick={() => (showMobileMenu = false)}
			class="flex items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i class="fa-duotone fa-light fa-envelope shrink-0 text-base" aria-hidden="true"></i>
			Contact
		</a>
		<a
			href="/player-guide?back=/display/{data.sessionId}"
			onclick={() => (showMobileMenu = false)}
			class="flex items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			<i class="fa-duotone fa-light fa-circle-question shrink-0 text-base" aria-hidden="true"></i>
			Player Guide
		</a>
		<button
			onclick={() => {
				toggleFullscreen();
				showMobileMenu = false;
			}}
			class="flex w-full items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-left text-sm text-gray-300 transition hover:bg-gray-700 hover:text-white"
		>
			{#if isFullscreen}
				<i class="fa-duotone fa-light fa-compress shrink-0 text-base" aria-hidden="true"></i>
				Exit Full Screen
			{:else}
				<i class="fa-duotone fa-light fa-expand shrink-0 text-base" aria-hidden="true"></i>
				Full Screen
			{/if}
		</button>
		<a
			href="https://www.buymeacoffee.com/inittracker"
			target="_blank"
			rel="noopener noreferrer"
			onclick={() => (showMobileMenu = false)}
			class="flex items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-sm text-red-400 transition hover:bg-red-900/30 hover:text-red-300"
		>
			<i class="fa-duotone fa-light fa-mug-hot shrink-0 text-base" aria-hidden="true"></i>
			Buy Me A Coffee
		</a>
		{#if myPlayerName}
			<a
				href="/player/logout"
				class="flex items-center gap-3 border-t border-gray-700 px-4 py-2.5 text-sm text-red-400 transition hover:bg-red-900/30 hover:text-red-300"
			>
				<i class="fa-duotone fa-light fa-right-from-bracket shrink-0 text-base" aria-hidden="true"
				></i>
				Sign Out
			</a>
		{/if}
	</div>

	{#if !current}
		<!-- Waiting for combat -->
		<div
			class="relative z-10 flex flex-1 flex-col items-center justify-center gap-6 overflow-hidden"
		>
			<!-- Slow-breathing glow behind the icon -->
			<div class="idle-glow pointer-events-none absolute" aria-hidden="true"></div>

			<i class="fa-duotone fa-light fa-swords relative text-6xl opacity-20" aria-hidden="true"></i>
			<div class="relative text-center">
				<p class="text-4xl font-black tracking-[0.2em] text-gray-700 uppercase">Awaiting Combat</p>
				<div class="relative mx-auto mt-3 flex h-12 max-w-3xl items-center justify-center px-4">
					{#key idleTipIndex}
						<p
							in:fade={{ duration: 700, delay: 400 }}
							out:fade={{ duration: 400 }}
							class="absolute inset-x-4 text-center text-sm tracking-widest whitespace-nowrap text-gray-300 italic"
						>
							{IDLE_FLAVOR_LINES[idleTipIndex]}
						</p>
					{/key}
				</div>
			</div>
		</div>
	{:else}
		{@const dc = displayCombatant ?? current}
		<!-- Active combatant display -->
		<div class="relative z-10 flex flex-1 overflow-hidden">
			<!-- Low-HP heartbeat vignette — pulses while a conscious player is critically low.
			     Scoped to this content area (absolute, not fixed) so it stays clear of the
			     header/footer bars above and below it. -->
			{#if lowHpActive}
				<div
					class="heartbeat-vignette pointer-events-none absolute inset-0 z-40"
					aria-hidden="true"
				></div>
			{/if}
			{#key dc.id}
				{@const pct = hpPercent(dc)}
				{@const isBloodied = dc.type === 'enemy' && pct > 0 && pct <= 50}
				{@const showAc = dc.type === 'player'}
				{@const isUnconsciousPlayer = dc.type === 'player' && dc.currentHp <= 0}
				<main
					in:fly={{ y: 28, duration: 500 }}
					out:fly={{ y: -20, duration: 500 }}
					class="absolute inset-0 flex flex-col items-center justify-center px-12 pb-4"
				>
					<!-- Type label -->
					<div class="mb-5 flex items-center gap-3">
						<div class="h-px w-16 bg-gradient-to-r from-transparent to-gray-600"></div>
						<span
							class="rounded-full border px-4 py-1 text-xs font-black tracking-[0.25em] uppercase {typeAccent.badge}"
						>
							{typeAccent.label}
						</span>
						<div class="h-px w-16 bg-gradient-to-l from-transparent to-gray-600"></div>
					</div>

					<!-- Avatar token -->
					<div class="relative">
						{#if floatingNumbers.length > 0}
							<div
								class="pointer-events-none absolute inset-x-0 top-1/2 z-10 flex justify-center"
								aria-hidden="true"
							>
								{#each floatingNumbers as fn (fn.key)}
									<span
										class="floating-number absolute text-5xl font-black {fn.positive
											? 'text-green-400'
											: 'text-red-400'}"
										style="text-shadow: 0 2px 16px rgba(0,0,0,0.85);"
									>
										{fn.text}
									</span>
								{/each}
							</div>
						{/if}
						{#if dc.type === 'enemy'}
							{@const style = getMonsterStyle(dc.monsterType)}
							{@const imgUrl = dc.imgUrl ?? builtinMonsterImgUrl(dc.templateName)}
							{#if imgUrl}
								<button
									onclick={() => openAvatarPreview(imgUrl, dc.name)}
									title="View {dc.name}'s image"
									class="mb-6 h-44 w-44 cursor-pointer overflow-hidden rounded-full ring-4 ring-offset-4 ring-offset-gray-950 {isBloodied
										? 'bloodied-avatar ring-red-600'
										: style.ring}"
									style={isBloodied ? '' : 'box-shadow: 0 0 48px -8px var(--tw-ring-color);'}
								>
									<img src={imgUrl} alt={dc.name} class="h-full w-full object-cover object-top" />
								</button>
							{:else}
								{@const emoji = getMonsterEmoji(dc.templateName, dc.monsterType)}
								<div
									class="mb-6 flex h-44 w-44 items-center justify-center rounded-full ring-4 ring-offset-4 ring-offset-gray-950 {style.bg} {isBloodied
										? 'bloodied-avatar ring-red-600'
										: style.ring}"
									style={isBloodied ? '' : 'box-shadow: 0 0 48px -8px var(--tw-ring-color);'}
								>
									<span class="select-none" style="font-size: 5rem; line-height: 1;">{emoji}</span>
								</div>
							{/if}
						{:else if dc.avatarUrl}
							<button
								onclick={() => openAvatarPreview(dc.avatarUrl ?? '', dc.name)}
								title="View {dc.name}'s avatar"
								class="mb-6 h-44 w-44 cursor-pointer overflow-hidden rounded-full ring-4 ring-blue-500 ring-offset-4 ring-offset-gray-950"
								style="box-shadow: 0 0 48px -8px rgba(59,130,246,0.6);"
							>
								<img src={dc.avatarUrl} alt={dc.name} class="h-full w-full object-cover" />
							</button>
						{/if}
					</div>

					<!-- Bloodied badge (enemy only, HP ≤ 50%) -->
					{#if isBloodied}
						<div class="mb-3">
							<StatusPillBadge icon="fa-droplet" label="Bloodied" color="red" />
						</div>
					{/if}

					<!-- Reminder badges: inspiration, readied action, surprised, exhaustion -->
					{#if dc.inspiration || dc.readiedAction || dc.surprised || (dc.exhaustionLevel ?? 0) > 0}
						<div class="mb-3 flex flex-wrap items-center justify-center gap-2">
							{#if dc.inspiration}
								<StatusPillBadge icon="fa-star" label="Inspired" color="amber" />
							{/if}
							{#if dc.readiedAction}
								<StatusPillBadge icon="fa-stopwatch" label="Readied" color="violet" />
							{/if}
							{#if dc.surprised}
								<StatusPillBadge icon="fa-triangle-exclamation" label="Surprised" color="pink" />
							{/if}
							{#if (dc.exhaustionLevel ?? 0) > 0}
								<StatusPillBadge
									icon="fa-face-tired"
									label="Exhausted {dc.exhaustionLevel}"
									color="orange"
								/>
							{/if}
						</div>
					{/if}

					<!-- Name -->
					<h1
						class="mb-2 text-center leading-none font-black tracking-widest uppercase
					       {dc.type === 'player'
							? 'text-blue-50'
							: dc.type === 'lair'
								? 'text-purple-50'
								: 'text-red-50'}"
						style="font-size: clamp(1.5rem, calc((100vw - 6rem) / 11), {dc.type === 'player'
							? '4.5rem'
							: '3.75rem'}); text-shadow: 0 0 40px {dc.type === 'player'
							? 'rgba(96,165,250,0.4)'
							: dc.type === 'lair'
								? 'rgba(192,132,252,0.4)'
								: 'rgba(248,113,113,0.4)'};"
					>
						{dc.name}
					</h1>

					<!-- Stats row -->
					<div class="mt-6 flex items-center gap-10">
						{#if dc.initiative !== null}
							<div class="text-center">
								<div class="text-xs tracking-widest text-gray-500 uppercase">Initiative</div>
								<div class="text-4xl font-black text-amber-400">{dc.initiative}</div>
							</div>
							{#if showAc && !isUnconsciousPlayer}
								<div class="h-10 w-px bg-gray-700"></div>
							{/if}
						{/if}
						{#if showAc && !isUnconsciousPlayer}
							<div class="text-center">
								<div class="text-xs tracking-widest text-gray-500 uppercase">Armor Class</div>
								<div class="text-4xl font-black text-gray-100">{dc.ac}</div>
							</div>
						{/if}
						{#if dc.type === 'player' && !isUnconsciousPlayer}
							<div class="h-10 w-px bg-gray-700"></div>
							<div class="text-center">
								<div class="text-xs tracking-widest text-gray-500 uppercase">Hit Points</div>
								<div
									class="text-4xl font-black {pct <= 0
										? 'text-gray-500'
										: pct <= 25
											? 'text-red-400'
											: pct <= 50
												? 'text-amber-400'
												: 'text-green-400'}"
								>
									{dc.currentHp}<span class="text-xl text-gray-600">/{dc.maxHp}</span>
								</div>
								{#if (dc.tempHp ?? 0) > 0}
									<div class="mt-1 text-lg font-bold text-yellow-400">+{dc.tempHp} THP</div>
								{/if}
							</div>
						{/if}
					</div>

					<!-- HP bar + THP extension (players only) -->
					{#if dc.type === 'player'}
						{#if dc.currentHp > 0}
							<div
								role="meter"
								aria-label="{dc.name} hit points"
								aria-valuemin={0}
								aria-valuemax={dc.maxHp}
								aria-valuenow={dc.currentHp}
								aria-valuetext="{dc.currentHp} of {dc.maxHp} hit points"
								class="relative mt-5 h-4 w-full max-w-2xl rounded-full bg-gray-800 shadow-inner"
							>
								{#if (dc.tempHp ?? 0) > 0}
									{@const total = dc.maxHp + dc.tempHp}
									{@const hpW = (dc.currentHp / total) * 100}
									{@const thpW = (dc.tempHp / total) * 100}
									<div
										class="h-full rounded-full transition-all duration-500 {hpBarColor(pct)}"
										style="width: {hpW}%;"
									></div>
									<div
										class="absolute top-0 h-full rounded-full bg-yellow-400 transition-all duration-500"
										style="left: {hpW}%; width: {thpW}%;"
									></div>
								{:else}
									<div
										class="h-full rounded-full transition-all duration-500 {hpBarColor(pct)}"
										style="width: {pct}%;"
									></div>
								{/if}
							</div>
						{:else}
							<!-- Death saving throws panel -->
							{@const ds = dc.deathSaves ?? { successes: 0, failures: 0, stable: false }}
							{@const isDead = ds.failures >= 3}
							{@const isStable = ds.stable || ds.successes >= 3}
							<div class="mt-6 w-full max-w-lg">
								<div class="mb-3 flex items-center gap-4">
									<div class="h-px flex-1 bg-gray-700"></div>
									<span class="text-xs font-black tracking-[0.25em] text-gray-500 uppercase"
										><i class="fa-duotone fa-light fa-skull" aria-hidden="true"></i> Death Saving Throws</span
									>
									<div class="h-px flex-1 bg-gray-700"></div>
								</div>
								{#if isDead}
									<div
										class="flex flex-col items-center gap-2 rounded-xl border border-red-800/60 bg-red-950/50 px-6 py-5"
									>
										<i class="fa-duotone fa-light fa-skull text-5xl" aria-hidden="true"></i>
										<span class="text-2xl font-black tracking-[0.3em] text-red-400 uppercase"
											>Dead</span
										>
									</div>
								{:else if isStable}
									<div
										class="flex flex-col items-center gap-2 rounded-xl border border-green-800/60 bg-green-950/50 px-6 py-5"
									>
										<i class="fa-duotone fa-light fa-heart text-5xl" aria-hidden="true"></i>
										<span class="text-2xl font-black tracking-[0.3em] text-green-400 uppercase"
											>Stabilized</span
										>
									</div>
								{:else}
									<div class="grid grid-cols-2 gap-4">
										<div
											class="flex flex-col items-center gap-3 rounded-xl border border-red-900/50 bg-red-950/30 px-4 py-4"
										>
											<span class="text-xs font-black tracking-[0.2em] text-red-500 uppercase"
												>Failures</span
											>
											<div class="flex gap-3">
												{#each [0, 1, 2] as i}
													{@const justFilled =
														deathPipPulse?.targetId === dc.id &&
														deathPipPulse.kind === 'failure' &&
														deathPipPulse.index === i}
													<div
														class="flex h-10 w-10 items-center justify-center rounded-full border-2 text-xl {ds.failures >
														i
															? 'border-red-600 bg-red-800/60 text-red-300'
															: 'border-gray-700 bg-gray-900/60 text-gray-700'} {justFilled
															? 'death-pip-pulse'
															: ''}"
													>
														{#if ds.failures > i}
															<i class="fa-duotone fa-light fa-skull" aria-hidden="true"></i>
														{:else}
															<i class="fa-regular fa-circle" aria-hidden="true"></i>
														{/if}
													</div>
												{/each}
											</div>
										</div>
										<div
											class="flex flex-col items-center gap-3 rounded-xl border border-green-900/50 bg-green-950/30 px-4 py-4"
										>
											<span class="text-xs font-black tracking-[0.2em] text-green-600 uppercase"
												>Successes</span
											>
											<div class="flex gap-3">
												{#each [0, 1, 2] as i}
													{@const justFilled =
														deathPipPulse?.targetId === dc.id &&
														deathPipPulse.kind === 'success' &&
														deathPipPulse.index === i}
													<div
														class="flex h-10 w-10 items-center justify-center rounded-full border-2 text-xl {ds.successes >
														i
															? 'border-green-600 bg-green-800/60 text-green-300'
															: 'border-gray-700 bg-gray-900/60 text-gray-700'} {justFilled
															? 'death-pip-pulse'
															: ''}"
													>
														{#if ds.successes > i}
															<i class="fa-duotone fa-light fa-heart" aria-hidden="true"></i>
														{:else}
															<i class="fa-regular fa-circle" aria-hidden="true"></i>
														{/if}
													</div>
												{/each}
											</div>
										</div>
									</div>
								{/if}
							</div>
						{/if}
					{/if}

					<!-- Active conditions -->
					{#if dc.statuses.length > 0}
						<div class="mt-5 flex flex-wrap justify-center gap-2">
							{#each dc.statuses as status}
								<div
									class="flex items-center rounded-full text-sm font-semibold tracking-wide {conditionColors[
										status
									] ?? 'bg-gray-700 text-gray-200'}"
								>
									<span class="py-1 pr-2 pl-3">{status}</span>
									<button
										onclick={() => (conditionInfo = status)}
										title="What is {status}?"
										class="py-1 pr-2 opacity-50 transition hover:opacity-100"
									>
										<i class="fa-duotone fa-light fa-circle-info text-base" aria-hidden="true"></i>
									</button>
								</div>
							{/each}
						</div>
					{/if}
				</main>
			{/key}
		</div>

		<!-- Up Next strip -->
		{#if upNext.length > 0}
			<footer
				class="relative z-10 shrink-0 border-t border-gray-800/80 bg-gray-900/90 px-8 py-4 backdrop-blur-sm"
			>
				<div class="flex items-center gap-6">
					<div class="shrink-0">
						<span class="text-xs font-black tracking-[0.3em] text-gray-500 uppercase">Up Next</span>
						<i
							class="fa-duotone fa-light fa-square-arrow-right ml-2 text-gray-600"
							aria-hidden="true"
						></i>
					</div>

					<div class="flex flex-1 items-center gap-3 overflow-hidden">
						{#each upNext as c, i}
							{@const pct = hpPercent(c)}
							{#if i === wrapIndex}
								<div class="hidden shrink-0 items-center gap-2 sm:flex">
									<div class="h-8 w-px bg-gray-700/60"></div>
									<span
										class="text-xs font-black tracking-[0.2em] whitespace-nowrap text-amber-500/60 uppercase"
										>Top of the Order</span
									>
									<div class="h-8 w-px bg-gray-700/60"></div>
								</div>
							{/if}
							<div
								class="{i > 0
									? 'hidden sm:flex'
									: 'flex'} min-w-0 flex-1 flex-col items-center gap-1 rounded-lg border px-2 py-2 sm:flex-row sm:gap-3 sm:px-3 sm:py-2.5
								       {c.type === 'player'
									? 'border-blue-900/60 bg-blue-950/30'
									: c.type === 'lair'
										? 'border-purple-900/60 bg-purple-950/30'
										: 'border-red-900/60 bg-red-950/30'}"
							>
								{#if c.type === 'enemy'}
									{@const style = getMonsterStyle(c.monsterType)}
									{@const imgUrl = c.imgUrl ?? builtinMonsterImgUrl(c.templateName)}
									{#if imgUrl}
										<button
											onclick={() => openAvatarPreview(imgUrl, c.name)}
											title="View {c.name}'s image"
											class="h-10 w-10 shrink-0 overflow-hidden rounded-full ring-2 {style.ring} cursor-pointer"
										>
											<img
												src={imgUrl}
												alt={c.name}
												class="h-full w-full object-cover object-top"
											/>
										</button>
									{:else}
										<div
											class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full ring-2 {style.bg} {style.ring}"
										>
											<span class="text-xl leading-none select-none"
												>{getMonsterEmoji(c.templateName, c.monsterType)}</span
											>
										</div>
									{/if}
								{:else if c.avatarUrl}
									<button
										onclick={() => openAvatarPreview(c.avatarUrl ?? '', c.name)}
										title="View {c.name}'s avatar"
										class="h-10 w-10 shrink-0 cursor-pointer overflow-hidden rounded-full ring-2 ring-blue-700"
									>
										<img src={c.avatarUrl} alt={c.name} class="h-full w-full object-cover" />
									</button>
								{:else}
									<div
										class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-950 ring-2 ring-blue-700"
									>
										<i
											class="fa-duotone fa-light fa-shield-halved text-xl leading-none select-none"
											aria-hidden="true"
										></i>
									</div>
								{/if}

								<div class="w-full min-w-0 sm:flex-1">
									<div class="flex items-center justify-center gap-1.5 sm:justify-start">
										<span
											class="hidden shrink-0 rounded px-1 py-0.5 text-xs font-bold sm:inline {c.type ===
											'player'
												? 'bg-blue-900/60 text-blue-400'
												: c.type === 'lair'
													? 'bg-purple-900/60 text-purple-400'
													: 'bg-red-900/60 text-red-400'}"
										>
											{c.type === 'player' ? 'PC' : c.type === 'lair' ? 'LAIR' : 'NPC'}
										</span>
										<span class="truncate text-sm font-semibold text-gray-200">{c.name}</span>
										{#if c.type === 'enemy' && hpPercent(c) > 0 && hpPercent(c) <= 50}
											<StatusIcon icon="fa-droplet" title="Bloodied" />
										{/if}
										{#if c.inspiration}
											<StatusIcon icon="fa-star" title="Inspired" colorClass="text-amber-400" />
										{/if}
										{#if c.readiedAction}
											<StatusIcon
												icon="fa-stopwatch"
												title="Readied action"
												colorClass="text-violet-400"
											/>
										{/if}
										{#if c.surprised}
											<StatusIcon
												icon="fa-triangle-exclamation"
												title="Surprised"
												colorClass="text-pink-400"
											/>
										{/if}
										{#if (c.exhaustionLevel ?? 0) > 0}
											<StatusIcon
												icon="fa-face-tired"
												title="Exhausted (Level {c.exhaustionLevel})"
												colorClass="text-orange-400"
											/>
										{/if}
										{#if c.initiative !== null}
											<span class="ml-auto hidden shrink-0 text-xs text-amber-500 sm:inline"
												>{c.initiative}</span
											>
										{/if}
									</div>

									{#if c.type === 'player'}
										<div
											role="meter"
											aria-label="{c.name} hit points"
											aria-valuemin={0}
											aria-valuemax={c.maxHp}
											aria-valuenow={c.currentHp}
											aria-valuetext="{c.currentHp} of {c.maxHp} hit points"
											class="relative mt-1.5 hidden h-1.5 w-full overflow-hidden rounded-full bg-gray-800 sm:block"
										>
											{#if (c.tempHp ?? 0) > 0}
												{@const total = c.maxHp + (c.tempHp ?? 0)}
												{@const hpW = (c.currentHp / total) * 100}
												{@const thpW = ((c.tempHp ?? 0) / total) * 100}
												<div
													class="absolute inset-y-0 left-0 {hpBarColor(pct)}"
													style="width: {hpW}%;"
												></div>
												<div
													class="absolute inset-y-0 bg-yellow-400"
													style="left: {hpW}%; width: {thpW}%;"
												></div>
											{:else}
												<div
													class="absolute inset-y-0 left-0 {hpBarColor(pct)}"
													style="width: {pct}%;"
												></div>
											{/if}
										</div>
										<div class="mt-0.5 hidden items-center gap-1.5 text-xs sm:flex">
											<span
												class={pct <= 0
													? 'text-gray-600'
													: pct <= 25
														? 'text-red-400'
														: pct <= 50
															? 'text-amber-400'
															: 'text-green-400'}
											>
												{c.currentHp}/{c.maxHp} HP
											</span>
											{#if (c.tempHp ?? 0) > 0}
												<span class="font-bold text-yellow-400">+{c.tempHp} THP</span>
											{/if}
										</div>
									{/if}
								</div>

								{#if c.statuses.length > 0}
									<div class="shrink-0 text-right">
										<div class="flex flex-wrap justify-end gap-0.5">
											{#each c.statuses.slice(0, 3) as s}
												<div
													class="flex items-center rounded text-xs {conditionColors[s] ??
														'bg-gray-700 text-gray-300'}"
												>
													<span class="py-0.5 pr-0.5 pl-1">{s}</span>
													<button
														onclick={() => (conditionInfo = s)}
														title="What is {s}?"
														class="py-0.5 pr-0.5 opacity-50 transition hover:opacity-100"
													>
														<i class="fa-duotone fa-light fa-circle-info" aria-hidden="true"></i>
													</button>
												</div>
											{/each}
											{#if c.statuses.length > 3}
												<span class="text-xs text-gray-600">+{c.statuses.length - 3}</span>
											{/if}
										</div>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			</footer>
		{/if}
	{/if}
</div>

<!-- Message DM modal -->
{#if showMsgModal}
	{#await import('$lib/components/MessageDMModal.svelte') then { default: MessageDMModal }}
		<MessageDMModal
			{players}
			sessionId={data.sessionId}
			preselectedName={myCharacter?.name ?? ''}
			onclose={() => (showMsgModal = false)}
		/>
	{/await}
{/if}

<!-- Roll Initiative modal -->
{#if showInitModal}
	{#await import('$lib/components/InitiativeRollerModal.svelte') then { default: InitiativeRollerModal }}
		<InitiativeRollerModal
			{players}
			sessionId={data.sessionId}
			preselectedId={myCharacterId ?? ''}
			onclose={() => (showInitModal = false)}
		/>
	{/await}
{/if}

<ConditionInfoModal condition={conditionInfo} onclose={() => (conditionInfo = null)} {ruleset} />
<AvatarPreviewModal
	imageUrl={avatarPreviewUrl}
	name={avatarPreviewName}
	onclose={() => (avatarPreviewUrl = null)}
/>

{#if showNotesModal && myPlayerName}
	{#await import('$lib/components/PlayerNotesModal.svelte') then { default: PlayerNotesModal }}
		<PlayerNotesModal playerName={myPlayerName} onclose={() => (showNotesModal = false)} />
	{/await}
{/if}

<!-- Not gated behind a menu click — pops up on its own, same as PollView below, since an
     invited player shouldn't have to know to go looking for it. -->
<PlayerSchedulingView
	sessionId={data.sessionId}
	loggedIn={!!myPlayerName}
	bind:active={schedulingActive}
	bind:collapsed={schedulingCollapsed}
/>

{#if showDmInbox}
	{#await import('$lib/components/PlayerInboxModal.svelte') then { default: PlayerInboxModal }}
		<PlayerInboxModal
			messages={dmMessages}
			onclose={() => (showDmInbox = false)}
			onclear={() => {
				dmMessages = [];
				dmUnread = 0;
			}}
		/>
	{/await}
{/if}

{#if showEmojiPicker}
	{#await import('$lib/components/EmojiPickerModal.svelte') then { default: EmojiPickerModal }}
		<EmojiPickerModal
			sessionId={data.sessionId}
			playerName={myPlayerName}
			onclose={() => (showEmojiPicker = false)}
		/>
	{/await}
{/if}

{#if showDiceRoller}
	{#await import('$lib/components/DiceRollerModal.svelte') then { default: DiceRollerModal }}
		<DiceRollerModal onclose={() => (showDiceRoller = false)} />
	{/await}
{/if}

<LiarsDicePlayerView
	sessionId={data.sessionId}
	playerId={myCharacterId}
	playerName={myCharacter?.name ?? myPlayerName}
	show={showLiarsDice}
	onclose={() => (showLiarsDice = false)}
/>

<YahooPlayerView
	sessionId={data.sessionId}
	playerId={myCharacterId}
	playerName={myCharacter?.name ?? myPlayerName}
	show={showYahoo}
	onclose={() => (showYahoo = false)}
/>

<!-- Not gated behind `joined` — unlike audio, voting needs no autoplay gesture, and a
     poll shouldn't be invisible to anyone who hasn't dismissed the join screen yet. -->
<PollView
	sessionId={data.sessionId}
	voterName={myCharacter?.name ?? myPlayerName}
	bind:active={pollActive}
	bind:collapsed={pollCollapsed}
/>

<DiceOverlay />

<style>
	/* Bloodied enemy avatar — pulsing crimson ring */
	@keyframes bloodied-glow {
		0%,
		100% {
			box-shadow:
				0 0 50px -2px rgba(185, 28, 28, 0.85),
				0 0 0 4px rgba(220, 38, 38, 0.8);
		}
		50% {
			box-shadow:
				0 0 80px 6px rgba(220, 38, 38, 1),
				0 0 0 4px rgba(239, 68, 68, 1);
		}
	}
	.bloodied-avatar {
		animation: bloodied-glow 2s ease-in-out infinite;
	}

	@keyframes flash-effect {
		0% {
			opacity: 0.5;
		}
		100% {
			opacity: 0;
		}
	}
	.flash-overlay {
		animation: flash-effect 0.75s ease-out forwards;
	}

	@keyframes start-flash-effect {
		0% {
			opacity: 0.85;
		}
		100% {
			opacity: 0;
		}
	}
	.start-flash {
		background: radial-gradient(circle, rgba(224, 242, 254, 1) 0%, rgba(56, 189, 248, 0.9) 100%);
		animation: start-flash-effect 0.9s ease-out forwards;
	}

	/* Floating damage/heal numbers — drift up off the spotlight avatar and fade */
	@keyframes float-number-rise {
		0% {
			opacity: 0;
			transform: translateY(0) scale(0.8);
		}
		15% {
			opacity: 1;
			transform: translateY(-10px) scale(1.1);
		}
		75% {
			opacity: 1;
			transform: translateY(-60px) scale(1);
		}
		100% {
			opacity: 0;
			transform: translateY(-90px) scale(1);
		}
	}
	.floating-number {
		animation: float-number-rise 1.4s ease-out forwards;
	}

	/* Low-HP heartbeat — pulsing red vignette around the screen edge */
	@keyframes heartbeat-pulse {
		0%,
		100% {
			box-shadow: inset 0 0 120px 20px rgba(220, 38, 38, 0.12);
		}
		50% {
			box-shadow: inset 0 0 220px 60px rgba(220, 38, 38, 0.32);
		}
	}
	.heartbeat-vignette {
		animation: heartbeat-pulse 1.1s ease-in-out infinite;
	}

	/* Death save pip — brief punch when a save is rolled */
	@keyframes death-pip-punch {
		0% {
			transform: scale(1);
		}
		35% {
			transform: scale(1.4);
		}
		100% {
			transform: scale(1);
		}
	}
	.death-pip-pulse {
		animation: death-pip-punch 0.6s ease-out;
	}

	/* ── Room description reveal ── */
	@keyframes word-rise {
		from {
			opacity: 0;
			transform: translateY(6px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}
	.room-word {
		display: inline;
		opacity: 0;
		animation: word-rise 0.5s ease-out forwards;
	}
	.room-reveal-panel {
		animation: room-panel-in 0.9s cubic-bezier(0.16, 1, 0.3, 1) forwards;
	}
	@keyframes room-panel-in {
		from {
			opacity: 0;
			transform: scale(0.88) translateY(16px);
		}
		to {
			opacity: 1;
			transform: scale(1) translateY(0);
		}
	}
	.room-reveal-meta {
		opacity: 0;
		animation: word-rise 0.6s ease-out 200ms forwards;
	}

	/* ── Atmospheric drifting orbs ── */
	/* Background color and anchor (top/right/bottom/left) are set inline (`orbColors` /
	   `orbPositions`) so both can shift per whose turn it is; these transitions just
	   smooth those changes. The continuous drift itself stays in the per-orb keyframes
	   below, layered on top via `transform`. */
	.bg-orb {
		position: absolute;
		border-radius: 50%;
		filter: blur(90px);
		transition:
			background 1.2s ease,
			top 2.5s ease,
			right 2.5s ease,
			bottom 2.5s ease,
			left 2.5s ease;
	}

	.orb-1 {
		width: min(65vw, 700px);
		height: min(65vw, 700px);
		animation: orb-drift-1 24s ease-in-out infinite;
	}
	.orb-2 {
		width: min(55vw, 620px);
		height: min(55vw, 620px);
		animation: orb-drift-2 30s ease-in-out infinite;
	}
	.orb-3 {
		width: min(45vw, 520px);
		height: min(45vw, 520px);
		transform: translate(-50%, -50%);
		animation: orb-drift-3 20s ease-in-out infinite;
	}
	.orb-4 {
		width: min(38vw, 440px);
		height: min(38vw, 440px);
		animation: orb-drift-4 26s ease-in-out infinite;
	}

	@keyframes orb-drift-1 {
		0%,
		100% {
			transform: translate(0, 0) scale(1);
		}
		25% {
			transform: translate(8vw, 6vh) scale(1.06);
		}
		55% {
			transform: translate(3vw, 12vh) scale(0.94);
		}
		75% {
			transform: translate(-3vw, 7vh) scale(1.03);
		}
	}
	@keyframes orb-drift-2 {
		0%,
		100% {
			transform: translate(0, 0) scale(1);
		}
		30% {
			transform: translate(-7vw, -9vh) scale(1.08);
		}
		65% {
			transform: translate(-2vw, -4vh) scale(0.92);
		}
	}
	@keyframes orb-drift-3 {
		0%,
		100% {
			transform: translate(-50%, -50%) scale(1);
		}
		40% {
			transform: translate(calc(-50% + 7vw), calc(-50% - 9vh)) scale(1.1);
		}
		70% {
			transform: translate(calc(-50% - 5vw), calc(-50% + 5vh)) scale(0.9);
		}
	}
	@keyframes orb-drift-4 {
		0%,
		100% {
			transform: translate(0, 0) scale(1);
		}
		35% {
			transform: translate(6vw, 9vh) scale(0.94);
		}
		68% {
			transform: translate(-5vw, 4vh) scale(1.06);
		}
	}

	/* ── Idle screen ambiance ── */
	.idle-glow {
		top: 50%;
		left: 50%;
		width: min(50vw, 480px);
		height: min(50vw, 480px);
		transform: translate(-50%, -50%);
		border-radius: 50%;
		background: radial-gradient(circle, rgba(180, 130, 40, 0.14) 0%, transparent 70%);
		filter: blur(20px);
		animation: idle-glow-pulse 5s ease-in-out infinite;
	}
	@keyframes idle-glow-pulse {
		0%,
		100% {
			opacity: 0.6;
			transform: translate(-50%, -50%) scale(1);
		}
		50% {
			opacity: 1;
			transform: translate(-50%, -50%) scale(1.08);
		}
	}

	.ember {
		position: absolute;
		bottom: -10px;
		border-radius: 50%;
		background: radial-gradient(circle, rgba(251, 191, 36, 0.9) 0%, rgba(251, 191, 36, 0) 70%);
		box-shadow: 0 0 6px 1px rgba(251, 191, 36, 0.6);
		animation-name: ember-rise;
		animation-timing-function: ease-in;
		animation-iteration-count: infinite;
	}
	@keyframes ember-rise {
		0% {
			transform: translate(0, 0) scale(0.6);
			opacity: 0;
		}
		10% {
			opacity: 0.9;
		}
		80% {
			opacity: 0.5;
		}
		100% {
			transform: translate(var(--drift), -100vh) scale(1);
			opacity: 0;
		}
	}

	.spark {
		position: absolute;
		border-radius: 50%;
		background: radial-gradient(
			circle,
			rgba(255, 214, 153, 1) 0%,
			rgba(251, 146, 60, 0.9) 55%,
			transparent 100%
		);
		box-shadow: 0 0 8px 1px rgba(251, 146, 60, 0.8);
		opacity: 0;
		animation-name: spark-burst;
		animation-timing-function: ease-out;
		animation-iteration-count: infinite;
	}
	@keyframes spark-burst {
		0%,
		92% {
			transform: translate(0, 0) scale(0.4);
			opacity: 0;
		}
		94% {
			transform: translate(0, 0) scale(1);
			opacity: 1;
		}
		100% {
			transform: translate(var(--dx), var(--dy)) scale(0.2);
			opacity: 0;
		}
	}
</style>
