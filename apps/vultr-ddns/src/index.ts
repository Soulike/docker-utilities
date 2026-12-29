import process from 'node:process';

import {Logger} from 'logger';

import {UpdateLoop} from './scheduler.ts';
import {DdnsUpdater, loadConfig} from './sync.ts';

const config = await loadConfig(process.env);
const updater = new DdnsUpdater(config);

Logger.info(
  `Starting vultr-ddns for ${config.zone} (${config.targets.map((t) => `${t.displayName} ${t.type}`).join(', ')}; interval ${config.syncIntervalSeconds}s, TTL ${config.recordTtlSeconds}s).`,
);

const loop = new UpdateLoop(
  async (signal) => {
    await updater.syncOnce(signal);
  },
  config.syncIntervalSeconds * 1000,
  (error) => {
    Logger.error('Unexpected error during DDNS sync.', error);
  },
);
loop.start();

const shutdown = () => {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  loop.stop();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
