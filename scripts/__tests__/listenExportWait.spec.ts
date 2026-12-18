import { describe, expect, it } from 'vitest';

import { EXPORT_NO_PROGRESS_MS, judgeExportText } from '../listening/runner/exportDriver.ts';

const START = { text: 'Rendering 0%', changedAtMs: 0 };

describe('export wait', () => {
    it('never times out while the dialog text keeps changing', () => {
        let progress = START;
        const hours = 6 * 60 * 60_000;
        for (let now = 60_000; now <= hours; now += 60_000) {
            const verdict = judgeExportText(`Rendering ${now}`, progress, now);
            expect(verdict.kind).toBe('waiting');
            if (verdict.kind === 'waiting') {
                progress = verdict.progress;
            }
        }
    });

    it('keeps waiting while the text is unchanged within the budget', () => {
        const verdict = judgeExportText(START.text, START, EXPORT_NO_PROGRESS_MS);
        expect(verdict.kind).toBe('waiting');
    });

    it('fails once the text has not changed for the budget, naming it and the last text', () => {
        const verdict = judgeExportText(START.text, START, EXPORT_NO_PROGRESS_MS + 1);
        expect(verdict).toEqual({
            kind: 'stalled',
            message: expect.stringContaining('180 s') as string,
        });
        if (verdict.kind === 'stalled') {
            expect(verdict.message).toContain('Rendering 0%');
        }
    });

    it('bounds the excerpt of the stalled text', () => {
        const long = { text: 'x'.repeat(1000), changedAtMs: 0 };
        const verdict = judgeExportText(long.text, long, EXPORT_NO_PROGRESS_MS + 1);
        expect(verdict.kind).toBe('stalled');
        if (verdict.kind === 'stalled') {
            expect(verdict.message.length).toBeLessThan(400);
        }
    });

    it('recognises a failed export', () => {
        const verdict = judgeExportText('Export failed. Disk full', START, 1000);
        expect(verdict).toEqual({ kind: 'failed', message: 'The export failed:  Disk full' });
    });

    it('recognises a completed export', () => {
        expect(judgeExportText('Export complete.', START, 1000)).toEqual({ kind: 'complete' });
    });
});
