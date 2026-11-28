// Server logic for /admin — system-wide list of every DM account (gated to a single owner
// email by hooks.server.ts, which also populates locals.isAdmin/dmEmail before this runs).
//
// Actions:
//   impersonate    — take full read/write control of a DM's dashboard (dm_impersonate cookie).
//   stop           — exit an active impersonation.
//   suspend/unsuspend — block/restore login + dashboard access without touching their data.
//   resetPassword  — generate a new password for a locked-out DM, shown once in the UI.
//   delete         — permanently remove a DM account and everything embedded in it.
//   setEmailSubscription — toggles a DM's admin-broadcast subscription (the checkbox in the table).
//   sendTestEmail  — sends the composed broadcast to dm@inittracker.com only, for previewing.
//   sendBroadcast  — sends the composed broadcast to every DM who hasn't unsubscribed.
//   sendEmail      — direct message to a single DM from their row's Support tools, bypassing
//                     their broadcast opt-out since it's a targeted contact, not marketing.
//   previewEmail   — renders the composer's Markdown to HTML without sending anything.
// All except stop/impersonate-cancel/sendTestEmail/previewEmail are logged to the adminAudit
// collection. sendTestEmail, sendBroadcast, and sendEmail all additionally log the subject/body
// Markdown to the separate `sentEmails` collection (see dmModel.ts logSentEmail/listSentEmails),
// which backs the composer's History tab — adminAudit only keeps a one-line summary, not the body.
//
// The Players tab mirrors all of this with its own action set (suspendPlayer, unsuspendPlayer,
// resetPlayerPassword, deletePlayer, setPlayerEmailSubscription, sendTestEmailPlayer,
// sendBroadcastPlayer, sendPlayerEmail). See playerModel.ts for the underlying model functions.
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import {
	listAllDMs,
	listAdminAudit,
	getDMBySessionId,
	deleteDM,
	suspendDM,
	unsuspendDM,
	setDMAdmin,
	resetDMPassword,
	logAdminAction,
	getOrCreateUnsubscribeToken,
	getEmailBlastRecipients,
	logSentEmail,
	listSentEmails,
	setEmailOptOut,
	getEngagementReport,
	setDMAdminNote,
	getDMsForEmail
} from '$lib/server/dmModel';
import {
	listAllPlayers,
	getPlayerBySessionId,
	suspendPlayer,
	unsuspendPlayer,
	adminResetPlayerPassword,
	deletePlayerAccount,
	getOrCreatePlayerUnsubscribeToken,
	getPlayerEmailBlastRecipients,
	setPlayerEmailOptOut
} from '$lib/server/playerModel';
import { authToGameSession, authToRuleset } from '$lib/server/sessionCache';
import { sessionStates, sessionClients } from '$lib/server/sseState';
import { sendMail, adminBroadcastEmail, appBaseUrl, isMailConfigured } from '$lib/server/mail';
import { getSiteCounter, getMiniAdventureStats } from '$lib/server/siteCounters';

const TEST_EMAIL_RECIPIENT = 'dm@inittracker.com';
const MAX_BULK_SELECTION = 200;

/** Repeated `sessionId` form fields from the DM table's selection, de-duplicated and capped. */
function selectedIds(data: FormData): string[] {
	const ids = data
		.getAll('sessionId')
		.map((v) => String(v).trim())
		.filter(Boolean);
	return [...new Set(ids)].slice(0, MAX_BULK_SELECTION);
}

export const load: PageServerLoad = async ({ locals }) => {
	const [
		dms,
		players,
		auditLog,
		sentEmails,
		playerSentEmails,
		engagement,
		d20Rolls,
		miniAdventure
	] = await Promise.all([
		listAllDMs(),
		listAllPlayers(),
		listAdminAudit(),
		listSentEmails(50, 'dm'),
		listSentEmails(50, 'player'),
		getEngagementReport(),
		getSiteCounter('homepageD20Rolls').catch(() => 0),
		getMiniAdventureStats().catch(() => ({ dms: 0, opens: 0 }))
	]);
	return {
		engagement,
		d20Rolls,
		miniAdventure,
		dmFirstName: locals.dmFirstName ?? '',
		realSessionId: locals.realSessionId,
		isRootAdmin: locals.isRootAdmin,
		dms,
		players,
		auditLog,
		sentEmails,
		playerSentEmails
	};
};

