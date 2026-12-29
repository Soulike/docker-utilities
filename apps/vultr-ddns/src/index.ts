import process from 'node:process';

import {Logger} from 'logger';

import {startUpdateLoop} from './scheduler.ts';
import {loadConfig, syncOnce} from './sync.ts';

const config = await loadConfig(process.env);
let startupPending = true;

Logger.info(
  `Starting vultr-ddns for ${config.zone} (${config.targets.map((t) => `${t.displayName} ${t.type}`).join(', ')}; interval ${config.syncIntervalSeconds}s, TTL ${config.recordTtlSeconds}s).`,
);

const loop = startUpdateLoop(
  async (signal) => {
    const results = await syncOnce(config, {
      skipDnsCheck: startupPending,
      signal,
    });
    if (results.every((r) => r.status !== 'failed')) {
      startupPending = false;
    }
  },
  config.syncIntervalSeconds * 1000,
  (error) => {
    Logger.error('Unexpected error during DDNS sync.', error);
  },
);

const shutdown = () => {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  loop.stop();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
