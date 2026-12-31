import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { main as axiosMain } from '../examples/axios.js';
import { main as fetchMain, type ExampleResult } from '../examples/fetch.js';

let server: Server | undefined;

/** Answers 200, except the first request, which gets 429 with Retry-After: 1. */
async function startServer(): Promise<string> {
  let count = 0;
  server = createServer((_req, res) => {
    count++;
    if (count === 1) {
      res.writeHead(429, { 'Retry-After': '1' }).end('slow down');
    } else {
      res.writeHead(200).end('ok');
    }
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}

afterEach(async () => {
  const current = server;
  server = undefined;
  if (current === undefined) return;
  await new Promise<void>((resolve) => {
    current.close(() => {
      resolve();
    });
  });
});

function checkPacing({ starts, limitedAt, statuses }: ExampleResult): void {
  expect(statuses.filter((s) => s === 200)).toHaveLength(19);
  expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  expect(starts).toHaveLength(20);
  // At most 5 starts in any 200 ms window. Start times come from the started
  // event, which reads the clock a few microseconds after the pacer did, so a
  // call started exactly at the window edge can look 200 - epsilon ms later:
  // allow 1 ms.
  for (const t of starts) {
    expect(starts.filter((s) => s >= t && s < t + 199).length).toBeLessThanOrEqual(5);
  }
  // Nothing starts between the 429 and 950 ms after it (50 ms timer tolerance).
  // On a machine so busy that the 429 arrives after the last start, this has
  // nothing to check; the lane tests cover the pause without real time.
  expect(limitedAt).not.toBeNull();
  const at = limitedAt ?? Number.NaN;
  for (const s of starts) {
    expect(s > at && s < at + 950).toBe(false);
  }
}

describe('examples', () => {
  it('fetch example paces requests and pauses on Retry-After', async () => {
    checkPacing(await fetchMain(await startServer()));
  }, 10_000);

  it('axios example paces requests and pauses on Retry-After', async () => {
    checkPacing(await axiosMain(await startServer()));
  }, 10_000);
});
