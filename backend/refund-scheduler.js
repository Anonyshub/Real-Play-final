'use strict';
// Server-side insufficient-player refund sweep. Runs independently of the
// admin app and player devices. All refund work is delegated to the repository
// engine so it stays transactional and idempotent.

const { COLL, effectiveStatus } = require('./db/repo');

const INTERVAL_MS = Math.max(30 * 1000, Number(process.env.REFUND_SWEEP_MS || 60 * 1000));

async function runRefundSweep(repo, now = new Date()) {
  const at = new Date(now);
  const summary = { at: at.toISOString(), checked: 0, cancelled: [], refunded: 0, errors: [] };
  const rows = await repo.db.query(COLL.tournaments, {
    where: [{ field: 'status', op: 'in', value: ['upcoming', 'ongoing'] }],
    orderBy: [{ field: 'startTime', dir: 'asc' }],
    limit: 500,
  });

  for (const t of rows) {
    summary.checked++;
    if (t.resultDeclared || t.resultPublishedAt || t.status === 'cancelled') continue;
    const minPlayers = await repo.resolveMinPlayers(t);
    if (!(minPlayers > 0)) continue;
    const joined = Number(t.joinedCount || 0);
    if (joined >= minPlayers) continue;

    const start = t.startTime ? new Date(t.startTime).getTime() : NaN;
    const deadline = t.registrationDeadline ? new Date(t.registrationDeadline).getTime() : NaN;
    const dueByStart = !isNaN(start) && start <= at.getTime();
    const dueByDeadline = !isNaN(deadline) && deadline <= at.getTime();
    if (!dueByStart && !dueByDeadline) continue;
    if (effectiveStatus(t, at.getTime()) === 'result') continue;

    try {
      const r = await repo.cancelTournament(t.id, {
        type: 'automatic',
        reason: `Insufficient players: ${joined} joined, minimum ${minPlayers} required.`,
        initiatedBy: 'system:refund-scheduler',
        auto: true,
        now: at,
      });
      summary.cancelled.push(t.id);
      summary.refunded += Number(r.refunded || 0);
    } catch (e) {
      // Another sweep/admin action may have cancelled it first; never abort
      // the whole pass because of one match.
      summary.errors.push({ id: t.id, error: String(e && e.message ? e.message : e) });
    }
  }
  return summary;
}

function startRefundScheduler(repo, { intervalMs = INTERVAL_MS } = {}) {
  let running = false;
  let last = null;
  const tick = async () => {
    if (running) return last;
    running = true;
    try {
      last = await runRefundSweep(repo);
      if (last.cancelled.length) {
        console.log(`[REFUND SWEEP] cancelled ${last.cancelled.length} match(es), refunded ${last.refunded} player(s).`);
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

module.exports = { runRefundSweep, startRefundScheduler, INTERVAL_MS };
