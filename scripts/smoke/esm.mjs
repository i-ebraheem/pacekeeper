import { Pacer } from '@iebraheem/pacekeeper';
import { fetchDetector } from '@iebraheem/pacekeeper/fetch';
import { axiosDetector } from '@iebraheem/pacekeeper/axios';
import { check } from './check.mjs';

await check(Pacer, fetchDetector, axiosDetector, 'esm');
