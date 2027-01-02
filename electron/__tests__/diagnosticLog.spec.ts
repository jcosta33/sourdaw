import { describe, expect, it } from 'vitest';

import { MAX_DIAGNOSTIC_LOG_LINES, createDiagnosticLogBuffer } from '../diagnosticLog.js';

describe('diagnosticLog', () => {
    it('exports MAX_DIAGNOSTIC_LOG_LINES as 200 and evicts oldest entries beyond maxEntries', () => {
        expect(MAX_DIAGNOSTIC_LOG_LINES).toBe(200);

        let tick = 1_700_000_000_000;
        const buffer = createDiagnosticLogBuffer({
            maxEntries: 3,
            now: () => {
                tick += 1000;
                return tick;
            },
        });

        buffer.record('warn', 'first');
        buffer.record('error', 'second');
        buffer.record('warn', 'third');
        buffer.record('error', 'fourth');

        expect(buffer.snapshot()).toEqual([
            { timestamp: new Date(1_700_000_002_000).toISOString(), level: 'error', message: 'second' },
            { timestamp: new Date(1_700_000_003_000).toISOString(), level: 'warn', message: 'third' },
            { timestamp: new Date(1_700_000_004_000).toISOString(), level: 'error', message: 'fourth' },
        ]);
    });

    it('redacts home directories and secrets and bounds each line to 512 chars', () => {
        const tokenValue = ['sk', 'live', 'RedactedValue123456'].join('-');
        const buffer = createDiagnosticLogBuffer({ homeDir: '/Users/alice', now: () => 1_700_000_000_000 });

        buffer.record('error', `Failed at /Users/alice/Session with ${tokenValue}\nnext line`);
        buffer.record('warn', 'x'.repeat(700));

        const entries = buffer.snapshot();
        expect(entries[0]?.message).toBe('Failed at ~/Session with [REDACTED] next line');
        expect(entries[1]?.message.length).toBeLessThanOrEqual(512);
    });
});
