/**
 * Bankroll reconciliation — detecta drift entre stored current_banca e
 * sum(profit_reais) das tips reais (is_shadow=0, archived=0).
 *
 * Audit P0 architectural 2026-05-15 (data flow + state agents):
 * 2026-05-12 R$6.58 mirror drift lol↔dota2 unresolved root cause —
 * detection cron pega drifts subsequentes em <24h.
 *
 * Spec: docs/superpowers/specs/2026-05-15-bankroll-integrity-design.md (E)
 */

/**
 * Computa drift per sport. Retorna array de drifts > threshold.
 *
 * Convenção drift_amount: stored_delta − expected_delta
 *   - drift_amount > 0: stored excede expected (bankroll inflado vs tips)
 *   - drift_amount < 0: stored aquém expected (bankroll desatualizado vs tips)
 *
 * @param {Database} db better-sqlite3 instance
 * @param {object} opts { threshold = 0.10 }
 * @returns {{ drifts: Array<{sport, expected_delta, stored_delta, drift_amount}>, scanned_at, threshold }}
 */
function reconcileBankrollDrift(db, opts = {}) {
  const threshold = Number.isFinite(opts.threshold) && opts.threshold > 0 ? opts.threshold : 0.10;
  const scanned_at = new Date().toISOString();

  const banks = db.prepare(`
    SELECT sport, initial_banca, current_banca
    FROM bankroll
  `).all();

  const drifts = [];
  const expectedStmt = db.prepare(`
    SELECT COALESCE(SUM(profit_reais), 0) AS expected_delta
    FROM tips
    WHERE sport = ?
      AND COALESCE(is_shadow, 0) = 0
      AND (archived IS NULL OR archived = 0)
      AND result IN ('win', 'loss')
      AND profit_reais IS NOT NULL
  `);
  for (const b of banks) {
    const expected = expectedStmt.get(b.sport);
    const expected_delta = +(expected.expected_delta || 0).toFixed(2);
    const stored_delta = +(Number(b.current_banca) - Number(b.initial_banca)).toFixed(2);
    const drift_amount = +(stored_delta - expected_delta).toFixed(2);
    if (Math.abs(drift_amount) > threshold) {
      drifts.push({
        sport: b.sport,
        expected_delta,
        stored_delta,
        drift_amount,
      });
    }
  }

  return { drifts, scanned_at, threshold };
}

/**
 * Persiste drifts em bankroll_drift_log (migration 110) pra trending.
 *
 * @returns {number} count de drifts gravados
 */
function logDrifts(db, drifts, threshold) {
  if (!drifts || drifts.length === 0) return 0;
  const stmt = db.prepare(`
    INSERT INTO bankroll_drift_log (sport, expected_delta, stored_delta, drift_amount, threshold)
    VALUES (?, ?, ?, ?, ?)
  `);
  const tx = db.transaction(() => {
    for (const d of drifts) stmt.run(d.sport, d.expected_delta, d.stored_delta, d.drift_amount, threshold);
  });
  tx();
  return drifts.length;
}

/**
 * Aplica delta no bankroll SÓ se o UPDATE de tips imediatamente anterior mudou a linha
 * (upd.changes > 0) e a tip é real. O UPDATE da tip precisa carregar a guarda de estado
 * (`AND result IS NULL` no settle, `AND result IS NOT NULL` no revert): dois settles
 * concorrentes do mesmo tip então movem o bankroll uma vez só. Chamar dentro da mesma
 * db.transaction do UPDATE da tip.
 *
 * @returns {boolean} true se o bankroll foi atualizado
 */
function applyBankrollDeltaIfChanged(db, upd, { sport, delta, isShadow }) {
  if (!upd || !(upd.changes > 0)) return false;
  if (isShadow) return false;
  if (!Number.isFinite(delta) || delta === 0) return false;
  db.prepare(`UPDATE bankroll SET current_banca = round(current_banca + ?, 2), updated_at = datetime('now') WHERE sport = ?`)
    .run(delta, sport);
  return true;
}

/**
 * Archives (or restores) a tip. An archived tip leaves the real-only books, so the profit of a settled real tip leaves
 * (or comes back to) the bankroll with it; otherwise the balance stops matching the sum of its tips.
 * @returns {boolean} false when the tip already was in that state
 */
function setTipArchived(db, tipId, archived) {
  return db.transaction(() => {
    const tip = db.prepare('SELECT sport, profit_reais, is_shadow, archived FROM tips WHERE id = ?').get(tipId);
    if (!tip || (tip.archived === 1) === archived) return false;
    db.prepare('UPDATE tips SET archived = ? WHERE id = ?').run(archived ? 1 : 0, tipId);
    const profit = tip.is_shadow === 1 ? 0 : Number(tip.profit_reais) || 0;
    if (profit !== 0) {
      db.prepare(`UPDATE bankroll SET current_banca = round(current_banca + ?, 2), updated_at = datetime('now')
        WHERE sport = ?`).run(archived ? -profit : profit, tip.sport);
    }
    return true;
  })();
}

module.exports = { setTipArchived, reconcileBankrollDrift, logDrifts, applyBankrollDeltaIfChanged };
