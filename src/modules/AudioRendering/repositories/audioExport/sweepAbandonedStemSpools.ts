import { logger } from '#/infra/logger/appLogger';

import { STEM_SPOOL_LOCK_PREFIX } from './stemSpoolLaw';

// `.crswap` is Chromium's staging file behind a writable that never closed.
const SPOOL_FILE = /^stem-spool-([0-9a-f-]{36})-\d+\.pcm(?:\.crswap)?$/;

/**
 * Remove what crashed exports left behind. A spool is only removed while its export's lock is free, so
 * an export running in another tab keeps its files. Never fails the export that runs it.
 */
export async function sweepAbandonedStemSpools(): Promise<void> {
    try {
        const root = await navigator.storage.getDirectory();
        const leftovers: { name: string; owner: string }[] = [];
        for await (const name of root.keys()) {
            const owner = SPOOL_FILE.exec(name)?.[1];
            if (owner) {
                leftovers.push({ name, owner });
            }
        }
        for (const { name, owner } of leftovers) {
            try {
                const lockName = `${STEM_SPOOL_LOCK_PREFIX}${owner}`;
                await navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
                    if (lock) {
                        await root.removeEntry(name);
                    }
                });
            } catch (error) {
                logger.debug(`Abandoned stem spool ${name} was not removed`, error);
            }
        }
    } catch (error) {
        logger.debug('Abandoned stem spools were not swept', error);
    }
}
