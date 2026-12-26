import { describe, expect, it, vi } from 'vitest';

import { resolveOfflineSuspendPoint } from '../../../repositories/offlineScheduler/resolveOfflineSuspendPoint';
import { checkpointSegmentFrames } from '../checkpointSegmentFrames';
import { deferOfflineVoiceCreation } from '../deferOfflineVoiceCreation';
import { planCheckpointSeconds } from '../planCheckpointSeconds';

const SAMPLE_RATE = 48_000;

/** The time the frame scheduler is asked to build a voice starting at `start`, or `undefined` when it is built at once. */
function voiceCreationTime(start: number, sampleRate = SAMPLE_RATE): number | undefined {
    const scheduleFrame = vi.fn();
    deferOfflineVoiceCreation(scheduleFrame, sampleRate)(start, vi.fn());
    return (scheduleFrame.mock.calls[0] as [number] | undefined)?.[0];
}

describe('voiceCreationTime', () => {
    it.each([
        // [start, creation]: the grid point (k + 0.5) in [start - 1.5, start - 0.5).
        [1.5, 0.5],
        [1.51, 0.5],
        [2, 0.5],
        [2.01, 1.5],
        [2.49, 1.5],
        [2.5, 1.5],
        [5, 3.5],
        [5.2, 4.5],
        [30, 28.5],
        [100.5, 99.5],
    ])('creates a voice starting at %f s at %f s', (start, creation) => {
        expect(voiceCreationTime(start)).toBe(creation);
    });

    it('treats a start on an exact window multiple at 88.2 kHz as that window', () => {
        const sampleRate = 88_200;
        const windowFrames = checkpointSegmentFrames(sampleRate);
        expect(windowFrames).toBe(88_192);
        const windowSeconds = windowFrames / sampleRate;
        const startTime = (17 * windowFrames) / sampleRate;

        expect(voiceCreationTime(startTime, sampleRate)).toBe((17 - 1.5) * windowSeconds);
    });

    it.each([1.2, 1.5, 2.5, 5, 5.5, 7.77, 123.456])(
        'puts the creation of a voice starting at %f s on the half-second grid, 0.5 to 1.5 s early',
        (start) => {
            const creation = voiceCreationTime(start) ?? Number.NaN;

            expect(creation).toBeGreaterThanOrEqual(start - 1.5);
            expect(creation).toBeLessThan(start - 0.5);
            expect((creation - 0.5) % 1).toBe(0);
        }
    );
});

describe('deferOfflineVoiceCreation', () => {
    it('builds a voice at once when it starts within one window', () => {
        const scheduleFrame = vi.fn();
        const create = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame, SAMPLE_RATE)(0.2, create);
        deferOfflineVoiceCreation(scheduleFrame, SAMPLE_RATE)(1, create);

        expect(create).toHaveBeenCalledTimes(2);
        expect(scheduleFrame).not.toHaveBeenCalled();
    });

    it('queues a later voice at its grid point and builds it when the scheduler runs it', () => {
        const scheduleFrame = vi.fn();
        const create = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame, SAMPLE_RATE)(5, create);

        expect(create).not.toHaveBeenCalled();
        expect(scheduleFrame).toHaveBeenCalledWith(3.5, create);
    });

    it('queues a voice starting exactly on a grid point one window ahead of it', () => {
        const scheduleFrame = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame, SAMPLE_RATE)(10.5, vi.fn());

        expect(scheduleFrame).toHaveBeenCalledWith(9.5, expect.any(Function));
    });

    it('queues a voice that starts just before the end of a render, ahead of the end', () => {
        const scheduleFrame = vi.fn();
        const renderSeconds = 20;

        deferOfflineVoiceCreation(scheduleFrame, SAMPLE_RATE)(renderSeconds - 0.001, vi.fn());

        const [time] = scheduleFrame.mock.calls[0] as [number];
        expect(time).toBeLessThan(renderSeconds - 0.5);
    });

    it('builds every voice at once with no frame scheduler', () => {
        const create = vi.fn();

        deferOfflineVoiceCreation(undefined, SAMPLE_RATE)(30, create);

        expect(create).toHaveBeenCalledTimes(1);
    });
});

describe('creation suspends against render checkpoints', () => {
    const SPAN_SECONDS = 1300;

    // Every 0.25 s, plus the half-second points and a hair either side of them.
    const starts: number[] = [];
    for (let quarter = 0; quarter <= SPAN_SECONDS * 4; quarter += 1) {
        starts.push(quarter / 4);
    }
    for (let second = 0; second <= SPAN_SECONDS; second += 1) {
        starts.push(second + 0.5, second + 0.5 + 1e-4, second + 0.5 - 1e-4);
    }

    function quantisedFrame(time: number, sampleRate: number): number {
        return resolveOfflineSuspendPoint(time, sampleRate).frame;
    }

    it.each([44_100, 48_000, 88_200])('never creates a voice on a checkpoint quantum at %d Hz', (sampleRate) => {
        const checkpointFrames = new Set(
            planCheckpointSeconds({ durationSeconds: SPAN_SECONDS + 10, segmentSeconds: 1, sampleRate }).map((time) =>
                quantisedFrame(time, sampleRate)
            )
        );
        const collisions = new Set<string>();
        for (const start of starts) {
            const creation = voiceCreationTime(start, sampleRate);
            if (creation !== undefined && checkpointFrames.has(quantisedFrame(creation, sampleRate))) {
                collisions.add(`voice start ${start} s, creation ${creation} s`);
            }
        }

        expect([...collisions].slice(0, 5)).toEqual([]);
    });
});
