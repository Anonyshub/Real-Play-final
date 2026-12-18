'use strict';
// Server-side insufficient-player refund sweep. Runs independently of the
// admin app and player devices. All refund work is delegated to the repository
// engine so it stays transactional and idempotent.

const { COLL, effectiveStatus } = require('./db/repo');

const INTERVAL_MS = Math.max(30 * 1000, Number(process.env.REFUND_SWEEP_MS || 60 * 1000));
const IDP_GRACE_MS = 5 * 60 * 1000;

function isIdpReleased(t) {
  return !!(t && t.roomVisible && t.roomId && t.roomPassword);
}

function toMs(v) {
  if (v == null || v === '') return NaN;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v > 1e12 ? v : (v > 1e9 ? v * 1000 : NaN);
  if (typeof v === 'object') {
    if (typeof v.toDate === 'function') { const d = v.toDate(); return d instanceof Date ? d.getTime() : NaN; }
    if (typeof v._seconds === 'number') return (v._seconds * 1000) + Math.floor(Number(v._nanoseconds || 0) / 1e6);
    if (typeof v.seconds === 'number') return (v.seconds * 1000) + Math.floor(Number(v.nanoseconds || 0) / 1e6);
  }
  const ms = new Date(v).getTime();
  return isNaN(ms) ? NaN : ms;
}

