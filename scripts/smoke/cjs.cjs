const { Pacer, isPacekeeperError } = require('@iebraheem/pacekeeper');
const { fetchDetector } = require('@iebraheem/pacekeeper/fetch');
const { axiosDetector } = require('@iebraheem/pacekeeper/axios');

if (typeof isPacekeeperError !== 'function') throw new Error('cjs: missing exports');

import('./check.mjs')
  .then(({ check }) => check(Pacer, fetchDetector, axiosDetector, 'cjs'))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
