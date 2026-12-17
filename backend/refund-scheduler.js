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
    const ongoingAtMs = t.ongoingAt ? new Date(t.ongoingAt).getTime() : NaN;
    const startMs = t.startTime ? new Date(t.startTime).getTime() : NaN;
    // Persisted ongoingAt is the source of truth; fall back to startTime for
    // legacy rows that transitioned before ongoingAt was stored.
    const ongoingMs = !isNaN(ongoingAtMs) ? ongoingAtMs : (!isNaN(startMs) ? startMs : NaN);
    const isOngoing = eff === 'ongoing' || t.status === 'ongoing';
    if (isOngoing && !isIdpReleased(t) && !isNaN(ongoingMs) && (at.getTime() - ongoingMs) >= IDP_GRACE_MS) {
      if (!t.ongoingAt && !isNaN(ongoingMs)) {
        try { await repo.db.update(COLL.tournaments, t.id, { ongoingAt: new Date(ongoingMs) }); } catch (_) {}
      }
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

        // Notify affected joined players (only after credit outcome is known).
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
              ? `${t.title || 'Match'} was cancelled because IDP was not released within 5 minutes. Your entry fee of ${amtText} has been refunded.`
              : `${t.title || 'Match'} was cancelled because IDP was not released within 5 minutes. Your entry fee refund (${amtText}) is being processed.`;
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
