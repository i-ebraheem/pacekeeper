// Run with: bun scripts/smoke/bun.mjs (after npm run build)
import { Pacer } from '../../dist/index.js';
import { fetchDetector } from '../../dist/fetch.js';
import { axiosDetector } from '../../dist/axios.js';
import { check } from './check.mjs';

await check(Pacer, fetchDetector, axiosDetector, 'bun');
