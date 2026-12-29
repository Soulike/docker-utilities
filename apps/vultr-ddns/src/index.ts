import process from 'node:process';

import {Logger} from 'logger';

import {loadConfig} from './config.ts';
import {startUpdateLoop} from './scheduler.ts';
import {createDdnsSyncRunner} from './syncRunner.ts';

const config = await loadConfig(process.env);
const runner = createDdnsSyncRunner(config);

Logger.info(
  `Starting vultr-ddns for zone ${config.zone} (${config.targets.map((target) => `${target.displayName} ${target.type}`).join(', ')}; interval ${config.syncIntervalSeconds}s, TTL ${config.recordTtlSeconds}s).`,
);

const loop = startUpdateLoop(
  async (signal) => {
    await runner.syncOnce({signal});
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
