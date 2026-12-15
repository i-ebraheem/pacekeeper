// Shared smoke check: three calls with limit 2 per 50 ms. The third must start
// at least 45 ms after the first.
export async function check(Pacer, fetchDetector, axiosDetector, label) {
  if (typeof fetchDetector !== 'function' || typeof axiosDetector !== 'function') {
    throw new Error(`${label}: detector entry points did not load`);
  }
  const pacer = new Pacer({ limit: 2, intervalMs: 50, detector: fetchDetector() });
  const starts = [];
  const t0 = performance.now();
  const results = await Promise.all(
    [1, 2, 3].map((n) =>
      pacer.run(() => {
        starts.push(performance.now() - t0);
        return n * 10;
      }),
    ),
  );
  await pacer.dispose();
  if (results.join() !== '10,20,30') throw new Error(`${label}: wrong results ${results.join()}`);
  if (!(starts[2] >= 45))
    throw new Error(`${label}: third call started too early (${starts[2]} ms)`);
  console.log(`${label}: ok`);
}
