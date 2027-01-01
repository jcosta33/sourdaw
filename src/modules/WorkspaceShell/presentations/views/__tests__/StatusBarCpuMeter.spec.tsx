import { Profiler } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { StatusBar } from '../StatusBar';

const scheduled = vi.hoisted((): { tick: ((frameTime: number, deltaMs: number) => void) | null } => ({ tick: null }));
const engine = vi.hoisted((): { state: AudioContextState } => ({ state: 'suspended' }));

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
        state: engine.state,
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

describe('StatusBar frame tick', () => {
    let now = 0;
    let idleCallback: IdleRequestCallback | null = null;

    beforeEach(() => {
        now = 0;
        idleCallback = null;
        scheduled.tick = null;
        engine.state = 'suspended';
        transportStore.set(defaultTransportState);
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => {
            idleCallback = callback;
            return 1;
        });
        vi.stubGlobal('cancelIdleCallback', () => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    const renderStatusBar = (onRender: () => void = () => {}) =>
        render(
            <TooltipProvider>
                <Profiler id="status-bar" onRender={onRender}>
                    <StatusBar />
                </Profiler>
            </TooltipProvider>
        );

    const openAudioStatus = (): HTMLElement => {
        fireEvent.click(screen.getByRole('button', { name: /^Audio / }));
        return screen.getByRole('dialog', { name: 'Audio status' });
    };

    /** One frame that left `100 - load` percent of itself idle, `elapsed` after the one before. */
    const runFrame = (load: number, elapsed = FRAME_MS): void => {
        act(() => {
            idleCallback?.({ didTimeout: false, timeRemaining: () => (FRAME_MS * (100 - load)) / 100 });
            now += elapsed;
            scheduled.tick?.(now, elapsed);
        });
    };

    it.each([
        { load: 90, colour: 'danger' },
        { load: 80, colour: 'danger' },
        { load: 65, colour: 'warning' },
        { load: 50, colour: 'warning' },
        { load: 20, colour: 'success' },
    ])('paints the fill in the $colour colour alone at a load of $load', ({ load, colour }) => {
        renderStatusBar();
        openAudioStatus();
        const fill = screen.getByTitle(/Main-thread load estimate/).querySelector('[style*="width"]');
        if (fill === null) {
            throw new Error('The CPU meter is missing');
        }

        runFrame(load);

        expect(fill).toHaveStyle({ width: `${String(load)}%` });
        expect(Array.from(fill.classList).filter((name) => name.startsWith('bg-'))).toEqual([
            `bg-[var(--color-state-${colour})]`,
        ]);
    });

    it('shows a busy main thread on the bar itself while the card is closed', () => {
        renderStatusBar();
        const alert = screen.getByTestId('status-cpu-alert');
        expect(alert).not.toBeVisible();

        runFrame(90);

        expect(alert).toBeVisible();
        expect(alert).toHaveTextContent('UI CPU 90%');
    });

    it('fills a card opened between frames on the next one', () => {
        renderStatusBar();
        runFrame(20);
        const card = openAudioStatus();
        expect(card).not.toHaveTextContent('48 kHz');

        runFrame(20);

        expect(card).toHaveTextContent('Audio ready');
        expect(card).toHaveTextContent('48 kHz');
        expect(card).toHaveTextContent('0.0 ms');
        expect(card).toHaveTextContent('20%');
    });

    it('keeps the key word on the engine a person hears as it changes', () => {
        renderStatusBar();
        runFrame(0);
        const key = screen.getByRole('button', { name: 'Audio ready' });

        engine.state = 'running';
        runFrame(0);
        expect(key).toHaveAccessibleName('Audio running');

        engine.state = 'closed';
        runFrame(0);
        expect(key).toHaveAccessibleName('Audio stopped');
    });

    it('tells what to do in the open card only while there is something to do, outside any live region', () => {
        renderStatusBar();
        openAudioStatus();
        const help = screen.getByTestId('status-engine-help');
        expect(help).not.toBeVisible();

        engine.state = 'closed';
        runFrame(0);
        expect(help).toBeVisible();
        expect(help).toHaveTextContent('Save your project, then reload the page.');
        expect(help.closest('[role="status"], [aria-live]')).toBeNull();

        const changes = new MutationObserver(() => undefined);
        changes.observe(help, { attributes: true, childList: true, characterData: true, subtree: true });
        runFrame(0);
        expect(changes.takeRecords()).toEqual([]);
        changes.disconnect();

        engine.state = 'running';
        runFrame(0);
        expect(help).not.toBeVisible();
        expect(help).toHaveTextContent('');

        // Hidden is where writing the same value again would show up as a change.
        changes.observe(help, { attributes: true, childList: true, characterData: true, subtree: true });
        runFrame(0);
        expect(changes.takeRecords()).toEqual([]);
        changes.disconnect();
    });

    it('waits for a context to wake after Play before asking for Stop then Play', () => {
        renderStatusBar();
        openAudioStatus();
        const help = screen.getByTestId('status-engine-help');
        runFrame(0);
        const key = screen.getByRole('button', { name: 'Audio ready' });

        transportStore.set({ ...defaultTransportState, isPlaying: true });
        runFrame(0);
        expect(key).toHaveAccessibleName('Audio ready');
        expect(help).toHaveTextContent('It starts when you press Play.');

        runFrame(0, 300);
        expect(key).toHaveAccessibleName('Audio starting');
        expect(help).not.toBeVisible();

        runFrame(0, 2_700);
        expect(key).toHaveAccessibleName('Audio suspended');
        expect(help).toHaveTextContent('Press Stop, then Play, to start the sound again.');
    });

    it('says the true state in the tooltip while the word is held', () => {
        renderStatusBar();
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        engine.state = 'running';
        runFrame(0);
        const key = screen.getByRole('button', { name: 'Audio running' });

        engine.state = 'suspended';
        runFrame(0);

        expect(key).toHaveAccessibleName('Audio running');
        expect(key.getAttribute('title')).toMatch(/^Engine: Web Audio suspended/);
    });

    it('renders nothing in React over many frames, with the card open', async () => {
        const onRender = vi.fn();
        renderStatusBar(onRender);
        const card = openAudioStatus();
        // Lets the popover settle its position, so that only the frames are counted.
        await act(async () => {});
        runFrame(0);
        onRender.mockClear();
        const drawnFirst = card.textContent;

        for (let frame = 0; frame < 120; frame++) {
            engine.state = frame % 2 === 0 ? 'running' : 'suspended';
            runFrame(frame % 100);
        }

        // The frames did write, so React was given the chance to render and did not.
        expect(card.textContent).not.toBe(drawnFirst);
        expect(onRender).not.toHaveBeenCalled();
    });
});
