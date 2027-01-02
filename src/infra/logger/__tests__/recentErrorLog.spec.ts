import { afterEach, describe, expect, it, vi } from 'vitest';

import { logger } from '../appLogger';
import {
    MAX_RECENT_ERROR_LOGS,
    clearRecentErrorLogs,
    createRecentErrorLogWriter,
    getRecentErrorLogs,
} from '../recentErrorLog';

describe('recentErrorLog', () => {
    afterEach(() => {
        clearRecentErrorLogs();
        vi.restoreAllMocks();
    });

    it('records warnings and errors with Error name, message, and cause while ignoring debug and info', () => {
        const writer = createRecentErrorLogWriter();

        writer.debug('debug ignored');
        writer.info('info ignored');
        writer.warn('Warning detail', { code: 42 });
        writer.error(new Error('Outer failure', { cause: new TypeError('Bad input') }));

        const entries = getRecentErrorLogs();
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({ level: 'warn', message: 'Warning detail {"code":42}' });
        expect(entries[1]).toMatchObject({
            level: 'error',
            message: 'Error: Outer failure (cause: TypeError: Bad input)',
        });
    });

    it('bounds retained entries to MAX_RECENT_ERROR_LOGS (200) and drops oldest first', () => {
        expect(MAX_RECENT_ERROR_LOGS).toBe(200);
        const writer = createRecentErrorLogWriter();

        for (let index = 0; index < MAX_RECENT_ERROR_LOGS + 5; index += 1) {
            writer.warn(`entry-${String(index)}`);
        }

        const entries = getRecentErrorLogs();
        expect(entries).toHaveLength(200);
        expect(entries[0]?.message).toBe('entry-5');
        expect(entries.at(-1)?.message).toBe('entry-204');
    });

    it('wires appLogger warnings and errors into the bounded log buffer', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        logger.warn('App warning');
        logger.error(new Error('App failure'));

        const entries = getRecentErrorLogs();
        expect(entries.some((entry) => entry.level === 'warn' && entry.message === 'App warning')).toBe(true);
        expect(entries.some((entry) => entry.level === 'error' && entry.message === 'Error: App failure')).toBe(true);
    });
});
