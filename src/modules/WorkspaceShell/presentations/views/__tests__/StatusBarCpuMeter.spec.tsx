import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { StatusBar } from '../StatusBar';

const scheduled = vi.hoisted((): { tick: ((frameTime: number, deltaMs: number) => void) | null } => ({ tick: null }));

// The frame loop is the one seam: the test runs the registered tick itself.
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: {
        register: vi.fn((id: string, tick: (frameTime: number, deltaMs: number) => void) => {
            if (id.startsWith('status-')) {
                scheduled.tick = tick;
            }
        }),
        unregister: vi.fn(),
    },
}));

// The tick reads the engine before it paints the meter. An idle engine with nothing to report will do.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getEngineState: () => ({
        isReady: false,
        sampleRate: 48_000,
        state: 'suspended',
        masterGain: 1,
        currentTime: 0,
        baseLatency: 0,
        outputLatency: 0,
    }),
    getMasterPeakLevel: () => 0,
    getEngineDiagnostics: () => ({
        playback: null,
        graph: {
            trackStrips: 0,
            busStrips: 0,
            sends: 0,
            sidechains: 0,
            deviceInstances: 0,
            pendingDeviceInstances: 0,
            failedDeviceInstances: 0,
            deviceInstancesByType: {},
            deviceAudioNodes: 0,
            deviceAudioWorkletProcessors: 0,
            stripMeterWorklets: 0,
            masterMeterWorklets: 0,
            graphAudioWorkletProcessors: 0,
            workerInstances: 0,
            workerInstancesByType: {},
            adjustmentLayerBuses: 0,
            adjustmentLayerBusesByEffectType: {},
            adjustmentLayerAudioNodes: 0,
            adjustmentLayerAudioWorkletProcessors: 0,
            deviceAudioWorkletProcessorsByType: {},
            graphSlotResourcesByLoadState: {
                ready: { audioNodes: 0, audioWorkletProcessors: 0, workers: 0 },
                pending: { audioNodes: 0, audioWorkletProcessors: 0, workers: 0 },
                failed: { audioNodes: 0, audioWorkletProcessors: 0, workers: 0 },
            },
        },
        runtime: {
            trackedAudioScheduledSources: 0,
            processorLifecycle: { unmanaged: 0, continue: 0, continueIfNotQuiet: 0, tail: 0, sleep: 0 },
        },
    }),
    getEngineHealth: () => ({ dropouts: { detectedUnderrunBlocks: 0, silentFrames: 0, lastUnderrunAtFrame: 0 } }),
    collectAudioDeadlineEvidence: () => ({
        engineUnderruns: { coverage: 'observed', events: 0 },
        nativeStreamFaults: { coverage: 'observed', events: 0 },
        mainThreadLongTasks: { coverage: 'observed', events: 0 },
        loopbackDiscontinuities: { coverage: 'observed', events: 0 },
    }),
    readNativeEngineStatus: () => ({ audibleCarrier: false, diagnostics: null }),
    readNativeOutputLatency: () => null,
    refreshEngineRtDiagnostics: () => Promise.resolve(null),
}));

const FRAME_MS = 16;

describe('StatusBar UI CPU meter colour', () => {
    let now = 0;
    let idleCallback: IdleRequestCallback | null = null;
    const originalInnerWidth = window.innerWidth;

    beforeEach(() => {
        now = 0;
        idleCallback = null;
        scheduled.tick = null;
        window.innerWidth = 1440;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => {
            idleCallback = callback;
            return 1;
        });
        vi.stubGlobal('cancelIdleCallback', () => undefined);
    });

    afterEach(() => {
        window.innerWidth = originalInnerWidth;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([
        { load: 90, colour: 'danger' },
        { load: 80, colour: 'danger' },
        { load: 65, colour: 'warning' },
        { load: 50, colour: 'warning' },
        { load: 20, colour: 'success' },
    ])('paints the fill in the $colour colour alone at a load of $load', ({ load, colour }) => {
        render(
            <TooltipProvider>
                <StatusBar />
            </TooltipProvider>
        );
        const fill = screen.getByTitle(/Main-thread load estimate/).querySelector('[style*="width"]');
        const tick = scheduled.tick;
        if (fill === null || tick === null) {
            throw new Error('The CPU meter or its frame tick is missing');
        }

        // One frame that left `100 - load` percent of itself idle.
        act(() => {
            idleCallback?.({ didTimeout: false, timeRemaining: () => (FRAME_MS * (100 - load)) / 100 });
            now = FRAME_MS;
            tick(now, FRAME_MS);
        });

        expect(fill).toHaveStyle({ width: `${String(load)}%` });
        expect(Array.from(fill.classList).filter((name) => name.startsWith('bg-'))).toEqual([
            `bg-[var(--color-state-${colour})]`,
        ]);
    });
});