export const actions: Actions = {
	impersonate: async ({ request, cookies, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });
		if (targetSessionId === locals.realSessionId) {
			return fail(400, { error: "You're already logged in as yourself." });
		}

		const target = await getDMBySessionId(targetSessionId);
		if (!target) return fail(404, { error: 'DM account not found.' });

		cookies.set('dm_impersonate', targetSessionId, {
			path: '/',
			httpOnly: true,
			sameSite: 'strict',
			maxAge: 60 * 60 * 8, // 8 hours — a support session, not a persistent login
			secure: false // allow plain HTTP for local use, matches dm_auth
		});

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'impersonate-start',
			targetEmail: target.email,
			targetSessionId
		});

		redirect(303, '/dashboard');
	},

	stop: async ({ cookies, locals }) => {
		// This action's requests hit the '/admin' branch in hooks.server.ts (not '/dashboard'),
		// so locals.dmEmail here is always the real admin's own email, never the impersonated
		// target's — impersonation-specific locals (isImpersonating etc.) aren't populated for it.
		const impersonatedSessionId = cookies.get('dm_impersonate') ?? null;
		cookies.delete('dm_impersonate', { path: '/' });

		if (impersonatedSessionId && locals.dmEmail) {
			const target = await getDMBySessionId(impersonatedSessionId);
			if (target) {
				await logAdminAction({
					adminEmail: locals.dmEmail,
					action: 'impersonate-stop',
					targetEmail: target.email,
					targetSessionId: impersonatedSessionId
				});
			}
		}

		redirect(303, '/admin');
	},

	suspend: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });
		if (targetSessionId === locals.realSessionId) {
			return fail(400, { error: 'You cannot suspend your own account.' });
		}

		const result = await suspendDM(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'suspend',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { suspended: true };
	},

	unsuspend: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await unsuspendDM(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'unsuspend',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { unsuspended: true };
	},

	promote: async ({ request, locals }) => {
		// Only the root admin can hand out admin access — a promoted admin can't mint further ones.
		if (!locals.isRootAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await setDMAdmin(targetSessionId, true);
		if (!result.ok) return fail(400, { error: result.error ?? 'Could not grant admin access.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'promote-admin',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { promoted: true };
	},

	demote: async ({ request, locals }) => {
		if (!locals.isRootAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await setDMAdmin(targetSessionId, false);
		if (!result.ok) return fail(400, { error: result.error ?? 'Could not revoke admin access.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'demote-admin',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { demoted: true };
	},

	resetPassword: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await resetDMPassword(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'password-reset',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { tempPassword: result.tempPassword, tempPasswordFor: result.email };
	},

	delete: async ({ request, cookies, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });
		if (targetSessionId === locals.realSessionId) {
			return fail(400, { error: 'You cannot delete your own account.' });
		}

		const result = await deleteDM(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		// Evict the deleted account from every in-memory cache so nothing keeps serving or
		// accepting requests for it until the next server restart.
		authToGameSession.delete(targetSessionId);
		authToRuleset.delete(targetSessionId);
		for (const gameSessionId of result.gameSessionIds ?? []) {
			sessionStates.delete(gameSessionId);
			sessionClients.delete(gameSessionId);
		}

		// If the admin was mid-impersonation of the account they just deleted, exit that view.
		if (cookies.get('dm_impersonate') === targetSessionId) {
			cookies.delete('dm_impersonate', { path: '/' });
		}

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'delete-account',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { deleted: true };
	},

	setEmailSubscription: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });
		// Checkboxes only send their field when checked, so absence means "unsubscribed".
		const subscribed = data.get('subscribed') === 'true';

		const result = await setEmailOptOut(targetSessionId, !subscribed);
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: subscribed ? 'resubscribe-dm' : 'unsubscribe-dm',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { subscriptionUpdated: true };
	},

	sendTestEmail: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		// Uses the admin's own unsubscribe link so the test is a faithful preview — including a
		// link that actually works, rather than a dummy placeholder.
		const token = await getOrCreateUnsubscribeToken(locals.realSessionId);
		const { html, text } = adminBroadcastEmail(
			subject,
			body,
			`${appBaseUrl()}/unsubscribe/${token}`
		);
		const sent = await sendMail({
			to: TEST_EMAIL_RECIPIENT,
			subject: `[TEST] ${subject}`,
			html,
			text,
			tag: 'admin-test'
		});
		if (!sent) {
			return fail(502, {
				emailError: 'Postmark rejected the send — check the server logs for details.'
			});
		}

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: true,
			recipientCount: 1,
			failedCount: 0
		});

		return { testSent: true, loggedEmail };
	},

	sendBroadcast: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail || !locals.realSessionId) return fail(403);

		const data = await request.formData();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const recipients = await getEmailBlastRecipients(locals.realSessionId);
		const results = await Promise.allSettled(
			recipients.map(async (r) => {
				const token = await getOrCreateUnsubscribeToken(r.sessionId);
				const { html, text } = adminBroadcastEmail(
					subject,
					body,
					`${appBaseUrl()}/unsubscribe/${token}`
				);
				const sent = await sendMail({ to: r.email, subject, html, text, tag: 'admin-broadcast' });
				// sendMail never throws (see mail.ts) — a false result means Postmark rejected or
				// wasn't configured, so it has to be turned into a rejection here for
				// Promise.allSettled below to actually count it as a failure.
				if (!sent) throw new Error(`Failed to send to ${r.email}`);
			})
		);
		const sentCount = results.filter((r) => r.status === 'fulfilled').length;
		const failedCount = results.length - sentCount;

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'email-broadcast',
			targetEmail: `${sentCount} recipient${sentCount === 1 ? '' : 's'}`,
			targetSessionId: 'broadcast',
			detail: subject
		});

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: false,
			recipientCount: sentCount,
			failedCount
		});

		return { broadcastSent: sentCount, broadcastFailed: failedCount, loggedEmail };
	},

	// Direct message to a single DM — used by the row's Support tools "Email" action rather than
	// the broadcast composer. Bypasses emailOptOut: this is a targeted moderation/support contact,
	// not marketing, the same way a password reset isn't blocked by it either.
	sendEmail: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!targetSessionId || !subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const dm = await getDMBySessionId(targetSessionId);
		if (!dm?.email) return fail(404, { emailError: 'DM account not found.' });

		const token = await getOrCreateUnsubscribeToken(targetSessionId);
		const { html, text } = adminBroadcastEmail(
			subject,
			body,
			`${appBaseUrl()}/unsubscribe/${token}`
		);
		const sent = await sendMail({ to: dm.email, subject, html, text, tag: 'admin-direct' });
		if (!sent) {
			return fail(502, {
				emailError: 'Postmark rejected the send — check the server logs for details.'
			});
		}

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'email-dm',
			targetEmail: dm.email,
			targetSessionId,
			detail: subject
		});

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: false,
			recipientCount: 1,
			failedCount: 0,
			audience: 'dm-direct'
		});

		return { directSent: true, loggedEmail };
	},

	saveNote: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await setDMAdminNote(targetSessionId, (data.get('note') as string) ?? '');
		if (!result.ok) return fail(404, { error: result.error ?? 'DM account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'update-note',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { noteSaved: true };
	},

	// Bulk suspend/restore for the selection checkboxes in the DM table. Same rules as the
	// single-account actions: never touches the acting admin, and each account gets its own
	// audit entry so the per-account "Admin actions" log stays accurate.
	bulkSuspend: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);
		const ids = selectedIds(await request.formData()).filter((id) => id !== locals.realSessionId);
		if (ids.length === 0) return fail(400, { error: 'No accounts selected.' });

		let done = 0;
		for (const id of ids) {
			const result = await suspendDM(id);
			if (!result.ok) continue;
			done++;
			await logAdminAction({
				adminEmail: locals.dmEmail,
				action: 'bulk-suspend',
				targetEmail: result.email ?? 'unknown',
				targetSessionId: id
			});
		}
		return { bulkDone: done, bulkAction: 'suspended' };
	},

	bulkUnsuspend: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);
		const ids = selectedIds(await request.formData());
		if (ids.length === 0) return fail(400, { error: 'No accounts selected.' });

		let done = 0;
		for (const id of ids) {
			const result = await unsuspendDM(id);
			if (!result.ok) continue;
			done++;
			await logAdminAction({
				adminEmail: locals.dmEmail,
				action: 'bulk-unsuspend',
				targetEmail: result.email ?? 'unknown',
				targetSessionId: id
			});
		}
		return { bulkDone: done, bulkAction: 'restored' };
	},

	// Email to the DMs ticked in the table. Like a direct email, it ignores the broadcast opt-out:
	// the admin picked these people deliberately.
	sendSegmentEmail: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		const ids = selectedIds(data);
		if (!subject || !body || ids.length === 0) {
			return fail(400, { emailError: 'Subject, message body, and recipients are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const recipients = await getDMsForEmail(ids);
		const results = await Promise.allSettled(
			recipients.map(async (r) => {
				const token = await getOrCreateUnsubscribeToken(r.sessionId);
				const { html, text } = adminBroadcastEmail(
					subject,
					body,
					`${appBaseUrl()}/unsubscribe/${token}`
				);
				const sent = await sendMail({ to: r.email, subject, html, text, tag: 'admin-segment' });
				if (!sent) throw new Error(`Failed to send to ${r.email}`);
			})
		);
		const sentCount = results.filter((r) => r.status === 'fulfilled').length;
		const failedCount = results.length - sentCount;

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'email-bulk',
			targetEmail: `${sentCount} recipient${sentCount === 1 ? '' : 's'}`,
			targetSessionId: 'segment',
			detail: subject
		});

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: false,
			recipientCount: sentCount,
			failedCount,
			audience: 'dm'
		});

		return { broadcastSent: sentCount, broadcastFailed: failedCount, loggedEmail };
	},

	previewEmail: async ({ request, locals }) => {
		if (!locals.isAdmin) return fail(403);

		const data = await request.formData();
		const subject = ((data.get('subject') as string) ?? '').trim() || 'Subject';
		const body = (data.get('body') as string) ?? '';
		const accountLabel = data.get('audience') === 'player' ? 'Player' : 'Dungeon Master';

		// '#' unsubscribe link — this never sends anything, just renders the Markdown so the
		// composer can see formatting/images before using Test or Send.
		const { html } = adminBroadcastEmail(subject, body, '#', accountLabel);
		return { previewHtml: html };
	},

	// -------------------------------------------------------------------------
	// Player moderation — mirrors the DM actions above (suspend/unsuspend/resetPassword/delete/
	// setEmailSubscription), plus a direct single-recipient send. See playerModel.ts.
	// -------------------------------------------------------------------------

	suspendPlayer: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await suspendPlayer(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'Player account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'suspend-player',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { playerSuspended: true };
	},

	unsuspendPlayer: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await unsuspendPlayer(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'Player account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'unsuspend-player',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { playerUnsuspended: true };
	},

	resetPlayerPassword: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await adminResetPlayerPassword(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'Player account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'password-reset-player',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { tempPassword: result.tempPassword, tempPasswordFor: result.email };
	},

	deletePlayer: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });

		const result = await deletePlayerAccount(targetSessionId);
		if (!result.ok) return fail(404, { error: result.error ?? 'Player account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'delete-player',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { playerDeleted: true };
	},

	setPlayerEmailSubscription: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		if (!targetSessionId) return fail(400, { error: 'Missing session ID.' });
		const subscribed = data.get('subscribed') === 'true';

		const result = await setPlayerEmailOptOut(targetSessionId, !subscribed);
		if (!result.ok) return fail(404, { error: result.error ?? 'Player account not found.' });

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: subscribed ? 'resubscribe-player' : 'unsubscribe-player',
			targetEmail: result.email ?? 'unknown',
			targetSessionId
		});

		return { playerSubscriptionUpdated: true };
	},

	sendTestEmailPlayer: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.realSessionId || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const token = await getOrCreateUnsubscribeToken(locals.realSessionId);
		const { html, text } = adminBroadcastEmail(
			subject,
			body,
			`${appBaseUrl()}/unsubscribe/${token}`,
			'Player'
		);
		const sent = await sendMail({
			to: TEST_EMAIL_RECIPIENT,
			subject: `[TEST] ${subject}`,
			html,
			text,
			tag: 'admin-test-player'
		});
		if (!sent) {
			return fail(502, {
				emailError: 'Postmark rejected the send — check the server logs for details.'
			});
		}

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: true,
			recipientCount: 1,
			failedCount: 0,
			audience: 'player'
		});

		return { testSent: true, loggedEmail };
	},

	sendBroadcastPlayer: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const recipients = await getPlayerEmailBlastRecipients();
		const results = await Promise.allSettled(
			recipients.map(async (r) => {
				const token = await getOrCreatePlayerUnsubscribeToken(r.sessionId);
				const { html, text } = adminBroadcastEmail(
					subject,
					body,
					`${appBaseUrl()}/unsubscribe/${token}`,
					'Player'
				);
				const sent = await sendMail({
					to: r.email,
					subject,
					html,
					text,
					tag: 'admin-broadcast-player'
				});
				if (!sent) throw new Error(`Failed to send to ${r.email}`);
			})
		);
		const sentCount = results.filter((r) => r.status === 'fulfilled').length;
		const failedCount = results.length - sentCount;

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'email-player-broadcast',
			targetEmail: `${sentCount} recipient${sentCount === 1 ? '' : 's'}`,
			targetSessionId: 'broadcast',
			detail: subject
		});

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: false,
			recipientCount: sentCount,
			failedCount,
			audience: 'player'
		});

		return { broadcastSent: sentCount, broadcastFailed: failedCount, loggedEmail };
	},

	// Direct message to a single player — used by the row-level "Email" action rather than the
	// broadcast composer. Bypasses emailOptOut: this is a targeted moderation/support contact,
	// not marketing, the same way a password reset isn't blocked by it either.
	sendPlayerEmail: async ({ request, locals }) => {
		if (!locals.isAdmin || !locals.dmEmail) return fail(403);

		const data = await request.formData();
		const targetSessionId = (data.get('sessionId') as string)?.trim();
		const subject = (data.get('subject') as string)?.trim();
		const body = (data.get('body') as string)?.trim();
		if (!targetSessionId || !subject || !body) {
			return fail(400, { emailError: 'Subject and message body are required.' });
		}
		if (!isMailConfigured()) {
			return fail(502, {
				emailError: 'Postmark is not configured (missing POSTMARK_SERVER_TOKEN or EMAIL_FROM).'
			});
		}

		const player = await getPlayerBySessionId(targetSessionId);
		if (!player?.email) return fail(404, { emailError: 'Player account not found.' });

		const token = await getOrCreatePlayerUnsubscribeToken(targetSessionId);
		const { html, text } = adminBroadcastEmail(
			subject,
			body,
			`${appBaseUrl()}/unsubscribe/${token}`,
			'Player'
		);
		const sent = await sendMail({
			to: player.email,
			subject,
			html,
			text,
			tag: 'admin-direct-player'
		});
		if (!sent) {
			return fail(502, {
				emailError: 'Postmark rejected the send — check the server logs for details.'
			});
		}

		await logAdminAction({
			adminEmail: locals.dmEmail,
			action: 'email-player',
			targetEmail: player.email,
			targetSessionId,
			detail: subject
		});

		const loggedEmail = await logSentEmail({
			adminEmail: locals.dmEmail,
			subject,
			body,
			isTest: false,
			recipientCount: 1,
			failedCount: 0,
			audience: 'player-direct'
		});

		return { directSent: true, loggedEmail };
	}
};
