import { logger } from '#/infra/logger/appLogger';

import { FIRST_LOAD_HINT_KEY } from './firstLoadHintStorageKey';

export function writeFirstLoadHintShown(): void {
    try {
        const storage = window.localStorage;
        storage.setItem(FIRST_LOAD_HINT_KEY, '1');
    } catch {
        logger.debug('First-load hint storage write was refused');
    }
}
