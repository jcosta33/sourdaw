import { describe, expect, it, vi } from 'vitest';

import { deferOfflineVoiceCreation } from '../deferOfflineVoiceCreation';

/** The time the frame scheduler is asked to build a voice starting at `start`, or `undefined` when it is built at once. */
function voiceCreationTime(start: number): number | undefined {
    const scheduleFrame = vi.fn();
    deferOfflineVoiceCreation(scheduleFrame)(start, vi.fn());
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
    it('builds a voice at once when it starts in the first second and a half', () => {
        const scheduleFrame = vi.fn();
        const create = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame)(0.2, create);
        deferOfflineVoiceCreation(scheduleFrame)(1, create);

        expect(create).toHaveBeenCalledTimes(2);
        expect(scheduleFrame).not.toHaveBeenCalled();
    });

    it('queues a later voice at its grid point and builds it when the scheduler runs it', () => {
        const scheduleFrame = vi.fn();
        const create = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame)(5, create);

        expect(create).not.toHaveBeenCalled();
        expect(scheduleFrame).toHaveBeenCalledWith(3.5, create);
    });

    it('queues a voice starting exactly on a grid point one window and a half ahead of it', () => {
        const scheduleFrame = vi.fn();

        deferOfflineVoiceCreation(scheduleFrame)(10.5, vi.fn());

        expect(scheduleFrame).toHaveBeenCalledWith(9.5, expect.any(Function));
    });

    it('queues a voice that starts just before the end of a render, ahead of the end', () => {
        const scheduleFrame = vi.fn();
        const renderSeconds = 20;

        deferOfflineVoiceCreation(scheduleFrame)(renderSeconds - 0.001, vi.fn());

        const [time] = scheduleFrame.mock.calls[0] as [number];
        expect(time).toBeLessThan(renderSeconds - 0.5);
    });

    it('builds every voice at once with no frame scheduler', () => {
        const create = vi.fn();

        deferOfflineVoiceCreation(undefined)(30, create);

        expect(create).toHaveBeenCalledTimes(1);
    });
});
