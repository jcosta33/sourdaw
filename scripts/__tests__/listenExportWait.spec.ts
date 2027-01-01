import { afterEach, describe, expect, it, vi } from 'vitest';

import { EXPORT_NO_PROGRESS_MS, judgeExportText, waitForExportOutcome } from '../listening/runner/exportDriver.ts';

import type { Locator } from 'playwright';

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
            message: 'The export made no progress for 180 s. Last dialog text: Rendering 0%',
        });
    });

    it('bounds the excerpt of the stalled text', () => {
        const long = { text: 'x'.repeat(1000), changedAtMs: 0 };
        const verdict = judgeExportText(long.text, long, EXPORT_NO_PROGRESS_MS + 1);
        expect(verdict).toEqual({
            kind: 'stalled',
            message: `The export made no progress for 180 s. Last dialog text: ${'x'.repeat(200)}`,
        });
    });

    it('recognises a failed export', () => {
        const verdict = judgeExportText('Export failed. Disk full', START, 1000);
        expect(verdict).toEqual({ kind: 'failed', message: 'The export failed:  Disk full' });
    });

    it('recognises a completed export', () => {
        expect(judgeExportText('Export complete.', START, 1000)).toEqual({ kind: 'complete' });
    });
});

type FakeExportDialog = {
    text: string;
    progressValue: string | null;
    evaluateError?: Error;
};

function fakeExportDialog(state: FakeExportDialog): Locator {
    return {
        textContent: () => Promise.resolve(state.text),
        evaluate: () => {
            if (state.evaluateError !== undefined) {
                const error = state.evaluateError;
                state.evaluateError = undefined;
                return Promise.reject(error);
            }
            return Promise.resolve(state.progressValue);
        },
    } as unknown as Locator;
}

describe('export wait heartbeat', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('notes elapsed time, percent and status at 30 s, and does not heartbeat when completion is due', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
        const dialog: FakeExportDialog = { text: 'Export audio\nRendering 40%…', progressValue: '40' };
        const notes: string[] = [];

        const waiting = waitForExportOutcome(fakeExportDialog(dialog), (line) => notes.push(line));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(notes).toEqual(['30 s: 40%, "Rendering 40%…"']);

        await vi.advanceTimersByTimeAsync(29_500);
        expect(notes).toEqual(['30 s: 40%, "Rendering 40%…"']);

        dialog.text = 'Export complete.';
        await vi.advanceTimersByTimeAsync(500);
        await waiting;
        expect(notes).toEqual(['30 s: 40%, "Rendering 40%…"']);
    });

    it('repeats the heartbeat every 30 s while the export stays Rendering', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
        const dialog: FakeExportDialog = { text: 'Export audio\nRendering 40%…', progressValue: '40' };
        const notes: string[] = [];

        const waiting = waitForExportOutcome(fakeExportDialog(dialog), (line) => notes.push(line));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(notes).toEqual(['30 s: 40%, "Rendering 40%…"', '60 s: 40%, "Rendering 40%…"']);

        await vi.advanceTimersByTimeAsync(29_500);
        dialog.text = 'Export complete.';
        await vi.advanceTimersByTimeAsync(500);
        await waiting;
        expect(notes).toEqual(['30 s: 40%, "Rendering 40%…"', '60 s: 40%, "Rendering 40%…"']);
    });

    it('keeps polling after a heartbeat progress read fails and retries the next beat', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const dialog: FakeExportDialog = {
                text: 'Export audio\nRendering 40%…',
                progressValue: '40',
                evaluateError: new Error('dialog detached'),
            };
            const notes: string[] = [];

            const waiting = waitForExportOutcome(fakeExportDialog(dialog), (line) => notes.push(line));
            await vi.advanceTimersByTimeAsync(30_000);
            expect(notes).toEqual([]);
            expect(errorLog).toHaveBeenCalledWith('export heartbeat: dialog detached');

            await vi.advanceTimersByTimeAsync(30_000);
            expect(notes).toEqual(['60 s: 40%, "Rendering 40%…"']);

            dialog.text = 'Export complete.';
            await vi.advanceTimersByTimeAsync(500);
            await waiting;
            expect(notes).toEqual(['60 s: 40%, "Rendering 40%…"']);
        } finally {
            errorLog.mockRestore();
        }
    });

    it('keeps polling after a heartbeat note write fails while Rendering, then completes', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(0));
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const dialog: FakeExportDialog = { text: 'Export audio\nRendering 40%…', progressValue: '40' };
            const notes: string[] = [];
            let beats = 0;

            const waiting = waitForExportOutcome(fakeExportDialog(dialog), (line) => {
                beats += 1;
                if (beats === 1) {
                    throw new Error('progress.log is unwritable');
                }
                notes.push(line);
            });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(beats).toBe(1);
            expect(notes).toEqual([]);
            expect(errorLog).toHaveBeenCalledWith('export heartbeat: progress.log is unwritable');

            dialog.text = 'Export complete.';
            await vi.advanceTimersByTimeAsync(500);
            await waiting;
            expect(notes).toEqual([]);
        } finally {
            errorLog.mockRestore();
        }
    });
});