async function runRefundSweep(repo, now = new Date(), opts = {}) {
  const at = new Date(now);
  const summary = { at: at.toISOString(), checked: 0, cancelled: [], refunded: 0, idpCancelled: [], errors: [] };
  const rows = await repo.db.query(COLL.tournaments, {
    where: [{ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] }],
    orderBy: [{ field: 'startTime', dir: 'asc' }],
    limit: 500,
  });

  for (const t of rows) {
    summary.checked++;
    if (t.resultDeclared || t.resultPublishedAt || t.status === 'cancelled') continue;
    const eff = effectiveStatus(t, at.getTime());

    // --- IDP not released within 5 minutes of Ongoing ---
    // Use the persisted server-side ongoingAt only. Never fall back to scheduled
    // startTime: after sleep/restart/start-delay that can already be >5 min in the
    // past and would cancel immediately (the reported production bug).
    let ongoingAtMs = toMs(t.ongoingAt);
    const isOngoing = eff === 'ongoing' || t.status === 'ongoing';
    let graceJustRecorded = false;
    if (isOngoing && isNaN(ongoingAtMs)) {
      // First server observation of the ongoing transition. Persist the actual
      // server time and give the full 5-minute grace window from this moment.
      // Never fall back to scheduled startTime (sleep/restart can make it stale).
      const observedAt = new Date(at);
      try {
        const patch = { ongoingAt: observedAt };
        if ((t.status || 'upcoming') === 'upcoming') patch.status = 'ongoing';
        await repo.db.update(COLL.tournaments, t.id, patch);
      } catch (_) {}
      t.ongoingAt = observedAt;
      ongoingAtMs = observedAt.getTime();
      graceJustRecorded = true; // do not IDP-cancel on this first tick
    }
    if (isOngoing && !isIdpReleased(t) && !graceJustRecorded && !isNaN(ongoingAtMs) && (at.getTime() - ongoingAtMs) >= IDP_GRACE_MS) {
      try {
        const r = await repo.cancelTournament(t.id, {
          type: 'automatic',
          reason: 'IDP not released within 5 minutes of match start.',
          initiatedBy: 'system:idp-scheduler',
          auto: true,
          idpMissing: true,
          now: at,
        });
        summary.idpCancelled.push(String(t.id));
        summary.cancelled.push(String(t.id));
        summary.refunded += Number(r.refunded || 0);

        // Notify affected joined players (only after cancel+refund initiation is durably recorded).
        if (typeof opts.deliverPush === 'function') {
          const outcomes = Array.isArray(r.refundOutcomes) ? r.refundOutcomes : [];
          const byUser = new Map();
          for (const o of outcomes) {
            const uid = String(o.userId || '');
            if (!uid) continue;
            const prev = byUser.get(uid);
            // If any outcome for the user failed, treat as pending/failed.
            if (!prev || prev.status === 'completed') byUser.set(uid, o);
          }
          // Notify only users processed in this run (completed/failed outcomes).
          // Deterministic IDs prevent duplicates on retry.
          const targets = [...byUser.keys()];
          for (const uid of targets) {
            const o = byUser.get(String(uid));
            const amt = o ? Number(o.amount || 0) : 0;
            const completed = !!(o && o.status === 'completed');
            const amtText = amt > 0 ? `${amt} coins` : 'entry fee';
            const body = completed
              ? `${t.title || 'Match'} was cancelled because the host did not release IDP within 5 minutes. Your entry fee refund has been initiated. Please check your wallet.`
              : `${t.title || 'Match'} was cancelled because the host did not release IDP within 5 minutes. Your entry fee refund (${amtText}) is being processed. Please check your wallet.`;
            try {
              const nid = `idp_cancel_${String(t.id)}_${String(uid)}`;
              const existing = await repo.db.get(COLL.notifications, nid);
              let shouldPush = true;
              if (!existing) {
                await repo.db.create(COLL.notifications, nid, {
                  title: 'Match Cancelled',
                  body,
                  imageUrl: null,
                  target: 'specific',
                  targetUserId: String(uid),
                  targetMatchId: String(t.id),
                  screen: `match:${t.id}`,
                  sentBy: 'system',
                  sentCount: 0,
                  failCount: 0,
                  pushStatus: 'pending',
                  createdAt: at,
                });
              } else {
                const ps = String(existing.pushStatus || 'pending');
                shouldPush = !(ps === 'sent' || ps === 'no_tokens' || ps === 'partial');
                // If the outcome improved (e.g. was "being processed", now refunded),
                // update the inbox copy but do not resend a push that already went out.
                if (String(existing.body || '') !== body) {
                  try { await repo.db.update(COLL.notifications, nid, { body }); } catch (_) {}
                }
              }
              if (shouldPush) {
                await opts.deliverPush([String(uid)], {
                  title: 'Match Cancelled',
                  body,
                  data: { screen: `match:${t.id}` },
                }, nid);
              }
            } catch (notifyErr) {
              summary.errors.push({ id: String(t.id), error: `notify:${String(notifyErr && notifyErr.message ? notifyErr.message : notifyErr)}` });
            }
          }
        }
      } catch (e) {
        summary.errors.push({ id: String(t.id), error: String(e && e.message ? e.message : e) });
      }
      continue;
    }

    // --- Insufficient players at start/deadline ---
    if (eff === 'result') continue;
    const minPlayers = await repo.resolveMinPlayers(t);
    if (!(minPlayers > 0)) continue;
    const joined = Number(t.joinedCount || 0);
    if (joined >= minPlayers) continue;

    const start = t.startTime ? new Date(t.startTime).getTime() : NaN;
    const deadline = t.registrationDeadline ? new Date(t.registrationDeadline).getTime() : NaN;
    const dueByStart = !isNaN(start) && start <= at.getTime();
    const dueByDeadline = !isNaN(deadline) && deadline <= at.getTime();
    if (!dueByStart && !dueByDeadline) continue;

    try {
      const r = await repo.cancelTournament(t.id, {
        type: 'automatic',
        reason: `Insufficient players: ${joined} joined, minimum ${minPlayers} required.`,
        initiatedBy: 'system:refund-scheduler',
        auto: true,
        now: at,
      });
      summary.cancelled.push(String(t.id));
      summary.refunded += Number(r.refunded || 0);
    } catch (e) {
      summary.errors.push({ id: String(t.id), error: String(e && e.message ? e.message : e) });
    }
  }

  // Retry push delivery for IDP auto-cancel notifications that failed/pending.
  // This keeps push delivery eventual even if FCM was temporarily unavailable.
  if (typeof opts.deliverPush === 'function') {
    try {
      const cancelled = await repo.db.query(COLL.tournaments, {
        where: [{ field: 'status', op: '==', value: 'cancelled' }],
        orderBy: [{ field: 'cancelledAt', dir: 'desc' }],
        limit: 100,
      });
      for (const t of cancelled) {
        if (String(t.cancelledBy || '') !== 'system:idp-scheduler') continue;
        const cancelledAtMs = toMs(t.cancelledAt);
        if (!isNaN(cancelledAtMs) && (at.getTime() - cancelledAtMs) > 24 * 60 * 60 * 1000) continue;
        const refunds = await repo.db.query(COLL.refunds, {
          where: [{ field: 'tournamentId', op: '==', value: String(t.id) }],
          limit: 500,
        });
        const userIds = [...new Set(refunds.map((r) => String(r.userId || '')).filter(Boolean))];
        for (const uid of userIds) {
          const nid = `idp_cancel_${String(t.id)}_${uid}`;
          try {
            const existing = await repo.db.get(COLL.notifications, nid);
            if (!existing) {
              // Cancel/refund was durable but notification record is missing (e.g. crash).
              const refund = refunds.find((x) => String(x.userId || '') === uid);
              const amt = refund ? Number(refund.amount || 0) : 0;
              const completed = !!(refund && (!refund.status || refund.status === 'completed'));
              const amtText = amt > 0 ? `${amt} coins` : 'entry fee';
              const body = completed
                ? `${t.title || 'Match'} was cancelled because the host did not release IDP within 5 minutes. Your entry fee refund has been initiated. Please check your wallet.`
                : `${t.title || 'Match'} was cancelled because the host did not release IDP within 5 minutes. Your entry fee refund (${amtText}) is being processed. Please check your wallet.`;
              try {
                await repo.db.create(COLL.notifications, nid, {
                  title: 'Match Cancelled',
                  body,
                  imageUrl: null,
                  target: 'specific',
                  targetUserId: String(uid),
                  targetMatchId: String(t.id),
                  screen: `match:${t.id}`,
                  sentBy: 'system',
                  sentCount: 0,
                  failCount: 0,
                  pushStatus: 'pending',
                  createdAt: at,
                });
              } catch (_) { /* may already exist */ }
            }
            const rec = existing || await repo.db.get(COLL.notifications, nid);
            if (!rec) continue;
            const ps = String(rec.pushStatus || 'pending');
            if (ps === 'sent' || ps === 'no_tokens' || ps === 'partial') continue;
            await opts.deliverPush([uid], {
              title: String(rec.title || 'Match Cancelled'),
              body: String(rec.body || rec.message || ''),
              data: { screen: String(rec.screen || `match:${t.id}`) },
            }, nid);
          } catch (_) { /* next sweep will retry */ }
        }
      }
    } catch (_) { /* best effort; cancellation/refund already durable */ }
  }
  return summary;
}

function startRefundScheduler(repo, { intervalMs = INTERVAL_MS, deliverPush = null } = {}) {
  let running = false;
  let last = null;
  const tick = async () => {
    if (running) return last;
    running = true;
    try {
      last = await runRefundSweep(repo, new Date(), { deliverPush });
      if (last.cancelled.length) {
        console.log(`[REFUND SWEEP] cancelled ${last.cancelled.length} match(es), refunded ${last.refunded} player(s).`);
      }
      if (last.idpCancelled && last.idpCancelled.length) {
        console.log(`[IDP SWEEP] cancelled ${last.idpCancelled.length} match(es) for missing IDP.`);
      }
    } catch (e) {
      console.error('[REFUND SWEEP] failed:', e && e.message ? e.message : e);
    } finally {
      running = false;
    }
    return last;
  };
  // Give the server a moment to finish booting before the first sweep.
  const initial = setTimeout(() => { tick(); }, 5000);
  if (typeof initial.unref === 'function') initial.unref();
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return { tick, stop: () => clearInterval(timer) };
}

module.exports = { runRefundSweep, startRefundScheduler, INTERVAL_MS, IDP_GRACE_MS };
