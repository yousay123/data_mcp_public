/** Start independent preparation immediately, observe failures, and never extend
 * the original delivery deadline when its result is finally consumed. */
export function startResultPreparation(prepare, { deadlineMs, now = Date.now } = {}) {
  const outcome = Promise.resolve().then(prepare).then(
    value => ({ ok: true, value }), error => ({ ok: false, error }),
  );
  return {
    async finish() {
      const remaining = deadlineMs - now();
      if (!Number.isFinite(remaining) || remaining <= 0) throw new Error('result_store_preparation_timeout');
      let timer;
      try {
        const result = await Promise.race([outcome, new Promise(resolve => {
          timer = setTimeout(() => resolve({ ok: false, error: new Error('result_store_preparation_timeout') }), remaining);
        })]);
        if (!result.ok) throw result.error;
        if (now() >= deadlineMs) throw new Error('result_store_preparation_timeout');
        return result.value;
      } finally { clearTimeout(timer); }
    },
  };
}
