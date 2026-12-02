<!-- /admin — system-wide list of every DM account. Owner-only (see hooks.server.ts +
     $lib/server/admin.ts).

     Row actions:
       Dashboard — impersonates that DM: sets dm_impersonate and gives full read/write
                          control of their account until the admin exits (banner on /dashboard)
                          or the cookie expires (8h).
       Suspend/Restore — blocks/restores login + dashboard access without touching their data.
       Delete          — permanently removes the account and everything embedded in it.

     Everything else (usage stats, the read-only Inspect link, a direct Email, password reset,
     JSON export, Make/Remove admin, and this user's slice of the audit log) lives behind a
     per-row "Details" toggle — collapsed by default so the table stays scannable as the account
     list grows. Make/Remove admin only appears for the root admin — a promoted admin can't mint
     further admins (see $lib/server/admin.ts). The Players tab (same layout, its own table)
     follows the same pattern: Suspend/Restore/Delete stay as row actions, while Email and Reset
     password live in that row's Support tools. -->
<script lang="ts">
	import { enhance } from '$app/forms';
	import type { AdminAuditAction } from '$lib/server/dmModel';
	import { ACTIVITY_LABELS, type ActivityFeature } from '$lib/activity';
	import AdminEmailModal from '$lib/components/AdminEmailModal.svelte';
	import AdminStatsPanel from '$lib/components/AdminStatsPanel.svelte';
	import AdminFeatureUsage from '$lib/components/AdminFeatureUsage.svelte';
	import AdminInsights from '$lib/components/AdminInsights.svelte';
	import type { EngagementLevel } from '$lib/server/dmModel';

	let { data, form } = $props();

	type Filter = 'all' | 'suspended' | 'stale' | 'no-combat' | 'dormant' | 'never-active';
	type EntityTab = 'dms' | 'players' | 'insights';
	let entityTab = $state<EntityTab>('dms');
	let search = $state('');
	let filter = $state<Filter>('all');
	let expanded = $state<Set<string>>(new Set());
	let expandedPlayers = $state<Set<string>>(new Set());
	let dismissedTempPassword = $state(false);
	let showEmailModal = $state(false);
	let showPlayerEmailModal = $state(false);
	let segmentEmailOpen = $state(false);
	// DM table selection (bulk suspend / restore / email) and the "most active first" sort toggle.
	let selected = $state<Set<string>>(new Set());
	// Click a column header to sort: first click = natural direction, second = reversed, third = back
	// to the default (server) order. Shared by the DM and player tables.
	type SortKey = 'name' | 'email' | 'status' | 'subscribed' | 'created' | 'lastActive' | 'usage';
	let sortKey = $state<SortKey | null>(null);
	let sortDir = $state<'asc' | 'desc'>('asc');
	const NATURAL_DESC: SortKey[] = ['created', 'lastActive', 'usage'];
	function toggleSort(key: SortKey) {
		if (sortKey !== key) {
			sortKey = key;
			sortDir = NATURAL_DESC.includes(key) ? 'desc' : 'asc';
		} else if (sortDir === (NATURAL_DESC.includes(key) ? 'desc' : 'asc')) {
			sortDir = sortDir === 'asc' ? 'desc' : 'asc';
		} else {
			sortKey = null;
		}
	}
	const ariaSort = (key: SortKey) =>
		sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
	function sortRows<T>(rows: T[], value: (row: T, key: SortKey) => string | number): T[] {
		if (!sortKey) return rows;
		const key = sortKey;
		const dir = sortDir === 'asc' ? 1 : -1;
		return [...rows].sort((a, b) => {
			const va = value(a, key);
			const vb = value(b, key);
			const cmp =
				typeof va === 'string' && typeof vb === 'string'
					? va.localeCompare(vb, undefined, { sensitivity: 'base' })
					: Number(va) - Number(vb);
			return cmp * dir;
		});
	}
	const timeOf = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);

	function setTab(tab: EntityTab) {
		entityTab = tab;
		// Segment filters only exist on the DMs tab.
		if (tab !== 'dms' && !['all', 'suspended', 'stale'].includes(filter)) filter = 'all';
	}

	function toggleSelected(sessionId: string) {
		const next = new Set(selected);
		if (next.has(sessionId)) next.delete(sessionId);
		else next.add(sessionId);
		selected = next;
	}

	const LEVEL_LABELS: Record<EngagementLevel, string> = {
		power: 'Power user',
		casual: 'Casual',
		dormant: 'Dormant',
		none: 'No activity'
	};
	const LEVEL_CLASSES: Record<EngagementLevel, string> = {
		power: 'border-amber-700/60 bg-amber-900/30 text-amber-300',
		casual: 'border-blue-800 bg-blue-950/40 text-blue-300',
		dormant: 'border-gray-700 bg-gray-800/60 text-gray-400',
		none: 'border-gray-800 bg-gray-900 text-gray-600'
	};
	const engagementOf = (sessionId: string) => data.engagement.perDm[sessionId];
	// The usage log only records a handful of explicit feature uses, while "Last Active" is bumped
	// by any authenticated request. A DM with recent Last Active but nothing logged in 30d is
	// still using the app (e.g. running combat, tweaking HP), so they are not dormant.
	const RECENT_MS = 30 * 86400 * 1000;
	const isRecentlyActive = (sessionId: string): boolean => {
		const dm = data.dms.find((d) => d.sessionId === sessionId);
		return !!dm?.lastActiveAt && Date.now() - new Date(dm.lastActiveAt).getTime() < RECENT_MS;
	};
	const levelOf = (sessionId: string): EngagementLevel => {
		const level = engagementOf(sessionId)?.level ?? 'none';
		return level === 'dormant' && isRecentlyActive(sessionId) ? 'casual' : level;
	};
	let dmEmailTarget = $state<{ sessionId: string; name: string; email: string } | null>(null);
	let playerEmailTarget = $state<{ sessionId: string; name: string; email: string } | null>(null);

	// Who a broadcast would actually reach: has an email, hasn't unsubscribed, isn't the sender.
	let emailRecipientCount = $derived(
		data.dms.filter((dm) => dm.email && !dm.emailOptOut && dm.sessionId !== data.realSessionId)
			.length
	);
	let playerEmailRecipientCount = $derived(
		data.players.filter((p) => p.email && !p.emailOptOut).length
	);

	const STALE_MS = 1000 * 60 * 60 * 24 * 90; // 90 days

	function formatDate(d: string | Date | null): string {
		if (!d) return 'Never';
		return new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	}

	const activityLabels: Record<string, string> = ACTIVITY_LABELS;

	type UsageEntry = { feature: ActivityFeature; detail?: string; at: string };
	let usage = $state<Record<string, { loading: boolean; error?: string; entries: UsageEntry[] }>>(
		{}
	);

	async function loadUsage(sessionId: string) {
		usage[sessionId] = { loading: true, entries: [] };
		try {
			const res = await fetch(`/admin/activity/${sessionId}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			usage[sessionId] = { loading: false, entries: await res.json() };
		} catch {
			usage[sessionId] = { loading: false, entries: [], error: 'Could not load usage log.' };
		}
	}

	function toggleExpand(sessionId: string) {
		const next = new Set(expanded);
		if (next.has(sessionId)) next.delete(sessionId);
		else {
			next.add(sessionId);
			loadUsage(sessionId); // refetch on every open so the log is current
		}
		expanded = next;
	}

	function toggleExpandPlayer(sessionId: string) {
		const next = new Set(expandedPlayers);
		if (next.has(sessionId)) next.delete(sessionId);
		else next.add(sessionId);
		expandedPlayers = next;
	}

	function confirmBulk(message: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (!confirm(message)) cancel();
		};
	}

	function confirmDelete(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Permanently delete ${name}'s account? This removes all of their game sessions, combat history, custom monsters, and encounters. This cannot be undone.`
				)
			) {
				cancel();
			}
		};
	}

	function confirmSuspend(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Suspend ${name}? They won't be able to log in or reach their dashboard until you restore them.`
				)
			)
				cancel();
		};
	}

	function confirmResetPassword(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Generate a new password for ${name}? Their current password will stop working immediately.`
				)
			)
				cancel();
		};
	}

	function confirmPromote(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Make ${name} an admin? They'll get full access to this panel — impersonating, suspending, and deleting any account.`
				)
			)
				cancel();
		};
	}

	function confirmDemote(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (!confirm(`Remove admin access from ${name}?`)) cancel();
		};
	}

	function confirmDeletePlayer(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Permanently delete ${name}'s player account? This removes their joined-session history and notes. This cannot be undone.`
				)
			) {
				cancel();
			}
		};
	}

	function confirmSuspendPlayer(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (!confirm(`Suspend ${name}? They won't be able to log in until you restore them.`))
				cancel();
		};
	}

	function confirmResetPlayerPassword(name: string) {
		return ({ cancel }: { cancel: () => void }) => {
			if (
				!confirm(
					`Generate a new password for ${name}? Their current password will stop working immediately.`
				)
			)
				cancel();
		};
	}

	const actionLabels: Record<AdminAuditAction, string> = {
		'impersonate-start': 'Started impersonating',
		'impersonate-stop': 'Stopped impersonating',
		suspend: 'Suspended account',
		unsuspend: 'Restored account',
		'promote-admin': 'Granted admin access',
		'demote-admin': 'Revoked admin access',
		'password-reset': 'Reset password',
		'export-data': 'Exported data',
		'delete-account': 'Deleted account',
		'email-broadcast': 'Sent broadcast email',
		'email-dm': 'Sent direct email',
		'unsubscribe-dm': 'Unsubscribed from admin emails',
		'resubscribe-dm': 'Resubscribed to admin emails',
		'suspend-player': 'Suspended account',
		'unsuspend-player': 'Restored account',
		'password-reset-player': 'Reset password',
		'delete-player': 'Deleted account',
		'email-player': 'Sent direct email',
		'email-player-broadcast': 'Sent broadcast email',
		'unsubscribe-player': 'Unsubscribed from admin emails',
		'resubscribe-player': 'Resubscribed to admin emails',
		'update-note': 'Updated admin note',
		'email-bulk': 'Sent email (selected DMs)',
		'bulk-suspend': 'Suspended account (bulk)',
		'bulk-unsuspend': 'Restored account (bulk)'
	};

	let auditByEmail = $derived.by(() => {
		const map = new Map<string, typeof data.auditLog>();
		for (const entry of data.auditLog) {
			const list = map.get(entry.targetEmail) ?? [];
			list.push(entry);
			map.set(entry.targetEmail, list);
		}
		return map;
	});

	let filteredDms = $derived(
		sortRows(data.dms, (dm, key) => {
			switch (key) {
				case 'name':
					return `${dm.firstName} ${dm.lastName}`;
				case 'email':
					return dm.email ?? '';
				case 'status':
					return dm.suspended ? 1 : 0;
				case 'subscribed':
					return dm.emailOptOut ? 0 : 1;
				case 'created':
					return timeOf(dm.createdAt);
				case 'lastActive':
					return timeOf(dm.lastActiveAt);
				case 'usage':
					return engagementOf(dm.sessionId)?.actions30 ?? 0;
			}
		}).filter((dm) => {
			if (filter === 'suspended' && !dm.suspended) return false;
			const eng = engagementOf(dm.sessionId);
			if (filter === 'never-active' && eng) return false;
			if (filter === 'dormant' && ((eng?.actions30 ?? 0) > 0 || isRecentlyActive(dm.sessionId)))
				return false;
			if (filter === 'no-combat' && eng?.features['combat-started']) return false;
			if (filter === 'stale') {
				const last = new Date(dm.lastActiveAt ?? dm.createdAt).getTime();
				if (Date.now() - last < STALE_MS) return false;
			}
			const q = search.trim().toLowerCase();
			if (q) {
				const hay = `${dm.firstName} ${dm.lastName} ${dm.email}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		})
	);

	let filteredPlayers = $derived(
		sortRows(data.players, (p, key) => {
			switch (key) {
				case 'name':
					return p.displayName ?? '';
				case 'email':
					return p.email ?? '';
				case 'status':
					return p.suspended ? 1 : 0;
				case 'subscribed':
					return p.emailOptOut ? 0 : 1;
				case 'created':
					return timeOf(p.createdAt);
				case 'lastActive':
					return timeOf(p.lastActiveAt);
				default:
					return 0;
			}
		}).filter((p) => {
			if (filter === 'suspended' && !p.suspended) return false;
			if (filter === 'stale') {
				const last = new Date(p.lastActiveAt ?? p.createdAt).getTime();
				if (Date.now() - last < STALE_MS) return false;
			}
			const q = search.trim().toLowerCase();
			if (q) {
				const hay = `${p.displayName} ${p.email ?? ''}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		})
	);

	// Selected DMs, in table order, for the bulk bar and the segment email modal. Never the admin.
	let selectedDms = $derived(
		data.dms.filter((dm) => selected.has(dm.sessionId) && dm.sessionId !== data.realSessionId)
	);
	let allVisibleSelected = $derived(
		filteredDms.filter((dm) => dm.sessionId !== data.realSessionId).length > 0 &&
			filteredDms
				.filter((dm) => dm.sessionId !== data.realSessionId)
				.every((dm) => selected.has(dm.sessionId))
	);
	function toggleSelectAllVisible() {
		const ids = filteredDms
			.filter((dm) => dm.sessionId !== data.realSessionId)
			.map((dm) => dm.sessionId);
		selected = allVisibleSelected ? new Set() : new Set(ids);
	}

	// A bulk action finished — drop the selection so a stale one can't be re-submitted.
	$effect(() => {
		if (form && 'bulkDone' in form) selected = new Set();
	});

	// New temp password just came back from the resetPassword action — surface it and reset the
	// dismiss state so a second reset (for the same or a different DM) shows its own banner.
	$effect(() => {
		if (form && 'tempPassword' in form) dismissedTempPassword = false;
	});
</script>

<svelte:head>
	<title>Admin — Initiative Tracker</title>
	<meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div
	id="main-content"
	role="main"
	tabindex="-1"
	class="min-h-screen bg-gray-950 px-4 py-8 text-gray-200 sm:px-8"
>
	<div class="w-full">
		<header class="mb-6 flex flex-wrap items-center justify-between gap-3">
			<div>
				<h1 class="text-xl font-bold tracking-widest text-amber-400 uppercase">
					<i class="fa-duotone fa-light fa-swords" aria-hidden="true"></i> System Admin
				</h1>
				<p class="mt-1 text-sm text-gray-500">
					Logged in as {data.dmFirstName} ·
					{#if entityTab === 'dms'}
						every DM account that has accessed this system.
					{:else if entityTab === 'players'}
						every player account that has logged in.
					{:else}
						how DMs are using the app, and how the system is doing.
					{/if}
				</p>
			</div>
			<div class="flex items-center gap-2">
				<span
					class="rounded border border-gray-800 bg-gray-900 px-2.5 py-1.5 text-xs text-gray-400"
					title="Times the d20 on the homepage has been rolled"
				>
					<i class="fa-duotone fa-light fa-dice-d20 text-amber-400" aria-hidden="true"></i>
					<span class="font-semibold text-gray-200 tabular-nums"
						>{data.d20Rolls.toLocaleString()}</span
					> homepage rolls
				</span>
				<span
					class="rounded border border-gray-800 bg-gray-900 px-2.5 py-1.5 text-xs text-gray-400"
					title="DMs who have opened the Mini Adventure easter egg (dashboard clock) — {data.miniAdventure.opens.toLocaleString()} opens in total"
				>
					<i class="fa-duotone fa-light fa-dungeon text-amber-400" aria-hidden="true"></i>
					<span class="font-semibold text-gray-200 tabular-nums"
						>{data.miniAdventure.dms.toLocaleString()}</span
					>
					{data.miniAdventure.dms === 1 ? 'DM' : 'DMs'} found the adventure
				</span>
				{#if entityTab === 'dms'}
					<button
						onclick={() => (showEmailModal = true)}
						class="rounded border border-gray-700 bg-gray-800 px-3 py-1.5 text-sm text-gray-300 transition hover:border-amber-600 hover:text-amber-300"
					>
						<i class="fa-duotone fa-light fa-envelope" aria-hidden="true"></i> Email DMs
					</button>
				{:else if entityTab === 'players'}
					<button
						onclick={() => (showPlayerEmailModal = true)}
						class="rounded border border-gray-700 bg-gray-800 px-3 py-1.5 text-sm text-gray-300 transition hover:border-amber-600 hover:text-amber-300"
					>
						<i class="fa-duotone fa-light fa-envelope" aria-hidden="true"></i> Email Players
					</button>
				{/if}
				<a
					href="/dashboard"
					class="rounded border border-gray-700 bg-gray-800 px-3 py-1.5 text-sm text-gray-300 transition hover:border-amber-600 hover:text-amber-300"
				>
					My dashboard
				</a>
			</div>
		</header>

		<AdminStatsPanel dms={data.dms} players={data.players} auditLog={data.auditLog} />
		<AdminFeatureUsage />

		<!-- DMs / Players tab switcher -->
		<div class="mb-4 flex w-fit rounded border border-gray-700 bg-gray-900 text-sm">
			<button
				onclick={() => setTab('dms')}
				class="px-4 py-1.5 transition {entityTab === 'dms'
					? 'bg-amber-900/40 text-amber-300'
					: 'text-gray-400 hover:text-gray-200'}"
			>
				<i class="fa-duotone fa-light fa-swords" aria-hidden="true"></i> DMs ({data.dms.length})
			</button>
			<button
				onclick={() => setTab('players')}
				class="px-4 py-1.5 transition {entityTab === 'players'
					? 'bg-amber-900/40 text-amber-300'
					: 'text-gray-400 hover:text-gray-200'}"
			>
				<i class="fa-duotone fa-light fa-users" aria-hidden="true"></i> Players ({data.players
					.length})
			</button>
			<button
				onclick={() => setTab('insights')}
				class="px-4 py-1.5 transition {entityTab === 'insights'
					? 'bg-amber-900/40 text-amber-300'
					: 'text-gray-400 hover:text-gray-200'}"
			>
				<i class="fa-duotone fa-light fa-chart-line" aria-hidden="true"></i> Insights
			</button>
		</div>

		{#if segmentEmailOpen}
			<AdminEmailModal
				audience="dm"
				recipientCount={selectedDms.length}
				sentEmails={data.sentEmails}
				recipients={selectedDms.map((d) => ({
					sessionId: d.sessionId,
					name: `${d.firstName} ${d.lastName}`,
					email: d.email
				}))}
				onclose={() => (segmentEmailOpen = false)}
			/>
		{/if}

		{#if showEmailModal}
			<AdminEmailModal
				audience="dm"
				recipientCount={emailRecipientCount}
				sentEmails={data.sentEmails}
				onclose={() => (showEmailModal = false)}
			/>
		{/if}

		{#if showPlayerEmailModal}
			<AdminEmailModal
				audience="player"
				recipientCount={playerEmailRecipientCount}
				sentEmails={data.playerSentEmails}
				onclose={() => (showPlayerEmailModal = false)}
			/>
		{/if}

		{#if dmEmailTarget}
			<AdminEmailModal
				audience="dm"
				recipientCount={1}
				sentEmails={data.sentEmails}
				target={dmEmailTarget}
				onclose={() => (dmEmailTarget = null)}
			/>
		{/if}

		{#if playerEmailTarget}
			<AdminEmailModal
				audience="player"
				recipientCount={1}
				sentEmails={data.playerSentEmails}
				target={playerEmailTarget}
				onclose={() => (playerEmailTarget = null)}
			/>
		{/if}

		{#if form?.tempPassword && !dismissedTempPassword}
			<div class="mb-4 rounded border border-amber-700 bg-amber-950/40 px-4 py-3 text-sm">
				<div class="flex items-start justify-between gap-3">
					<div>
						<p class="font-semibold text-amber-300">
							New password for {form.tempPasswordFor}
						</p>
						<p class="mt-1 text-gray-400">
							Shown once — copy it and share with them out of band now. It will not be shown again.
						</p>
						<code class="mt-2 inline-block rounded bg-black/40 px-2 py-1 font-mono text-amber-200">
							{form.tempPassword}
						</code>
					</div>
					<button
						onclick={() => (dismissedTempPassword = true)}
						class="shrink-0 rounded p-1 text-gray-500 transition hover:text-gray-300"
						aria-label="Dismiss"
					>
						<i class="fa-duotone fa-light fa-xmark" aria-hidden="true"></i>
					</button>
				</div>
			</div>
		{/if}

		{#if form?.error}
			<p class="mb-4 rounded border border-red-800 bg-red-950/50 px-3 py-2 text-sm text-red-300">
				{form.error}
			</p>
		{/if}

		<!-- Search + filter -->
		{#if entityTab !== 'insights'}
			<div class="mb-4 flex flex-wrap items-center gap-2">
				<input
					aria-label="Search name or email"
					type="text"
					bind:value={search}
					placeholder="Search name or email…"
					class="w-64 rounded border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-200 placeholder:text-gray-600 focus:border-amber-600 focus:outline-none"
				/>
				<div class="flex rounded border border-gray-700 bg-gray-900 text-sm">
					{#each entityTab === 'dms' ? [['all', 'All'], ['suspended', 'Suspended'], ['stale', 'Stale (90d+)'], ['dormant', 'No use in 30d'], ['never-active', 'Never active'], ['no-combat', 'Never started combat']] : [['all', 'All'], ['suspended', 'Suspended'], ['stale', 'Stale (90d+)']] as [value, label] (value)}
						<button
							onclick={() => (filter = value as Filter)}
							class="px-3 py-1.5 transition {filter === value
								? 'bg-amber-900/40 text-amber-300'
								: 'text-gray-400 hover:text-gray-200'}"
						>
							{label}
						</button>
					{/each}
				</div>
				<span class="text-xs text-gray-600"
					>{entityTab === 'dms'
						? `${filteredDms.length} of ${data.dms.length}`
						: `${filteredPlayers.length} of ${data.players.length}`}</span
				>
			</div>
		{/if}

		{#if entityTab === 'dms' && selectedDms.length > 0}
			<div
				class="mb-3 flex flex-wrap items-center gap-2 rounded border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm"
			>
				<span class="font-semibold text-amber-300">{selectedDms.length} selected</span>
				<button
					onclick={() => (segmentEmailOpen = true)}
					class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-xs text-gray-200 transition hover:border-amber-500 hover:text-amber-300"
				>
					Email selected
				</button>
				<form
					method="POST"
					action="?/bulkSuspend"
					use:enhance={confirmBulk(
						`Suspend ${selectedDms.length} account(s)? They won't be able to log in until restored.`
					)}
				>
					{#each selectedDms as dm (dm.sessionId)}<input
							type="hidden"
							name="sessionId"
							value={dm.sessionId}
						/>{/each}
					<button
						type="submit"
						class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-xs text-gray-200 transition hover:border-gray-500"
					>
						Suspend selected
					</button>
				</form>
				<form
					method="POST"
					action="?/bulkUnsuspend"
					use:enhance={confirmBulk(`Restore ${selectedDms.length} account(s)?`)}
				>
					{#each selectedDms as dm (dm.sessionId)}<input
							type="hidden"
							name="sessionId"
							value={dm.sessionId}
						/>{/each}
					<button
						type="submit"
						class="rounded border border-green-800/60 bg-green-950/20 px-2.5 py-1 text-xs text-green-300 transition hover:border-green-600"
					>
						Restore selected
					</button>
				</form>
				<button
					onclick={() => (selected = new Set())}
					class="ml-auto text-xs text-gray-500 transition hover:text-gray-300"
				>
					Clear
				</button>
			</div>
		{/if}

		{#if form && 'bulkDone' in form}
			<p
				class="mb-3 rounded border border-green-800 bg-green-950/30 px-3 py-2 text-sm text-green-300"
			>
				{form.bulkDone} account{form.bulkDone === 1 ? '' : 's'}
				{form.bulkAction}.
			</p>
		{/if}

		{#snippet sortHeader(key: SortKey, label: string)}
			<button
				type="button"
				onclick={() => toggleSort(key)}
				title="Sort by {label.toLowerCase()}"
				class="inline-flex items-center gap-1 uppercase transition hover:text-amber-400 {sortKey ===
				key
					? 'text-amber-300'
					: ''}"
			>
				{label}{sortKey === key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
			</button>
		{/snippet}

		{#if entityTab === 'dms'}
			<div class="overflow-x-auto rounded-lg border border-gray-800">
				<table class="w-full min-w-[1180px] border-collapse text-sm">
					<thead>
						<tr
							class="border-b border-gray-800 bg-gray-900 text-left text-xs tracking-wider text-gray-500 uppercase"
						>
							<th class="px-4 py-3 font-medium">
								<input
									type="checkbox"
									aria-label="Select all visible DMs"
									checked={allVisibleSelected}
									onchange={toggleSelectAllVisible}
									class="h-4 w-4 cursor-pointer accent-amber-500"
								/>
							</th>
							<th class="px-4 py-3 font-medium"></th>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('name')}
								>{@render sortHeader('name', 'Name')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('email')}
								>{@render sortHeader('email', 'Email')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('status')}
								>{@render sortHeader('status', 'Status')}</th
							>
							<th class="px-4 py-3 text-center font-medium" aria-sort={ariaSort('subscribed')}
								>{@render sortHeader('subscribed', 'Subscribed')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('created')}
								>{@render sortHeader('created', 'Signed up')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('lastActive')}
								>{@render sortHeader('lastActive', 'Last active')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('usage')}
								>{@render sortHeader('usage', 'Usage (30d)')}</th
							>
							<th class="px-4 py-3 font-medium"></th>
						</tr>
					</thead>
					<tbody>
						{#each filteredDms as dm (dm.sessionId)}
							{@const isSelf = dm.sessionId === data.realSessionId}
							{@const isExpanded = expanded.has(dm.sessionId)}
							{@const auditEntries = auditByEmail.get(dm.email) ?? []}
							<tr class="border-b border-gray-800/60 bg-gray-900/40 hover:bg-gray-900">
								<td class="px-4 py-3">
									{#if !isSelf}
										<input
											type="checkbox"
											aria-label="Select {dm.firstName} {dm.lastName}"
											checked={selected.has(dm.sessionId)}
											onchange={() => toggleSelected(dm.sessionId)}
											class="h-4 w-4 cursor-pointer accent-amber-500"
										/>
									{/if}
								</td>
								<td class="px-4 py-3">
									<button
										onclick={() => toggleExpand(dm.sessionId)}
										class="rounded p-1 text-gray-500 transition hover:text-amber-400"
										title={isExpanded ? 'Hide details' : 'Show details'}
										aria-expanded={isExpanded}
									>
										<i
											class="fa-duotone fa-light fa-chevron-right text-sm transition-transform {isExpanded
												? 'rotate-90'
												: ''}"
											aria-hidden="true"
										></i>
									</button>
								</td>
								<td class="px-4 py-3 font-semibold text-gray-100">
									<div>
										{dm.firstName}
										{dm.lastName}
										{#if isSelf}<span class="ml-1 text-xs font-normal text-gray-600">(you)</span
											>{/if}
									</div>
									{#if dm.isAdmin}
										<span
											class="mt-1 inline-block rounded border border-amber-700/60 bg-amber-900/30 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide whitespace-nowrap text-amber-300 uppercase"
											title={dm.isRootAdmin ? 'Root admin' : 'Promoted admin'}
										>
											{#if dm.isRootAdmin}<i class="fa-duotone fa-light fa-star" aria-hidden="true"
												></i> Root Admin{:else}Admin{/if}
										</span>
									{/if}
								</td>
								<td class="px-4 py-3 text-gray-400">{dm.email}</td>
								<td class="px-4 py-3">
									{#if dm.suspended}
										<span
											class="rounded border border-red-800 bg-red-950/40 px-2 py-0.5 text-xs text-red-400"
											>Suspended</span
										>
									{:else}
										<span
											class="rounded border border-green-800 bg-green-950/40 px-2 py-0.5 text-xs text-green-400"
											>Active</span
										>
									{/if}
								</td>
								<td class="px-4 py-3 text-center">
									<form method="POST" action="?/setEmailSubscription" use:enhance>
										<input type="hidden" name="sessionId" value={dm.sessionId} />
										<label
											class="inline-flex cursor-pointer items-center justify-center"
											title={dm.emailOptOut
												? 'Unsubscribed from admin broadcast emails — click to resubscribe'
												: 'Subscribed to admin broadcast emails — click to unsubscribe'}
										>
											<input
												type="checkbox"
												name="subscribed"
												value="true"
												checked={!dm.emailOptOut}
												onchange={(e) => e.currentTarget.form?.requestSubmit()}
												class="h-5 w-5 cursor-pointer accent-amber-500"
											/>
										</label>
									</form>
								</td>
								<td class="px-4 py-3 text-gray-500">{formatDate(dm.createdAt)}</td>
								<td class="px-4 py-3 text-gray-500">{formatDate(dm.lastActiveAt)}</td>
								<td class="px-4 py-3">
									<span
										class="rounded border px-2 py-0.5 text-xs whitespace-nowrap {LEVEL_CLASSES[
											levelOf(dm.sessionId)
										]}">{LEVEL_LABELS[levelOf(dm.sessionId)]}</span
									>
									{#if engagementOf(dm.sessionId)}
										<span class="ml-1 text-xs text-gray-500 tabular-nums"
											>{engagementOf(dm.sessionId).actions30}</span
										>
									{/if}
									{#if dm.adminNote}
										<i
											class="fa-duotone fa-light fa-note-sticky ml-1 text-xs text-amber-400"
											title="Has an admin note"
											aria-label="Has an admin note"
										></i>
									{/if}
								</td>
								<td class="px-4 py-3 text-right">
									{#if !isSelf}
										<div class="flex justify-end gap-2">
											<form method="POST" action="?/impersonate" use:enhance>
												<input type="hidden" name="sessionId" value={dm.sessionId} />
												<button
													type="submit"
													class="rounded border border-amber-700/60 bg-amber-900/20 px-3 py-1 text-xs font-semibold text-amber-300 transition hover:border-amber-500 hover:bg-amber-900/40"
												>
													Dashboard
												</button>
											</form>
											{#if dm.suspended}
												<form method="POST" action="?/unsuspend" use:enhance>
													<input type="hidden" name="sessionId" value={dm.sessionId} />
													<button
														type="submit"
														class="rounded border border-green-800/60 bg-green-950/20 px-3 py-1 text-xs font-semibold text-green-300 transition hover:border-green-600 hover:bg-green-900/40"
													>
														Restore
													</button>
												</form>
											{:else}
												<form
													method="POST"
													action="?/suspend"
													use:enhance={confirmSuspend(`${dm.firstName} ${dm.lastName}`)}
												>
													<input type="hidden" name="sessionId" value={dm.sessionId} />
													<button
														type="submit"
														class="rounded border border-gray-600 bg-gray-800/60 px-3 py-1 text-xs font-semibold text-gray-300 transition hover:border-gray-500 hover:bg-gray-800"
													>
														Suspend
													</button>
												</form>
											{/if}
											<form
												method="POST"
												action="?/delete"
												use:enhance={confirmDelete(`${dm.firstName} ${dm.lastName}`)}
											>
												<input type="hidden" name="sessionId" value={dm.sessionId} />
												<button
													type="submit"
													class="rounded border border-red-800/60 bg-red-950/20 px-3 py-1 text-xs font-semibold text-red-300 transition hover:border-red-600 hover:bg-red-900/40"
												>
													Delete
												</button>
											</form>
										</div>
									{/if}
								</td>
							</tr>
							{#if isExpanded}
								<tr class="border-b border-gray-800/60 bg-black/20">
									<td colspan="10" class="px-6 py-4">
										<div class="flex flex-wrap gap-6">
											<!-- Usage stats -->
											<div>
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Usage
												</p>
												<div class="flex flex-wrap gap-1.5 text-xs">
													{#each engagementOf(dm.sessionId)?.top ?? [] as t (t.feature)}
														<span
															class="rounded border border-blue-900 bg-blue-950/40 px-2 py-1 text-blue-300"
															title="Most-used feature"
															>{ACTIVITY_LABELS[t.feature]} ×{t.count}</span
														>
													{/each}
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{dm.gameSessionCount} session{dm.gameSessionCount === 1
															? ''
															: 's'}</span
													>
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{dm.customMonsterCount} custom monster{dm.customMonsterCount === 1
															? ''
															: 's'}</span
													>
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{dm.encounterCount} saved encounter{dm.encounterCount === 1
															? ''
															: 's'}</span
													>
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{dm.combatHistoryCount} combat record{dm.combatHistoryCount === 1
															? ''
															: 's'}</span
													>
												</div>
											</div>

											<!-- Support tools -->
											{#if !isSelf}
												<div>
													<p
														class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
													>
														Support tools
													</p>
													<div class="flex flex-wrap items-center gap-2 text-xs">
														{#if dm.activeSessionPublicId}
															<a
																href="/display/{dm.activeSessionPublicId}"
																target="_blank"
																rel="noopener noreferrer"
																class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-blue-500 hover:text-blue-300"
															>
																Inspect (read-only)
																<i
																	class="fa-duotone fa-light fa-arrow-up-right-from-square"
																	aria-hidden="true"
																></i>
															</a>
														{/if}
														{#if dm.email}
															<button
																onclick={() =>
																	(dmEmailTarget = {
																		sessionId: dm.sessionId,
																		name: `${dm.firstName} ${dm.lastName}`,
																		email: dm.email
																	})}
																class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-amber-500 hover:text-amber-300"
															>
																Email
															</button>
														{/if}
														<form
															method="POST"
															action="?/resetPassword"
															use:enhance={confirmResetPassword(`${dm.firstName} ${dm.lastName}`)}
														>
															<input type="hidden" name="sessionId" value={dm.sessionId} />
															<button
																type="submit"
																title={dm.hasPassword
																	? 'Generates a new password, shown once, for you to relay to them'
																	: 'This account currently uses OAuth only — this adds a password login option'}
																class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-amber-500 hover:text-amber-300"
															>
																Reset password
															</button>
														</form>
														<a
															href="/admin/export/{dm.sessionId}"
															class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-gray-500 hover:text-gray-100"
														>
															Export JSON v
														</a>
														{#if data.isRootAdmin && !dm.isRootAdmin}
															{#if dm.isAdmin}
																<form
																	method="POST"
																	action="?/demote"
																	use:enhance={confirmDemote(`${dm.firstName} ${dm.lastName}`)}
																>
																	<input type="hidden" name="sessionId" value={dm.sessionId} />
																	<button
																		type="submit"
																		class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-gray-500 hover:text-gray-100"
																	>
																		Remove admin
																	</button>
																</form>
															{:else}
																<form
																	method="POST"
																	action="?/promote"
																	use:enhance={confirmPromote(`${dm.firstName} ${dm.lastName}`)}
																>
																	<input type="hidden" name="sessionId" value={dm.sessionId} />
																	<button
																		type="submit"
																		class="rounded border border-amber-700/60 bg-amber-900/20 px-2.5 py-1 text-amber-300 transition hover:border-amber-500 hover:bg-amber-900/40"
																	>
																		Make admin
																	</button>
																</form>
															{/if}
														{/if}
													</div>
												</div>
											{/if}

											<!-- Admin note — private to admins, never shown to the DM -->
											<div class="w-full min-w-[280px] flex-1 basis-full">
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Admin note <span class="font-normal text-gray-600 normal-case"
														>· private</span
													>
												</p>
												<form method="POST" action="?/saveNote" use:enhance class="flex gap-2">
													<input type="hidden" name="sessionId" value={dm.sessionId} />
													<textarea
														name="note"
														rows="2"
														maxlength="1000"
														aria-label="Admin note for {dm.firstName} {dm.lastName}"
														placeholder="Support context, e.g. reported a sync bug — follow up…"
														class="min-w-0 flex-1 rounded border border-gray-700 bg-gray-900 px-2 py-1.5 text-xs text-gray-200 placeholder:text-gray-600 focus:border-amber-600 focus:outline-none"
														>{dm.adminNote}</textarea
													>
													<button
														type="submit"
														class="self-start rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-xs text-gray-300 transition hover:border-amber-500 hover:text-amber-300"
													>
														Save note
													</button>
												</form>
											</div>

											<!-- Usage log — what this DM has been doing in the app (loaded on demand) -->
											<div class="w-full min-w-[280px] flex-1 basis-full">
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Usage log
												</p>
												<a
													href="/admin/activity/export?sessionId={dm.sessionId}"
													class="mb-1.5 inline-block text-xs text-gray-500 transition hover:text-amber-300"
													>Export this DM's log (CSV)</a
												>
												{#if !usage[dm.sessionId] || usage[dm.sessionId].loading}
													<p class="text-xs text-gray-600">Loading…</p>
												{:else if usage[dm.sessionId].error}
													<p class="text-xs text-red-400">{usage[dm.sessionId].error}</p>
												{:else if usage[dm.sessionId].entries.length === 0}
													<p class="text-xs text-gray-600">No activity recorded yet.</p>
												{:else}
													<ul class="max-h-72 space-y-1 overflow-y-auto pr-2 text-xs text-gray-400">
														{#each usage[dm.sessionId].entries as entry, i (i)}
															<li class="flex flex-wrap gap-x-2">
																<span class="w-36 shrink-0 text-gray-600"
																	>{formatDate(entry.at)}</span
																>
																<span class="text-gray-300"
																	>{activityLabels[entry.feature] ?? entry.feature}</span
																>
																{#if entry.detail}<span class="text-gray-500">— {entry.detail}</span
																	>{/if}
															</li>
														{/each}
													</ul>
												{/if}
											</div>

											<!-- Activity log — this DM's slice of the admin audit trail -->
											<div class="min-w-[240px] flex-1">
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Admin actions
												</p>
												{#if auditEntries.length === 0}
													<p class="text-xs text-gray-600">
														No admin actions recorded for this account.
													</p>
												{:else}
													<ul class="space-y-1 text-xs text-gray-400">
														{#each auditEntries as entry, i (i)}
															<li>
																<span class="text-gray-300"
																	>{actionLabels[entry.action] ?? entry.action}</span
																>
																<span class="text-gray-600"
																	>by {entry.adminEmail} · {formatDate(entry.at)}</span
																>
															</li>
														{/each}
													</ul>
												{/if}
											</div>
										</div>
									</td>
								</tr>
							{/if}
						{/each}
					</tbody>
				</table>
			</div>

			{#if filteredDms.length === 0}
				<p class="mt-6 text-center text-gray-500">
					{data.dms.length === 0 ? 'No DM accounts yet.' : 'No accounts match your search/filter.'}
				</p>
			{/if}
		{:else if entityTab === 'players'}
			<div class="overflow-x-auto rounded-lg border border-gray-800">
				<table class="w-full min-w-[820px] border-collapse text-sm">
					<thead>
						<tr
							class="border-b border-gray-800 bg-gray-900 text-left text-xs tracking-wider text-gray-500 uppercase"
						>
							<th class="px-4 py-3 font-medium"></th>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('name')}
								>{@render sortHeader('name', 'Name')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('email')}
								>{@render sortHeader('email', 'Email')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('status')}
								>{@render sortHeader('status', 'Status')}</th
							>
							<th class="px-4 py-3 text-center font-medium" aria-sort={ariaSort('subscribed')}
								>{@render sortHeader('subscribed', 'Subscribed')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('created')}
								>{@render sortHeader('created', 'Signed up')}</th
							>
							<th class="px-4 py-3 font-medium" aria-sort={ariaSort('lastActive')}
								>{@render sortHeader('lastActive', 'Last active')}</th
							>
							<th class="px-4 py-3 font-medium"></th>
						</tr>
					</thead>
					<tbody>
						{#each filteredPlayers as p (p.sessionId)}
							{@const isExpanded = expandedPlayers.has(p.sessionId)}
							{@const auditEntries = p.email ? (auditByEmail.get(p.email) ?? []) : []}
							<tr class="border-b border-gray-800/60 bg-gray-900/40 hover:bg-gray-900">
								<td class="px-4 py-3">
									<button
										onclick={() => toggleExpandPlayer(p.sessionId)}
										class="rounded p-1 text-gray-500 transition hover:text-amber-400"
										title={isExpanded ? 'Hide details' : 'Show details'}
										aria-expanded={isExpanded}
									>
										<i
											class="fa-duotone fa-light fa-chevron-right text-sm transition-transform {isExpanded
												? 'rotate-90'
												: ''}"
											aria-hidden="true"
										></i>
									</button>
								</td>
								<td class="px-4 py-3 font-semibold text-gray-100">
									<div>{p.displayName}</div>
									{#if p.oauthProviders.length}
										<div class="mt-1 flex gap-1.5 text-[11px] text-gray-500">
											{#each p.oauthProviders as provider (provider)}
												<span
													><i class="fa-brands fa-{provider}" aria-hidden="true"></i>
													{provider}</span
												>
											{/each}
										</div>
									{/if}
								</td>
								<td class="px-4 py-3 text-gray-400">{p.email ?? '—'}</td>
								<td class="px-4 py-3">
									{#if p.suspended}
										<span
											class="rounded border border-red-800 bg-red-950/40 px-2 py-0.5 text-xs text-red-400"
											>Suspended</span
										>
									{:else}
										<span
											class="rounded border border-green-800 bg-green-950/40 px-2 py-0.5 text-xs text-green-400"
											>Active</span
										>
									{/if}
								</td>
								<td class="px-4 py-3 text-center">
									{#if p.email}
										<form method="POST" action="?/setPlayerEmailSubscription" use:enhance>
											<input type="hidden" name="sessionId" value={p.sessionId} />
											<label
												class="inline-flex cursor-pointer items-center justify-center"
												title={p.emailOptOut
													? 'Unsubscribed from admin broadcast emails — click to resubscribe'
													: 'Subscribed to admin broadcast emails — click to unsubscribe'}
											>
												<input
													type="checkbox"
													name="subscribed"
													value="true"
													checked={!p.emailOptOut}
													onchange={(e) => e.currentTarget.form?.requestSubmit()}
													class="h-5 w-5 cursor-pointer accent-amber-500"
												/>
											</label>
										</form>
									{/if}
								</td>
								<td class="px-4 py-3 text-gray-500">{formatDate(p.createdAt)}</td>
								<td class="px-4 py-3 text-gray-500">{formatDate(p.lastActiveAt)}</td>
								<td class="px-4 py-3 text-right">
									<div class="flex justify-end gap-2">
										{#if p.suspended}
											<form method="POST" action="?/unsuspendPlayer" use:enhance>
												<input type="hidden" name="sessionId" value={p.sessionId} />
												<button
													type="submit"
													class="rounded border border-green-800/60 bg-green-950/20 px-3 py-1 text-xs font-semibold text-green-300 transition hover:border-green-600 hover:bg-green-900/40"
												>
													Restore
												</button>
											</form>
										{:else}
											<form
												method="POST"
												action="?/suspendPlayer"
												use:enhance={confirmSuspendPlayer(p.displayName)}
											>
												<input type="hidden" name="sessionId" value={p.sessionId} />
												<button
													type="submit"
													class="rounded border border-gray-600 bg-gray-800/60 px-3 py-1 text-xs font-semibold text-gray-300 transition hover:border-gray-500 hover:bg-gray-800"
												>
													Suspend
												</button>
											</form>
										{/if}
										<form
											method="POST"
											action="?/deletePlayer"
											use:enhance={confirmDeletePlayer(p.displayName)}
										>
											<input type="hidden" name="sessionId" value={p.sessionId} />
											<button
												type="submit"
												class="rounded border border-red-800/60 bg-red-950/20 px-3 py-1 text-xs font-semibold text-red-300 transition hover:border-red-600 hover:bg-red-900/40"
											>
												Delete
											</button>
										</form>
									</div>
								</td>
							</tr>
							{#if isExpanded}
								<tr class="border-b border-gray-800/60 bg-black/20">
									<td colspan="8" class="px-6 py-4">
										<div class="flex flex-wrap gap-6">
											<!-- Usage stats -->
											<div>
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Usage
												</p>
												<div class="flex flex-wrap gap-1.5 text-xs">
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{p.joinedSessionCount} joined session{p.joinedSessionCount === 1
															? ''
															: 's'}</span
													>
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{p.noteCount} note{p.noteCount === 1 ? '' : 's'}</span
													>
													<span
														class="rounded border border-gray-700 bg-gray-800 px-2 py-1 text-gray-300"
														>{p.hasPassword ? 'Has password' : 'OAuth only'}</span
													>
												</div>
											</div>

											<!-- Support tools -->
											<div>
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Support tools
												</p>
												<div class="flex flex-wrap items-center gap-2 text-xs">
													{#if p.email}
														<button
															onclick={() =>
																(playerEmailTarget = {
																	sessionId: p.sessionId,
																	name: p.displayName,
																	email: p.email as string
																})}
															class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-amber-500 hover:text-amber-300"
														>
															Email
														</button>
													{/if}
													<form
														method="POST"
														action="?/resetPlayerPassword"
														use:enhance={confirmResetPlayerPassword(p.displayName)}
													>
														<input type="hidden" name="sessionId" value={p.sessionId} />
														<button
															type="submit"
															title={p.hasPassword
																? 'Generates a new password, shown once, for you to relay to them'
																: 'This account currently uses OAuth only — this adds a password login option'}
															class="rounded border border-gray-600 bg-gray-800 px-2.5 py-1 text-gray-300 transition hover:border-amber-500 hover:text-amber-300"
														>
															Reset password
														</button>
													</form>
												</div>
											</div>

											<!-- Activity log — this player's slice of the admin audit trail -->
											<div class="min-w-[240px] flex-1">
												<p
													class="mb-1.5 text-xs font-semibold tracking-wide text-gray-500 uppercase"
												>
													Admin actions
												</p>
												{#if auditEntries.length === 0}
													<p class="text-xs text-gray-600">
														No admin actions recorded for this account.
													</p>
												{:else}
													<ul class="space-y-1 text-xs text-gray-400">
														{#each auditEntries as entry, i (i)}
															<li>
																<span class="text-gray-300"
																	>{actionLabels[entry.action] ?? entry.action}</span
																>
																<span class="text-gray-600"
																	>by {entry.adminEmail} · {formatDate(entry.at)}</span
																>
															</li>
														{/each}
													</ul>
												{/if}
											</div>
										</div>
									</td>
								</tr>
							{/if}
						{/each}
					</tbody>
				</table>
			</div>

			{#if filteredPlayers.length === 0}
				<p class="mt-6 text-center text-gray-500">
					{data.players.length === 0
						? 'No player accounts yet.'
						: 'No accounts match your search/filter.'}
				</p>
			{/if}
		{:else}
			<AdminInsights dms={data.dms} engagement={data.engagement} />
		{/if}
	</div>
</div>
