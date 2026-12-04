import { describe, expect, it } from 'vitest';

import { isOfflineDeviceLatencyMismatchError } from '../../../errors/OfflineDeviceLatencyMismatchError';
import { assertCompensatedDeviceLatency } from '../assertCompensatedDeviceLatency';

const DEVICE = { id: 'grinder-1', type: 'grinder', name: 'Grinder' } as const;

/** The figure a render resolves a device to: its engine's frames, held in milliseconds. */
function resolvedMs(frames: number, sampleRate: number): number {
    return (frames / sampleRate) * 1000;
}

function check(compensatedMs: number | undefined, reportedFrames: number | undefined, sampleRate: number): void {
    assertCompensatedDeviceLatency({
        device: DEVICE,
        strategy: { offlineLatencySamples: reportedFrames },
        sampleRate,
        deviceLatencyMs: compensatedMs === undefined ? undefined : new Map([[DEVICE.id, compensatedMs]]),
        trackLabel: 'Guitar',
    });
}

function refusal(compensatedMs: number, reportedFrames: number, sampleRate: number): unknown {
    try {
        check(compensatedMs, reportedFrames, sampleRate);
    } catch (error) {
        return error;
    }
    return null;
}

describe('assertCompensatedDeviceLatency', () => {
    // Held in milliseconds, these frame counts come back a hair under or over the whole frame:
    // flooring breaks 3, 6, 12, 24 and 31, ceiling breaks 13, 26, 52, 57 and 65.
    it.each([3, 6, 12, 13, 24, 26, 31, 52, 57, 65])(
        'builds a device whose %i frames at 44.1 kHz the render resolved to the same figure',
        (frames) => {
            expect(() => check(resolvedMs(frames, 44_100), frames, 44_100)).not.toThrow();
        }
    );

    it.each([
        { reportedFrames: 241, compensatedFrames: 240 },
        { reportedFrames: 239, compensatedFrames: 240 },
    ])(
        'refuses a device that reports $reportedFrames frames against $compensatedFrames compensated',
        ({ reportedFrames, compensatedFrames }) => {
            const error = refusal(resolvedMs(compensatedFrames, 48_000), reportedFrames, 48_000);

            expect(isOfflineDeviceLatencyMismatchError(error)).toBe(true);
            expect(error).toMatchObject({ deviceId: DEVICE.id, compensatedFrames, reportedFrames });
        }
    );

    it('builds a device that reports exactly the compensated frames', () => {
        expect(refusal(resolvedMs(240, 48_000), 240, 48_000)).toBeNull();
    });

    it('refuses a reporting device the render compensated by nothing', () => {
        const error = refusal(0, 240, 48_000);

        expect(error).toMatchObject({ compensatedFrames: 0, reportedFrames: 240 });
    });

    it('leaves alone a device that reports no offline latency, and a chain handed no figures', () => {
        expect(() => check(resolvedMs(240, 48_000), undefined, 48_000)).not.toThrow();
        expect(() => check(undefined, 240, 48_000)).not.toThrow();
    });
});
