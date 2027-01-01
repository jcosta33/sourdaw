import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_OFFLINE_FRAMES } from '../../../repositories/clampRenderFrameCount';
import { getOutputRouteDelayMs } from '../../latencyCompensation/compensation/getOutputRouteDelayMs';
import { getPrintedLatencyShift } from '../../latencyCompensation/compensation/getPrintedLatencyShift';
import { type LatencyCompensationInput } from '../../latencyCompensation/compensation/LatencyCompensationInput';
import { roundRouteDelayToWholeFrames } from '../../latencyCompensation/compensation/roundRouteDelayToWholeFrames';
import { planPrintedLatencyFrames } from '../planPrintedLatencyFrames';

const SAMPLE_RATE = 44_100;

/** A session `depthMs` deep through `deepest`; `plain` is held back that long and carries no latency of its own. */
function latencyReading(depthMs = 250): LatencyCompensationInput {
    const track = (id: string, deviceIds: string[]) => ({
        id,
        outputId: 'hw_out',
        sends: [],
        devices: deviceIds.map((deviceId) => ({
            id: deviceId,
            name: deviceId,
            type: 'knead',
            bypassed: false,
            parameterValues: {},
        })),
    });
    return {
        tracks: [track('plain', []), track('deepest', ['deepest-device'])],
        routes: [],
        deviceLatencyMs: new Map([['deepest-device', depthMs]]),
    };
}

describe('planPrintedLatencyFrames', () => {
    let onWarning: ReturnType<typeof vi.fn<(message: string) => void>>;

    beforeEach(() => {
        onWarning = vi.fn<(message: string) => void>();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('is the frames of the delay the strip carries, read from the given device latencies', () => {
        const frames = planPrintedLatencyFrames({
            trackId: 'plain',
            latency: latencyReading(),
            sampleRate: SAMPLE_RATE,
            baseFrameCount: 88_200,
            onWarning,
        });

        expect(frames).toBe(Math.round(0.25 * SAMPLE_RATE));
        expect(onWarning).not.toHaveBeenCalled();
    });

    it.each([
        { depthMs: 6, exactFrames: 264.6, frames: 265 },
        { depthMs: 6.2, exactFrames: 273.42, frames: 273 },
    ])(
        'rounds a $depthMs ms delay, $exactFrames frames at 44.1 kHz, to the nearest frame ($frames)',
        ({ depthMs, frames }) => {
            const planned = planPrintedLatencyFrames({
                trackId: 'plain',
                latency: latencyReading(depthMs),
                sampleRate: SAMPLE_RATE,
                baseFrameCount: 88_200,
                onWarning,
            });

            expect(planned).toBe(frames);
        }
    );

    it('is zero for a strip that is already the deepest of a session with no latency', () => {
        const frames = planPrintedLatencyFrames({
            trackId: 'plain',
            latency: { tracks: [], routes: [], deviceLatencyMs: new Map() },
            sampleRate: SAMPLE_RATE,
            baseFrameCount: 88_200,
            onWarning,
        });

        expect(frames).toBe(0);
    });

    it('cuts a delay that does not fit under the renderer cap to the room left, and says so', () => {
        const frames = planPrintedLatencyFrames({
            trackId: 'plain',
            latency: latencyReading(),
            sampleRate: SAMPLE_RATE,
            baseFrameCount: MAX_OFFLINE_FRAMES - 1_000,
            onWarning,
        });

        expect(frames).toBe(1_000);
        expect(onWarning).toHaveBeenCalledOnce();
    });

    it.each([44_100, 48_000])(
        'sums rounded base frames and rounded output route-delay frames at %i Hz (zero 1-sample drift)',
        (rate) => {
            const makeDevice = (id: string) => ({
                id,
                name: id,
                type: 'knead',
                bypassed: false,
                parameterValues: {},
            });
            const latency: LatencyCompensationInput = {
                tracks: [
                    { id: 'deepest', outputId: 'hw_out', sends: [], devices: [makeDevice('dev-deep')] },
                    {
                        id: 'target',
                        outputId: 'hw_out',
                        sends: [{ busId: 'fx-bus', level: 1, preFader: false }],
                        devices: [],
                    },
                    { id: 'fx-bus', outputId: 'hw_out', sends: [], devices: [makeDevice('dev-bus')] },
                ],
                routes: [],
                deviceLatencyMs: new Map([
                    ['dev-deep', 10.01],
                    ['dev-bus', 0.0105],
                ]),
            };

            const baseSeconds = getPrintedLatencyShift('target', latency, undefined, {
                includeOutputRouteDelay: false,
            });
            const expectedBaseFrames = Math.max(0, Math.round(baseSeconds * rate));
            const expectedRouteFrames = roundRouteDelayToWholeFrames(
                getOutputRouteDelayMs('target', latency),
                rate
            ).frames;

            const planned = planPrintedLatencyFrames({
                trackId: 'target',
                latency,
                sampleRate: rate,
                baseFrameCount: rate,
                onWarning,
            });

            expect(planned).toBe(expectedBaseFrames + expectedRouteFrames);
        }
    );
});
