import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    loadProcessor,
    noteOnCalls,
    processCalls,
    resetToasterProcessorHarness,
    send,
    ToasterInstanceMock,
} from '../../__tests__/toasterProcessorHarness';

beforeEach(() => {
    resetToasterProcessorHarness();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('currentFrame', 0);
});

describe('ToasterProcessor dispatch paths & process guards', () => {
    it('acknowledges a complete offline plan before dispatching its notes in frame and posting order', async () => {
        const proc = await loadProcessor();
        const strike = vi.spyOn(ToasterInstanceMock.prototype, 'note_on');
        const release = vi.spyOn(ToasterInstanceMock.prototype, 'note_off');
        try {
            send(proc, { type: 'init' });
            send(proc, {
                type: 'admit-offline-toaster-notes',
                notes: [
                    { type: 'noteOn', pad: 5, velocity: 100, note: 60, sampleFrame: 0 },
                    { type: 'noteOff', pad: 5, sampleFrame: 137 },
                    { type: 'noteOn', pad: 5, velocity: 91, note: 63, sampleFrame: 137 },
                ],
            });
            expect(proc.port.postMessage).toHaveBeenNthCalledWith(2, { type: 'offline-toaster-notes-admitted' });
            expect(strike).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();

            const output = [new Float32Array(128), new Float32Array(128)];
            proc.process([], [output]);
            expect(strike).toHaveBeenCalledExactlyOnceWith(5, 100, 60);
            expect(release).not.toHaveBeenCalled();

            vi.stubGlobal('currentFrame', 128);
            proc.process([], [output]);
            expect(release).toHaveBeenCalledExactlyOnceWith(5);
            expect(strike).toHaveBeenNthCalledWith(2, 5, 91, 63);
            expect(release.mock.invocationCallOrder[0]).toBeLessThan(strike.mock.invocationCallOrder[1]!);
        } finally {
            strike.mockRestore();
            release.mockRestore();
        }
    });

    it.each([
        {
            invalidPlan: 'non-note event',
            notes: [{ type: 'scheduledHit', pad: 5, velocity: 100, note: 60, sampleFrame: 128, padParams: [] }],
        },
        {
            invalidPlan: 'descending frames',
            notes: [
                { type: 'noteOn', pad: 5, velocity: 100, note: 60, sampleFrame: 128 },
                { type: 'noteOff', pad: 5, sampleFrame: 0 },
            ],
        },
    ])('refuses a $invalidPlan in an offline plan before acknowledging it', async ({ notes }) => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        send(proc, { type: 'admit-offline-toaster-notes', notes });

        expect(proc.port.postMessage).toHaveBeenCalledTimes(2);
        expect(proc.port.postMessage).toHaveBeenNthCalledWith(2, {
            type: 'error',
            message: 'Invalid Toaster offline note plan',
        });
        const output = [new Float32Array(128), new Float32Array(128)];
        expect(proc.process([], [output])).toBe(false);
        expect(noteOnCalls).toEqual([]);
    });

    it('refuses an offline plan before initialization without an admission receipt or dispatch', async () => {
        const proc = await loadProcessor();
        send(proc, {
            type: 'admit-offline-toaster-notes',
            notes: [{ type: 'noteOn', pad: 5, velocity: 100, note: 60, sampleFrame: 0 }],
        });

        expect(proc.port.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'error',
            message: 'Toaster offline processor is unavailable',
        });
        const output = [new Float32Array(128), new Float32Array(128)];
        expect(proc.process([], [output])).toBe(false);
        expect(noteOnCalls).toEqual([]);
        expect(processCalls).toEqual([]);
    });

    it('refuses a second offline plan before rendering without another receipt or dispatch', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        send(proc, { type: 'admit-offline-toaster-notes', notes: [] });
        send(proc, {
            type: 'admit-offline-toaster-notes',
            notes: [{ type: 'noteOn', pad: 5, velocity: 100, note: 60, sampleFrame: 0 }],
        });

        expect(proc.port.postMessage).toHaveBeenCalledTimes(3);
        expect(proc.port.postMessage).toHaveBeenNthCalledWith(2, { type: 'offline-toaster-notes-admitted' });
        expect(proc.port.postMessage).toHaveBeenNthCalledWith(3, {
            type: 'error',
            message: 'Toaster offline notes were already queued',
        });
        const output = [new Float32Array(128), new Float32Array(128)];
        expect(proc.process([], [output])).toBe(false);
        expect(noteOnCalls).toEqual([]);
        expect(processCalls).toEqual([0]);
    });

    it('refuses offline notes after the first quantum even if the browser frame clock still reads zero', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([], [output]);

        send(proc, {
            type: 'admit-offline-toaster-notes',
            notes: [{ type: 'noteOn', pad: 5, velocity: 100, note: 60, sampleFrame: 0 }],
        });
        expect(proc.port.postMessage).toHaveBeenNthCalledWith(2, {
            type: 'error',
            message: 'Toaster offline notes arrived after rendering started',
        });
        expect(proc.process([], [output])).toBe(false);
        expect(noteOnCalls).toEqual([]);
    });

    it('admits an empty plan for an initialized Toaster without queuing a hit', async () => {
        const proc = await loadProcessor();
        send(proc, { type: 'init' });
        send(proc, { type: 'admit-offline-toaster-notes', notes: [] });

        expect(proc.port.postMessage).toHaveBeenNthCalledWith(2, { type: 'offline-toaster-notes-admitted' });
        const output = [new Float32Array(128), new Float32Array(128)];
        proc.process([], [output]);
        expect(noteOnCalls).toEqual([]);
    });
});
