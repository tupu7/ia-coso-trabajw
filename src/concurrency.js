'use strict';

/**
 * Pool de concurrencia acotada con cancelación coordinada.
 * - Ejecuta como máximo `limit` workers a la vez (limit >= 1).
 * - Si un worker lanza, se aborta la señal hija (los demás se cancelan) y se espera a que terminen antes de propagar.
 * - Si la señal padre se aborta, se propaga a los workers.
 * worker(item, index, signal) debe respetar la señal. Devuelve resultados en el orden de `items`.
 */
async function runPool(items, limit, worker, signal = null) {
  const n = Math.max(1, Math.floor(Number(limit) || 1));
  const child = new AbortController();
  const onParent = () => child.abort(signal.reason);
  if (signal) { if (signal.aborted) child.abort(signal.reason); else signal.addEventListener('abort', onParent, { once: true }); }
  const results = new Array(items.length);
  let next = 0; let firstError = null; let active = 0; let peak = 0;
  const lanes = Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) {
      if (child.signal.aborted || firstError) return;
      const i = next++;
      if (i >= items.length) return;
      active++; peak = Math.max(peak, active);
      try { results[i] = await worker(items[i], i, child.signal); }
      catch (err) { if (!firstError) { firstError = err; if (!child.signal.aborted) child.abort(err); } }
      finally { active--; }
    }
  });
  await Promise.all(lanes);
  if (signal) signal.removeEventListener('abort', onParent);
  if (firstError) throw (signal && signal.aborted && signal.reason instanceof Error ? signal.reason : firstError);
  if (signal && signal.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error('Operation aborted'));
  results.peakConcurrency = peak;
  return results;
}

module.exports = { runPool };
