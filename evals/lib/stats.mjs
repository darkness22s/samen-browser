// Summary statistics over iteration records. Latency stats use successful iterations only.
export function summarize(records) {
  const attempts = records.length;
  const okRecs = records.filter((r) => r.ok && typeof r.ms === 'number');
  const ms = okRecs.map((r) => r.ms).sort((a, b) => a - b);
  const n = ms.length;
  const median = n === 0 ? null : n % 2 ? ms[(n - 1) / 2] : (ms[n / 2 - 1] + ms[n / 2]) / 2;
  const p95 = n === 0 ? null : ms[Math.min(n - 1, Math.ceil(0.95 * n) - 1)];
  const mean = n === 0 ? null : ms.reduce((a, b) => a + b, 0) / n;
  return {
    attempts,
    ok: okRecs.length,
    successRate: attempts === 0 ? null : okRecs.length / attempts,
    min: n ? ms[0] : null,
    median,
    p95,
    mean,
  };
}

export const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
