import { render, screen, fireEvent, createEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { useStore } from '#/infra/store/useStore';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { getWarpState, trackStore, type Clip } from '#/modules/Arrangement/stores';
import {
    addManualWarpMarker,
    commitWarpMarkerBeatDrag,
    disableWarp,
    enableWarp,
    normalizeClip,
    normalizeTrack,
    relinkClipAudioSource,
    removeWarpMarker,
    replaceClipAudioBuffer,
    reverseClip,
    setStretchMode,
} from '#/modules/Arrangement/useCases';
import { audioToMidi } from '#/modules/AudioAnalysis/useCases';
import {
    decodeAudioFile,
    discardDecodedAudioFile,
    getCachedAudioBuffer,
    getCachedAudioBufferWaveformPeaks,
} from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { arrangementStore } from '#/modules/Project/stores';
import {
    captureArrangementMediaAuthority,
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
    verifyAudioBufferReferences,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { WaveformEditor } from '../WaveformEditor';

const original_canvas_get_context_descriptor = Object.getOwnPropertyDescriptor(
    HTMLCanvasElement.prototype,
    'getContext'
);
const original_client_width_descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
const original_client_height_descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

function restore_property_descriptor(
    target: object,
    propertyKey: string,
    descriptor: PropertyDescriptor | undefined
): void {
    if (descriptor) {
        Object.defineProperty(target, propertyKey, descriptor);
        return;
    }
    Reflect.deleteProperty(target, propertyKey);
}

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        min,
        max,
        step,
        className,
        'aria-label': ariaLabel,
    }: {
        value: number[];
        onValueChange: (v: number[]) => void;
        min?: number;
        max?: number;
        step?: number;
        className?: string;
        'aria-label'?: string;
    }) => (
        <input
            type="range"
            value={value[0]}
            min={min}
            max={max}
            step={step}
            className={className}
            aria-label={ariaLabel}
            onChange={(event) => onValueChange([Number(event.target.value)])}
        />
    ),
}));

vi.mock('#/components/ui/disabled-feature-wrapper', () => ({
    DisabledFeatureWrapper: ({
        children,
        disabled,
        reason,
    }: {
        children: (disabled: boolean) => React.ReactNode;
        disabled: boolean;
        reason: string;
    }) => (
        // jsdom is the web runtime, so the real wrapper would disable AI Denoise; keep it clickable here.
        <div data-disabled={disabled} data-reason={reason}>
            {children(false)}
        </div>
    ),
}));

vi.mock('#/components/daw/DawControlStrip', () => ({
    DawControlStrip: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: (string | undefined | null | false | Record<string, boolean>)[]) => {
        const classes: string[] = [];
        for (const input of inputs) {
            if (typeof input === 'string') {
                classes.push(input);
            } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
                for (const [key, value] of Object.entries(input)) {
                    if (value) {
                        classes.push(key);
                    }
                }
            }
        }
        return classes.join(' ');
    },
}));

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: vi.fn(() => '#151515'),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    decodeAudioFile: vi.fn(),
    discardDecodedAudioFile: vi.fn(),
    getCachedAudioBuffer: vi.fn(() => null),
    getCachedAudioBufferWaveformPeaks: vi.fn(() => new Float32Array([0.35, 0.15])),
    isDesktopRuntime: vi.fn(() => false),
}));

const mockTrackState = vi.hoisted(() => ({
    value: { tracks: [] as Array<{ id: string; kind: string; activeAlternativeId?: string; clips: Clip[] }> },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return mockTrackState.value;
        },
        getSnapshot: () => mockTrackState.value,
        subscribe: vi.fn<typeof trackStore.subscribe>((_callback) => () => {}),
        subscribeReact: vi.fn(() => () => {}),
    },
    defaultTrackState: { tracks: [] },
    getWarpState: vi.fn(() => ({ enabled: false, markers: [], stretchMode: 'phase-vocoder', originalTempo: null })),
    warpStates: new Map(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    replaceClipAudioBuffer: vi.fn(),
    relinkClipAudioSource: vi.fn(),
    normalizeClip: vi.fn(),
    reverseClip: vi.fn(),
    addManualWarpMarker: vi.fn(),
    commitWarpMarkerBeatDrag: vi.fn(() => Promise.resolve()),
    removeWarpMarker: vi.fn(),
    setStretchMode: vi.fn(),
    disableWarp: vi.fn(),
    enableWarp: vi.fn(),
}));

vi.mock('#/modules/AiGeneration/useCases', () => ({
    handleAiDenoiseClip: vi.fn(() => Promise.resolve()),
    handleGenerateMidiPrompt: vi.fn(),
    removeTask: vi.fn(),
    cancelProcessingTask: vi.fn(),
    toggleAiPanel: vi.fn(),
    getAiMidiHandlers: vi.fn(),
    applyChordProgressionToTrack: vi.fn(),
    applyDrumPatternToTrack: vi.fn(),
    applyMelodyToTrack: vi.fn(),
    generateMidiVariations: vi.fn(),
    getGenerationHandlers: vi.fn(),
    denoiseAudio: vi.fn(),
}));

const projectEpoch = vi.hoisted(() => {
    let epoch = 0;
    let latest: { isCurrent: () => boolean } | null = null;
    const makeAuthority = () => {
        const capturedEpoch = epoch;
        return { isCurrent: () => epoch === capturedEpoch };
    };
    return {
        advance: () => {
            epoch += 1;
        },
        capture: vi.fn(() => {
            latest = makeAuthority();
            return latest;
        }),
        currentAuthority: makeAuthority,
        latest: () => latest,
        reset: () => {
            epoch = 0;
            latest = null;
        },
    };
});
vi.mock('#/modules/Project/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Project/useCases')>();
    return {
        ...actual,
        captureArrangementMediaAuthority: vi.fn(() => {
            const authority = actual.captureArrangementMediaAuthority();
            const project = projectEpoch.capture();
            return {
                isCurrent: () => project.isCurrent() && authority.isCurrent(),
                dispose: authority.dispose,
            };
        }),
        verifyAudioBufferReferences: vi.fn(),
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioAnalysis/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioAnalysis/useCases')>()),
    audioToMidi: vi.fn(),
}));

// Every clip this spec renders carries an analysed pitch contour. Pitch editing
// is Knead mode's job, and the waveform surface must be indifferent to it: the
// retired waveform-mode pitch overlay turned "this clip has a contour" into
// "this clip's waveform is dead". Serving a populated contour here is what makes
// that regression reachable — an empty one exercises nothing.
vi.mock('#/modules/Knead/stores', () => {
    const kneadStateWithContour = {
        activeClipId: null,
        clips: {},
        contours: {
            'clip-1': {
                points: [
                    { time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true },
                    { time_ms: 300, frequency_hz: 220, confidence: 0.9, voiced: true },
                ],
                sample_rate: 48000,
                hop_size: 256,
            },
        },
        isAnalyzing: false,
        analysisProgress: 0,
    };
    return {
        kneadStore: {
            get value() {
                return kneadStateWithContour;
            },
            getSnapshot: () => kneadStateWithContour,
            subscribe: vi.fn(() => () => {}),
            subscribeReact: vi.fn(() => () => {}),
            set: vi.fn(),
        },
        defaultKneadState: kneadStateWithContour,
    };
});

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => defaultValue),
}));

const firstEnabledMenuEntry = (menu: HTMLElement): HTMLElement => {
    const entries = Array.from(
        menu.querySelectorAll<HTMLElement>(
            'button, a[href], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'
        )
    );
    const entry = entries.find(
        (candidate) => !candidate.hasAttribute('disabled') && candidate.getAttribute('aria-disabled') !== 'true'
    );
    if (!entry) {
        throw new Error('Expected the menu to have an enabled entry');
    }
    return entry;
};

describe('WaveformEditor', () => {
    const defaultProps = {
        clipId: 'clip-1',
    };

    const decodedAudioBuffer = (): AudioBuffer => ({
        numberOfChannels: 1,
        length: 4,
        sampleRate: 48_000,
        getChannelData: () => new Float32Array(4),
        copyFromChannel: () => {},
        copyToChannel: () => {},
        duration: 4 / 48_000,
    });

    const audioBufferOfSeconds = (seconds: number): AudioBuffer => ({
        ...decodedAudioBuffer(),
        length: seconds * 48_000,
        duration: seconds,
    });

    const audioClip = (overrides: Partial<Clip> = {}): Clip => ({
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
        ...overrides,
    });

    const showClipsInStore = (clips: Clip[]): void => {
        const track = normalizeTrack({ id: 'track-1', name: 'Track', kind: 'audio', clips });
        vi.mocked(useStore).mockImplementation((store: unknown, defaultValue: unknown) =>
            store === trackStore ? { tracks: [track], selectedTrackId: null, ghostClips: [] } : defaultValue
        );
    };

    const stubCanvasContext = () => {
        const context = {
            fillStyle: '',
            setTransform: vi.fn(),
            clearRect: vi.fn(),
            save: vi.fn(),
            translate: vi.fn(),
            restore: vi.fn(),
            fillRect: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            stroke: vi.fn(),
            closePath: vi.fn(),
            fill: vi.fn(),
            setLineDash: vi.fn(),
            fillText: vi.fn(),
            arc: vi.fn(),
            measureText: vi.fn(() => ({ width: 30 })),
        };
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
            configurable: true,
            value: vi.fn((contextId: string) => (contextId === '2d' ? context : null)),
        });
        return context;
    };

    const sizeElements = (width: number, height: number): void => {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width });
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => height });
    };

    const scrollWaveformTo = (scrollLeft: number): void => {
        const scroller = screen.getByLabelText('Waveform editor').parentElement?.parentElement as HTMLElement;
        Object.defineProperty(scroller, 'scrollLeft', { configurable: true, writable: true, value: scrollLeft });
        fireEvent.scroll(scroller);
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        vi.mocked(useStore).mockImplementation((_store: unknown, defaultValue: unknown) => defaultValue);
        projectEpoch.reset();
        mockTrackState.value = { tracks: [] };
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        arrangementStore.set({ arrangements: [], activeArrangementId: 'arr-a' });
        vi.mocked(relinkClipAudioSource).mockResolvedValue({ status: 'relinked', relinkedClipIds: ['clip-1'] });
    });

    afterEach(() => {
        restore_property_descriptor(HTMLCanvasElement.prototype, 'getContext', original_canvas_get_context_descriptor);
        restore_property_descriptor(HTMLElement.prototype, 'clientWidth', original_client_width_descriptor);
        restore_property_descriptor(HTMLElement.prototype, 'clientHeight', original_client_height_descriptor);
    });

    it('should render without crashing', () => {
        render(<WaveformEditor {...defaultProps} />);
        expect(screen.getByLabelText('Waveform zoom')).toBeInTheDocument();
    });

    it('should render zoom slider', () => {
        render(<WaveformEditor {...defaultProps} />);
        expect(screen.getByLabelText('Waveform zoom')).toBeInTheDocument();
    });

    it('should render warp toggle button', () => {
        render(<WaveformEditor {...defaultProps} />);
        expect(screen.getByLabelText('Toggle warp mode')).toBeInTheDocument();
    });

    it('should enable warp when the warp toggle is clicked while disabled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: false,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.click(screen.getByLabelText('Toggle warp mode'));

        expect(vi.mocked(enableWarp)).toHaveBeenCalledWith('clip-1');
        expect(vi.mocked(disableWarp)).not.toHaveBeenCalled();
    });

    it('should disable warp when the warp toggle is clicked while enabled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.click(screen.getByLabelText('Toggle warp mode'));

        expect(vi.mocked(disableWarp)).toHaveBeenCalledWith('clip-1');
        expect(vi.mocked(enableWarp)).not.toHaveBeenCalled();
    });

    // audit M-249 — ClipView renders this editor without a `key`, so selecting a
    // different clip reuses the instance and the once-seeded `warpState` describes
    // the clip the editor mounted with rather than the clip on screen.
    describe('warp state across clip switches (audit M-249)', () => {
        // The file-level `beforeEach` is `vi.clearAllMocks()`, which clears calls but
        // keeps implementations, so a `mockImplementation` installed here would stay
        // installed for every later test in the file and silently change what they
        // exercise. Put the module mock's own default back after each of these.
        afterEach(() => {
            vi.mocked(getWarpState).mockImplementation(() => ({
                enabled: false,
                markers: [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            }));
        });

        it('reads the newly selected clip marker count, not the count it mounted with', () => {
            // Both clips are warped, so the marker readout stays rendered across the
            // switch: only a re-read of the new clip can change the string.
            vi.mocked(getWarpState).mockImplementation((clipId: string) => {
                if (clipId === 'clip-a') {
                    return {
                        enabled: true,
                        markers: [
                            { id: 'marker-a1', originalBeat: 1, warpedBeat: 1 },
                            { id: 'marker-a2', originalBeat: 2, warpedBeat: 2.5 },
                            { id: 'marker-a3', originalBeat: 3, warpedBeat: 4 },
                        ],
                        stretchMode: 'repitch',
                        originalTempo: 120,
                    };
                }
                return {
                    enabled: true,
                    markers: [{ id: 'marker-b1', originalBeat: 8, warpedBeat: 9 }],
                    stretchMode: 'repitch',
                    originalTempo: 90,
                };
            });

            const { rerender } = render(<WaveformEditor clipId="clip-a" />);
            expect(screen.getByText('3 markers')).toBeInTheDocument();

            rerender(<WaveformEditor clipId="clip-b" />);

            expect(screen.getByText('1 marker')).toBeInTheDocument();
        });

        it('routes the first toggle after a switch into enableWarp when the new clip is unwarped', () => {
            vi.mocked(getWarpState).mockImplementation((clipId: string) => {
                if (clipId === 'clip-a') {
                    return {
                        enabled: true,
                        markers: [{ id: 'marker-a1', originalBeat: 1, warpedBeat: 1 }],
                        stretchMode: 'repitch',
                        originalTempo: 120,
                    };
                }
                return { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null };
            });

            const { rerender } = render(<WaveformEditor clipId="clip-a" />);
            rerender(<WaveformEditor clipId="clip-b" />);

            expect(screen.getByLabelText('Toggle warp mode')).toHaveAttribute('aria-pressed', 'false');

            fireEvent.click(screen.getByLabelText('Toggle warp mode'));

            expect(vi.mocked(enableWarp)).toHaveBeenCalledWith('clip-b');
            expect(vi.mocked(disableWarp)).not.toHaveBeenCalled();
        });

        it('routes the first toggle after a switch into disableWarp when the new clip is already warped', () => {
            vi.mocked(getWarpState).mockImplementation((clipId: string) => {
                if (clipId === 'clip-a') {
                    return { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null };
                }
                return {
                    enabled: true,
                    markers: [{ id: 'marker-b1', originalBeat: 2, warpedBeat: 2 }],
                    stretchMode: 'repitch',
                    originalTempo: 90,
                };
            });

            const { rerender } = render(<WaveformEditor clipId="clip-a" />);
            rerender(<WaveformEditor clipId="clip-b" />);

            expect(screen.getByLabelText('Toggle warp mode')).toHaveAttribute('aria-pressed', 'true');

            fireEvent.click(screen.getByLabelText('Toggle warp mode'));

            expect(vi.mocked(disableWarp)).toHaveBeenCalledWith('clip-b');
            expect(vi.mocked(enableWarp)).not.toHaveBeenCalled();
        });

        it('accepts the first double-click on the new clip after a marker drag on the previous one', () => {
            // Both clips are warped, so `handleDoubleClick`'s `!warpState.enabled`
            // guard is satisfied either way: only the latched drag flag can swallow
            // the double-click, which isolates this to the didDragRef reset.
            vi.mocked(getWarpState).mockImplementation((clipId: string) => {
                if (clipId === 'clip-a') {
                    return {
                        enabled: true,
                        markers: [{ id: 'marker-a1', originalBeat: 0.5, warpedBeat: 1 }],
                        stretchMode: 'repitch',
                        originalTempo: 120,
                    };
                }
                return { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: 90 };
            });

            const { rerender } = render(<WaveformEditor clipId="clip-a" />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();

            // Drag clip-a's marker past the 4px threshold that latches didDragRef.
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
                clipId: 'clip-a',
                markerId: 'marker-a1',
                warpedBeat: 2.1,
            });

            rerender(<WaveformEditor clipId="clip-b" />);
            fireEvent.doubleClick(canvas, { clientX: 80, clientY: 60 });

            expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-b', beat: 2 });
        });
    });

    it('offers no warp stretch-mode button while repitch is the only executor', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 1, warpedBeat: 1 }],
            stretchMode: 'repitch',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        // The warp-enabled strip renders — its marker readout only exists on
        // this branch, so the absences below are real, not a missing subtree.
        expect(screen.getByText('1 marker')).toBeInTheDocument();

        // The strip renders from STRETCH_MODES alone: the canonical executor
        // labels, and never the pre-ADR 0024 names — `texture` was dropped
        // outright and the other two survive only under their canonical ids.
        for (const label of ['Repitch', 'Phase-vocoder', 'WSOLA', 'Complex', 'Texture', 'Beats']) {
            expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
        }
        expect(vi.mocked(setStretchMode)).not.toHaveBeenCalled();
    });

    it('should render canvas element', () => {
        render(<WaveformEditor {...defaultProps} />);
        expect(screen.getByLabelText('Waveform editor')).toBeInTheDocument();
    });

    it('should request waveform peaks through the AudioEngine use case', () => {
        stubCanvasContext();
        sizeElements(127, 48);
        showClipsInStore([audioClip()]);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));

        render(<WaveformEditor {...defaultProps} />);

        expect(vi.mocked(getCachedAudioBufferWaveformPeaks)).toHaveBeenCalledWith({
            bufferId: 'clip-1',
            numBins: 375,
            startSample: 0,
            endSample: 96_000,
        });
    });

    it('draws warped transient peaks at their warped beat x and reverts to linear when warp is disabled', () => {
        const lineCalls: Array<[number, number]> = [];
        const canvasContext = stubCanvasContext();
        canvasContext.lineTo.mockImplementation((x: number, y: number) => {
            lineCalls.push([x, y]);
        });
        sizeElements(200, 100);
        showClipsInStore([audioClip({ id: 'clip-warped' }), audioClip({ id: 'clip-unwarped' })]);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
        // The bin holding the sample one second in, at 256 samples to a bin.
        vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) => {
            const peaks = new Float32Array(numBins);
            peaks[Math.floor(48_000 / 256)] = 1;
            return peaks;
        });

        // The wave is 82 tall below the 18 ruler: middle 59, a full peak reaching 0.8 of half.
        const peakY = 59 - 41 * 0.8;
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            originalTempo: 120,
            stretchMode: 'repitch',
            markers: [
                { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                { id: 'm1', originalBeat: 2, warpedBeat: 3 },
                { id: 'm2', originalBeat: 4, warpedBeat: 4 },
            ],
        });

        try {
            const { rerender } = render(<WaveformEditor clipId="clip-warped" />);
            const warpedPeakXs = lineCalls.filter(([, y]) => Math.abs(y - peakY) < 1e-6).map(([x]) => x);
            expect(warpedPeakXs.length).toBeGreaterThan(0);
            // sourceSeconds = 1.0 (originalBeat = 2) -> warpedBeat = 3 * beatWidth(40) = 120
            expect(warpedPeakXs[0]).toBeGreaterThan(119);
            expect(warpedPeakXs[0]).toBeLessThan(121);

            lineCalls.length = 0;
            vi.mocked(getWarpState).mockReturnValue({
                enabled: false,
                originalTempo: 120,
                stretchMode: 'repitch',
                markers: [
                    { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                    { id: 'm1', originalBeat: 2, warpedBeat: 3 },
                    { id: 'm2', originalBeat: 4, warpedBeat: 4 },
                ],
            });
            rerender(<WaveformEditor clipId="clip-unwarped" />);
            const unwarpedPeakXs = lineCalls.filter(([, y]) => Math.abs(y - peakY) < 1e-6).map(([x]) => x);
            expect(unwarpedPeakXs.length).toBeGreaterThan(0);
            // Unwarped, one second at 120 BPM is beat 2, so x = 2 * beatWidth(40) = 80.
            expect(unwarpedPeakXs[0]).toBeGreaterThan(79);
            expect(unwarpedPeakXs[0]).toBeLessThan(81);
        } finally {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(() => new Float32Array([0.35, 0.15]));
            vi.mocked(getWarpState).mockImplementation(() => ({
                enabled: false,
                markers: [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            }));
        }
    });

    it('should have correct aria-label for canvas', () => {
        render(<WaveformEditor {...defaultProps} />);
        expect(screen.getByLabelText('Waveform editor')).toBeInTheDocument();
    });

    it('should add manual warp marker through the Arrangement use case on double click', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.doubleClick(screen.getByLabelText('Waveform editor'), { clientX: 80, clientY: 60 });

        expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-1', beat: 2 });
    });

    // Regression: waveform mode used to mount a second pitch editor as a
    // full-bleed `absolute inset-0 z-10` overlay whose canvas switched to
    // `pointer-events-auto` as soon as a contour existed. Entering Knead mode
    // once creates that contour and persists it through the CRDT, so from then
    // on the clip's warp drags, double-clicks and whole context menu were dead
    // in waveform mode — permanently, for that clip.
    //
    // jsdom dispatches an event straight at the element named in `fireEvent`, so
    // it cannot reproduce the swallowing on its own: the structural assertions
    // are the ones that discriminate. They fail with the overlay restored (a
    // second canvas, carrying `pointer-events-auto`, layered over the waveform)
    // and pass with pitch editing left to Knead mode where it belongs.
    describe('waveform surface for a clip that already has a pitch contour', () => {
        // The canvas sits in a spacer, in a scroller, in the surface that also carries the drop sentence.
        const getWaveformSurface = (): HTMLElement =>
            screen.getByLabelText('Waveform editor').parentElement?.parentElement?.parentElement as HTMLElement;

        it('layers nothing over the waveform that takes the pointer', () => {
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            // One level further out, where the drag fill is laid.
            const surface = getWaveformSurface().parentElement as HTMLElement;

            fireEvent.dragOver(surface);

            // The drop sentence and the drag fill; the scroller that holds the canvas is not a cover.
            const covers = Array.from(surface.querySelectorAll('.absolute.inset-0')).filter(
                (element) => !element.contains(canvas)
            );
            expect(covers).toHaveLength(2);
            for (const cover of covers) {
                expect(cover).toHaveClass('pointer-events-none');
            }
            expect(surface.querySelectorAll('canvas')).toHaveLength(1);
            expect(surface.querySelectorAll('.pointer-events-auto')).toHaveLength(0);
        });

        it('still drags a warp marker', () => {
            vi.mocked(getWarpState).mockReturnValue({
                enabled: true,
                markers: [{ id: 'm1', originalBeat: 0.5, warpedBeat: 1 }],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            });
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();

            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 2.1,
            });
        });

        it('still adds a warp marker on double click', () => {
            vi.mocked(getWarpState).mockReturnValue({
                enabled: true,
                markers: [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            });
            render(<WaveformEditor {...defaultProps} />);

            fireEvent.doubleClick(screen.getByLabelText('Waveform editor'), { clientX: 80, clientY: 60 });

            expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-1', beat: 2 });
        });

        it('still opens the context menu and runs its actions', () => {
            render(<WaveformEditor {...defaultProps} />);

            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
            expect(screen.getByRole('menu')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('menuitem', { name: 'Normalize' }));

            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'normalizeClip', payload: { clipId: 'clip-1' } });
            expect(vi.mocked(normalizeClip)).not.toHaveBeenCalled();
        });
    });

    it('should run a waveform context menu action and close the menu', () => {
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

        const normalizeMenuItem = screen.getByRole('menuitem', { name: 'Normalize' });
        expect(normalizeMenuItem.tagName).toBe('BUTTON');

        fireEvent.click(normalizeMenuItem);

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'normalizeClip', payload: { clipId: 'clip-1' } });
        expect(vi.mocked(normalizeClip)).not.toHaveBeenCalled();
        expect(screen.queryByRole('menuitem', { name: 'Normalize' })).not.toBeInTheDocument();
    });

    describe('context menu placement', () => {
        const setWindowSize = (width: number, height: number): void => {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
        };

        afterEach(() => {
            setWindowSize(1024, 768);
        });

        it('draws the menu outside a contained ancestor so it opens at the pointer', () => {
            // The arrangement dock is `contain: strict`, which would make it the containing block of a fixed menu.
            render(
                <div className="contain-strict">
                    <WaveformEditor {...defaultProps} />
                </div>
            );

            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

            expect(screen.getByRole('menu').closest('.contain-strict')).toBeNull();
        });

        it('keeps the menu inside the right edge of the window', () => {
            setWindowSize(400, 768);
            render(<WaveformEditor {...defaultProps} />);

            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 380, clientY: 48 });

            expect(screen.getByRole('menu')).toHaveStyle({ left: '200px' });
        });

        it('keeps the menu inside the lower edge of the window by anchoring it upward', () => {
            setWindowSize(1024, 300);
            render(<WaveformEditor {...defaultProps} />);

            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 280 });

            expect(screen.getByRole('menu')).toHaveStyle({ bottom: '20px' });
        });

        it('moves focus into the menu and returns it to the previous element on Escape', () => {
            render(
                <>
                    <button type="button">Clip trigger</button>
                    <WaveformEditor {...defaultProps} />
                </>
            );
            const trigger = screen.getByRole('button', { name: 'Clip trigger' });
            trigger.focus();

            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
            const menu = screen.getByRole('menu');
            const entry = firstEnabledMenuEntry(menu);
            expect(entry).toHaveFocus();

            fireEvent.keyDown(entry, { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(trigger).toHaveFocus();
        });

        it('closes on an outside press once the menu sits outside its editor', () => {
            render(
                <>
                    <button type="button">Clip trigger</button>
                    <WaveformEditor {...defaultProps} />
                </>
            );
            fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

            fireEvent.pointerDown(screen.getByRole('button', { name: 'Clip trigger' }));

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });
    });

    it('should commit the marker drag once, on pointer up', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0.5, warpedBeat: 1 }],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
        expect(vi.mocked(commitWarpMarkerBeatDrag)).not.toHaveBeenCalled();
        fireEvent.pointerUp(canvas, { pointerId: 7 });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
            clipId: 'clip-1',
            markerId: 'm1',
            warpedBeat: 2.1,
        });
    });

    it('should commit the moved beat when pointer up follows pointer move before any re-render', async () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0.5, warpedBeat: 1 }],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });

        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
        });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
            clipId: 'clip-1',
            markerId: 'm1',
            warpedBeat: 2.1,
        });
    });

    it('should keep a second drag preview when the first drag commit settles during it', async () => {
        const firstCommit = Promise.withResolvers<void>();
        vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(firstCommit.promise);
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
        });
        fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 140, clientY: 60, pointerId: 8 });
        });

        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 8 });
        });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(2);
        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenLastCalledWith({
            clipId: 'clip-1',
            markerId: 'm2',
            warpedBeat: 3.5,
        });
    });

    it('should write nothing for an unmoved click on another marker while the first drag commit is pending', async () => {
        const firstCommit = Promise.withResolvers<void>();
        vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(firstCommit.promise);
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
        });

        fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 8 });
        });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
    });

    describe('drawn marker preview', () => {
        const twoMarkers = () =>
            vi.mocked(getWarpState).mockReturnValue({
                enabled: true,
                markers: [
                    { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                    { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
                ],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            });

        it('draws the stored marker position again once its commit has settled', async () => {
            const firstCommit = Promise.withResolvers<void>();
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(firstCommit.promise);
            twoMarkers();
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            const capture = vi.fn();
            canvas.setPointerCapture = capture;
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
                fireEvent.pointerUp(canvas, { pointerId: 7 });
            });
            await act(async () => {
                firstCommit.resolve();
                await firstCommit.promise;
            });
            capture.mockClear();

            // A press only captures the pointer where a marker is drawn: the dragged position is gone, the stored one is back.
            fireEvent.pointerDown(canvas, { clientX: 84, clientY: 60, pointerId: 8 });
            expect(capture).not.toHaveBeenCalled();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 9 });
            expect(capture).toHaveBeenCalledWith(9);
        });

        it('keeps a newer drag preview drawn when an older commit settles', async () => {
            const firstCommit = Promise.withResolvers<void>();
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(firstCommit.promise);
            twoMarkers();
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            const capture = vi.fn();
            canvas.setPointerCapture = capture;
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
                fireEvent.pointerUp(canvas, { pointerId: 7 });
            });
            fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 140, clientY: 60, pointerId: 8 });
            });
            await act(async () => {
                firstCommit.resolve();
                await firstCommit.promise;
            });
            capture.mockClear();

            // The second marker is still drawn at its dragged position, so a press there captures the pointer.
            fireEvent.pointerDown(canvas, { clientX: 140, clientY: 60, pointerId: 9 });
            expect(capture).toHaveBeenCalledWith(9);
        });

        it('commits a released drag only once when the same marker is pressed again before the commit settles', async () => {
            const firstCommit = Promise.withResolvers<void>();
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(firstCommit.promise);
            twoMarkers();
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
                fireEvent.pointerUp(canvas, { pointerId: 7 });
            });

            fireEvent.pointerDown(canvas, { clientX: 84, clientY: 60, pointerId: 8 });
            await act(async () => {
                fireEvent.pointerUp(canvas, { pointerId: 8 });
            });

            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
            await act(async () => {
                firstCommit.resolve();
                await firstCommit.promise;
            });
        });
    });

    it('should never commit one marker with the beat another marker was dragged to', async () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
        });

        // A second press while the first drag is unreleased ends that drag, committing its own move,
        // and the unmoved press on the other marker commits nothing.
        fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 8 });
        });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
            clipId: 'clip-1',
            markerId: 'm1',
            warpedBeat: 2.1,
        });
    });

    describe('a second marker pressed mid-drag and a canceled gesture', () => {
        const twoMarkers = () =>
            vi.mocked(getWarpState).mockReturnValue({
                enabled: true,
                markers: [
                    { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                    { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
                ],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            });

        it('commits the first marker move and then the second marker own move', async () => {
            twoMarkers();
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            });

            fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 140, clientY: 60, pointerId: 8 });
                fireEvent.pointerUp(canvas, { pointerId: 8 });
            });

            expect(vi.mocked(commitWarpMarkerBeatDrag).mock.calls).toEqual([
                [{ clipId: 'clip-1', markerId: 'm1', warpedBeat: 2.1 }],
                [{ clipId: 'clip-1', markerId: 'm2', warpedBeat: 3.5 }],
            ]);
        });

        it('draws and hit-tests the marker at its stored beat after switching clips mid-drag and back', async () => {
            vi.mocked(getWarpState).mockImplementation((id: string) => ({
                enabled: true,
                markers: id === 'clip-a' ? [{ id: 'm1', originalBeat: 0.5, warpedBeat: 1 }] : [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            }));
            const { rerender } = render(<WaveformEditor clipId="clip-a" />);
            const canvas = screen.getByLabelText('Waveform editor');
            const capture = vi.fn();
            canvas.setPointerCapture = capture;
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            });

            rerender(<WaveformEditor clipId="clip-b" />);
            rerender(<WaveformEditor clipId="clip-a" />);
            capture.mockClear();

            fireEvent.pointerDown(canvas, { clientX: 84, clientY: 60, pointerId: 8 });
            expect(capture).not.toHaveBeenCalled();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 9 });
            expect(capture).toHaveBeenCalledWith(9);
        });

        it('draws and hit-tests the marker at its stored beat again after the gesture is canceled', async () => {
            twoMarkers();
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            const capture = vi.fn();
            canvas.setPointerCapture = capture;
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            await act(async () => {
                fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            });
            await act(async () => {
                fireEvent.pointerCancel(canvas, { pointerId: 7 });
            });
            capture.mockClear();

            fireEvent.pointerDown(canvas, { clientX: 84, clientY: 60, pointerId: 8 });
            expect(capture).not.toHaveBeenCalled();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 9 });
            expect(capture).toHaveBeenCalledWith(9);
        });
    });

    it('should write nothing for a click without movement on a second marker after an earlier drag', async () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 0.5, warpedBeat: 1 },
                { id: 'm2', originalBeat: 1.5, warpedBeat: 3 },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
        });
        vi.mocked(commitWarpMarkerBeatDrag).mockClear();

        fireEvent.pointerDown(canvas, { clientX: 120, clientY: 60, pointerId: 8 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 8 });
        });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).not.toHaveBeenCalled();
    });

    it('should write nothing when the marker drag is canceled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0.5, warpedBeat: 1 }],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        const canvas = screen.getByLabelText('Waveform editor');
        canvas.setPointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
        fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
        fireEvent.pointerCancel(canvas, { pointerId: 7 });
        fireEvent.pointerUp(canvas, { pointerId: 7 });

        expect(vi.mocked(commitWarpMarkerBeatDrag)).not.toHaveBeenCalled();
    });

    it('should key waveform peaks on the clip audioBufferId, not the clip id', () => {
        stubCanvasContext();
        sizeElements(127, 48);
        showClipsInStore([audioClip({ id: 'clip-uuid' })]);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));

        render(<WaveformEditor clipId="clip-uuid" audioBufferId="audio-uuid" />);

        expect(vi.mocked(getCachedAudioBufferWaveformPeaks)).toHaveBeenCalledWith({
            bufferId: 'audio-uuid',
            numBins: 375,
            startSample: 0,
            endSample: 96_000,
        });
        expect(vi.mocked(getCachedAudioBufferWaveformPeaks)).not.toHaveBeenCalledWith(
            expect.objectContaining({ bufferId: 'clip-uuid' })
        );
    });

    it('should dispatch AI denoise on the clip id and notify on failure', async () => {
        vi.mocked(handleAiDenoiseClip).mockRejectedValueOnce(new Error('boom'));
        render(<WaveformEditor clipId="clip-uuid" audioBufferId="audio-uuid" />);

        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        fireEvent.click(screen.getByRole('menuitem', { name: /AI Denoise/ }));

        expect(vi.mocked(handleAiDenoiseClip)).toHaveBeenCalledWith('clip-uuid');
        await waitFor(() => {
            expect(vi.mocked(notifyUser)).toHaveBeenCalledWith('Audio denoise failed', 'error');
        });
    });

    it('should keep clip-model context actions keyed on the clip id', () => {
        render(<WaveformEditor clipId="clip-uuid" audioBufferId="audio-uuid" />);

        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        fireEvent.click(screen.getByRole('menuitem', { name: 'Normalize' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'normalizeClip', payload: { clipId: 'clip-uuid' } });
    });

    it('should ignore a drop that carries no files', () => {
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;

        fireEvent.drop(dropZone, { dataTransfer: { files: [] } });

        expect(vi.mocked(decodeAudioFile)).not.toHaveBeenCalled();
        expect(vi.mocked(replaceClipAudioBuffer)).not.toHaveBeenCalled();
    });

    it('should ignore a drop of a non-audio file', () => {
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        const textFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });

        fireEvent.drop(dropZone, { dataTransfer: { files: [textFile] } });

        expect(vi.mocked(decodeAudioFile)).not.toHaveBeenCalled();
        expect(vi.mocked(replaceClipAudioBuffer)).not.toHaveBeenCalled();
    });

    it('relinks the missing source of every clip sharing it when an audio file is dropped', async () => {
        // defaultProps carries no audioBufferId, so the drop's source key is
        // the clip id; the mocked cache answers null — the missing-media
        // repair flow, which must not fall into the per-clip swap.
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        const audioFile = new File(['data'], 'loop.wav', { type: 'audio/wav' });

        fireEvent.drop(dropZone, { dataTransfer: { files: [audioFile] } });

        await waitFor(() => {
            expect(vi.mocked(relinkClipAudioSource)).toHaveBeenCalledWith({
                sourceBufferId: 'clip-1',
                replacementBufferId: 'audio-dropped',
                shouldExecute: expect.any(Function),
            });
        });
        expect(vi.mocked(replaceClipAudioBuffer)).not.toHaveBeenCalled();
        expect(vi.mocked(decodeAudioFile)).toHaveBeenCalledWith(audioFile);
    });

    it('swaps only the dropped clip audio when its source is present in the cache', async () => {
        mockTrackState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    clips: [{ id: 'clip-1', type: 'audio', audioBufferId: 'audio-present' } as Clip],
                },
            ],
        };
        vi.mocked(getCachedAudioBuffer).mockReturnValue({} as AudioBuffer);
        vi.mocked(replaceClipAudioBuffer).mockReturnValue(true);
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        render(<WaveformEditor clipId="clip-1" audioBufferId="audio-present" />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        const audioFile = new File(['data'], 'loop.wav', { type: 'audio/wav' });

        fireEvent.drop(dropZone, { dataTransfer: { files: [audioFile] } });

        await waitFor(() => {
            expect(vi.mocked(replaceClipAudioBuffer)).toHaveBeenCalledWith('clip-1', 'audio-dropped', {
                audioBufferId: 'audio-present',
                trackId: 'track-1',
                trackKind: 'audio',
                activeAlternativeId: undefined,
            });
        });
        expect(vi.mocked(relinkClipAudioSource)).not.toHaveBeenCalled();
        expect(vi.mocked(decodeAudioFile)).toHaveBeenCalledWith(audioFile);
    });

    it('reads the recording again once a dropped file has replaced it in the cache', async () => {
        const replacement = audioBufferOfSeconds(2);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        vi.mocked(relinkClipAudioSource).mockImplementationOnce(() => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(replacement);
            return Promise.resolve({ status: 'relinked', relinkedClipIds: ['clip-1'] });
        });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        expect(screen.getByText('Drop an audio file here')).toBeInTheDocument();

        fireEvent.drop(dropZone, { dataTransfer: { files: [new File(['data'], 'found.wav', { type: 'audio/wav' })] } });

        // Nothing else changes here: only the replacement count can render the surface again.
        await waitFor(() => expect(screen.queryByText('Drop an audio file here')).not.toBeInTheDocument());
    });

    it('waits for the relink outcome before rescanning or discarding the decoded asset', async () => {
        const relink = Promise.withResolvers<Awaited<ReturnType<typeof relinkClipAudioSource>>>();
        vi.mocked(relinkClipAudioSource).mockReturnValueOnce(relink.promise);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(decodeAudioFile).mockResolvedValueOnce({ id: 'held-audio', buffer: decodedAudioBuffer() });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        fireEvent.drop(dropZone, { dataTransfer: { files: [new File(['data'], 'held.wav', { type: 'audio/wav' })] } });
        try {
            await waitFor(() => expect(relinkClipAudioSource).toHaveBeenCalledOnce());
            expect(verifyAudioBufferReferences).not.toHaveBeenCalled();
            expect(discardDecodedAudioFile).not.toHaveBeenCalled();
            relink.resolve({ status: 'relinked', relinkedClipIds: ['clip-1'] });
            await waitFor(() => expect(verifyAudioBufferReferences).toHaveBeenCalledOnce());
            expect(discardDecodedAudioFile).not.toHaveBeenCalled();
        } finally {
            await act(async () => relink.resolve({ status: 'rejected' }));
        }
    });

    it('abandons an in-flight drop after arrangement A to B to A even when the project epoch stays current', async () => {
        mockTrackState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    clips: [{ id: 'clip-1', type: 'audio', audioBufferId: undefined } as Clip],
                },
            ],
        };
        const decoded = Promise.withResolvers<{ id: string; buffer: AudioBuffer }>();
        vi.mocked(decodeAudioFile).mockReturnValueOnce(decoded.promise);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(decodedAudioBuffer());
        vi.mocked(replaceClipAudioBuffer).mockReturnValueOnce(true);
        arrangementStore.set({ arrangements: [], activeArrangementId: 'arr-a' });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'stale-arr.wav', { type: 'audio/wav' })] },
        });
        await waitFor(() => expect(decodeAudioFile).toHaveBeenCalledOnce());
        arrangementStore.set({ arrangements: [], activeArrangementId: 'arr-b' });
        arrangementStore.set({ arrangements: [], activeArrangementId: 'arr-a' });
        expect(projectEpoch.latest()?.isCurrent()).toBe(true);
        decoded.resolve({ id: 'stale-arr-audio', buffer: decodedAudioBuffer() });
        await waitFor(() => expect(discardDecodedAudioFile).toHaveBeenCalledWith('stale-arr-audio'));
        expect(replaceClipAudioBuffer).not.toHaveBeenCalled();
        expect(relinkClipAudioSource).not.toHaveBeenCalled();
        expect(verifyAudioBufferReferences).not.toHaveBeenCalled();
    });

    it('re-scans missing media after a successful relink, so the panel stops counting the fixed file', async () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(relinkClipAudioSource).mockResolvedValue({ status: 'relinked', relinkedClipIds: ['clip-1'] });
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;

        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'loop.wav', { type: 'audio/wav' })] },
        });

        await waitFor(() => {
            expect(vi.mocked(relinkClipAudioSource)).toHaveBeenCalledWith({
                sourceBufferId: 'clip-1',
                replacementBufferId: 'audio-dropped',
                shouldExecute: expect.any(Function),
            });
        });
        expect(vi.mocked(verifyAudioBufferReferences)).toHaveBeenCalledTimes(1);
    });

    it('does not re-scan and discards the decode when the relink is rejected', async () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(relinkClipAudioSource).mockResolvedValue({ status: 'rejected' });
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;

        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'loop.wav', { type: 'audio/wav' })] },
        });

        await waitFor(() => {
            expect(vi.mocked(relinkClipAudioSource)).toHaveBeenCalledWith({
                sourceBufferId: 'clip-1',
                replacementBufferId: 'audio-dropped',
                shouldExecute: expect.any(Function),
            });
        });
        expect(vi.mocked(verifyAudioBufferReferences)).not.toHaveBeenCalled();
        expect(vi.mocked(discardDecodedAudioFile)).toHaveBeenCalledWith('audio-dropped');
    });

    it('discards an uncommitted drop and reports relink failure when its async source write rejects', async () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        vi.mocked(decodeAudioFile).mockResolvedValueOnce({ id: 'failed-write-audio', buffer: decodedAudioBuffer() });
        vi.mocked(relinkClipAudioSource).mockRejectedValueOnce(new Error('Source write failed'));
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'failed-write.wav', { type: 'audio/wav' })] },
        });
        await waitFor(() => expect(discardDecodedAudioFile).toHaveBeenCalledWith('failed-write-audio'));
        expect(notifyUser).toHaveBeenCalledWith('Failed to relink "failed-write.wav"', 'error');
        expect(verifyAudioBufferReferences).not.toHaveBeenCalled();
    });

    it('discards a relink decode and leaves an identical clip id untouched after the project changes', async () => {
        let resolveDecode!: (value: { id: string; buffer: AudioBuffer }) => void;
        vi.mocked(decodeAudioFile).mockReturnValueOnce(
            new Promise((resolve) => {
                resolveDecode = resolve;
            })
        );
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'stale.wav', { type: 'audio/wav' })] },
        });
        await waitFor(() => expect(decodeAudioFile).toHaveBeenCalledTimes(1));

        projectEpoch.advance();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
        resolveDecode({ id: 'audio-stale', buffer: {} as AudioBuffer });

        await waitFor(() => expect(discardDecodedAudioFile).toHaveBeenCalledWith('audio-stale'));
        expect(replaceClipAudioBuffer).not.toHaveBeenCalled();
        expect(verifyAudioBufferReferences).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        vi.mocked(decodeAudioFile).mockResolvedValueOnce({ id: 'audio-successor', buffer: {} as AudioBuffer });
        vi.mocked(replaceClipAudioBuffer).mockReturnValueOnce(true);
        mockTrackState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    clips: [{ id: 'clip-1', type: 'audio', audioBufferId: undefined } as Clip],
                },
            ],
        };
        // The successor drop targets a clip whose source the cache resolves, so
        // it exercises the per-clip swap rather than the repair flow.
        vi.mocked(getCachedAudioBuffer).mockReturnValue({} as AudioBuffer);
        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['data'], 'successor.wav', { type: 'audio/wav' })] },
        });

        await waitFor(() => {
            expect(replaceClipAudioBuffer).toHaveBeenCalledWith('clip-1', 'audio-successor', {
                audioBufferId: undefined,
                trackId: 'track-1',
                trackKind: 'audio',
                activeAlternativeId: undefined,
            });
        });
        expect(projectEpoch.latest()?.isCurrent()).toBe(true);
        expect(captureArrangementMediaAuthority).toHaveBeenCalledTimes(2);
    });

    it('should notify the user when decoding a dropped file fails', async () => {
        vi.mocked(decodeAudioFile).mockRejectedValue(new Error('bad format'));
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        const audioFile = new File(['data'], 'corrupt.wav', { type: 'audio/wav' });

        fireEvent.drop(dropZone, { dataTransfer: { files: [audioFile] } });

        await waitFor(() => {
            expect(vi.mocked(notifyUser)).toHaveBeenCalledWith(
                'Failed to import "corrupt.wav" — unsupported format or corrupt file',
                'error'
            );
        });
        expect(vi.mocked(replaceClipAudioBuffer)).not.toHaveBeenCalled();
    });

    it('should show the drop overlay while dragging over and hide it on drag leave', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
        render(<WaveformEditor {...defaultProps} />);
        const dropZone = screen.getByLabelText('Waveform editor').parentElement as HTMLElement;
        expect(screen.queryByText('Drop an audio file here')).not.toBeInTheDocument();

        fireEvent.dragOver(dropZone);
        expect(screen.getByText('Drop an audio file here')).toBeInTheDocument();

        fireEvent.dragLeave(dropZone);
        expect(screen.queryByText('Drop an audio file here')).not.toBeInTheDocument();
    });

    it('takes a file over the level rail and grounds the sentence over the shown recording', () => {
        stubCanvasContext();
        sizeElements(400, 219);
        showClipsInStore([audioClip()]);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.dragOver(screen.getByText('Gain'));

        expect(screen.getByText('Drop an audio file here')).toHaveClass('bg-surface-overlay');
    });

    it('keeps the drop sentence while the drag moves to a child and hides it once it leaves the area', () => {
        stubCanvasContext();
        sizeElements(400, 219);
        showClipsInStore([audioClip()]);
        vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
        render(<WaveformEditor {...defaultProps} />);
        const rail = screen.getByText('Gain');
        // jsdom has no DragEvent, so the element moved to is set on the event by hand.
        const leaveFor = (next: Element) => {
            const event = createEvent.dragLeave(rail);
            Object.defineProperty(event, 'relatedTarget', { value: next });
            fireEvent(rail, event);
        };

        fireEvent.dragOver(rail);
        leaveFor(screen.getByLabelText('Waveform editor'));
        expect(screen.getByText('Drop an audio file here')).toBeInTheDocument();

        leaveFor(document.body);
        expect(screen.queryByText('Drop an audio file here')).not.toBeInTheDocument();
    });

    it('takes a file dropped on the level rail', async () => {
        stubCanvasContext();
        sizeElements(400, 219);
        showClipsInStore([audioClip()]);
        vi.mocked(decodeAudioFile).mockResolvedValue({ id: 'audio-dropped', buffer: decodedAudioBuffer() });
        render(<WaveformEditor {...defaultProps} />);
        const audioFile = new File(['data'], 'rail.wav', { type: 'audio/wav' });

        fireEvent.drop(screen.getByText('Gain'), { dataTransfer: { files: [audioFile] } });

        await waitFor(() => {
            expect(vi.mocked(relinkClipAudioSource)).toHaveBeenCalledWith(
                expect.objectContaining({ replacementBufferId: 'audio-dropped' })
            );
        });
        expect(vi.mocked(decodeAudioFile)).toHaveBeenCalledWith(audioFile);
    });

    it('keeps the level rail as tall as the canvas viewport', () => {
        stubCanvasContext();
        sizeElements(400, 219);
        showClipsInStore([audioClip()]);

        render(<WaveformEditor {...defaultProps} />);

        const rail = screen.getByText('Gain').parentElement?.parentElement;
        expect(rail).toHaveStyle({ height: '219px' });
    });

    it('should dismiss the context menu when clicking outside of it', () => {
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        expect(screen.getByRole('menu')).toBeInTheDocument();

        fireEvent.pointerDown(document.body);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('should dismiss the context menu when Escape is pressed', () => {
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        expect(screen.getByRole('menu')).toBeInTheDocument();

        fireEvent.keyDown(document, { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('should run the reverse action from the context menu', () => {
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

        fireEvent.click(screen.getByRole('menuitem', { name: 'Reverse' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'reverseClip', payload: { clipId: 'clip-1' } });
        expect(vi.mocked(reverseClip)).not.toHaveBeenCalled();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('should notify the user when AI denoise is attempted without an audio buffer', () => {
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

        fireEvent.click(screen.getByRole('menuitem', { name: /AI Denoise/ }));

        expect(vi.mocked(notifyUser)).toHaveBeenCalledWith('Denoise unavailable — clip has no audio buffer', 'error');
        expect(vi.mocked(handleAiDenoiseClip)).not.toHaveBeenCalled();
    });

    it('does not advertise unavailable stem separation', () => {
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        expect(screen.queryByRole('menuitem', { name: /AI Stem Separation/ })).not.toBeInTheDocument();
    });

    it.each([true, false])('awaits audio-to-MIDI outcome %s for the containing track', async (converted) => {
        let release!: (result: boolean) => void;
        vi.mocked(audioToMidi).mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        const clipFixture: Clip = {
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Clip',
            startBeat: 0,
            endBeat: 4,
            type: 'audio',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000',
            locked: false,
            muted: false,
        };
        const track = normalizeTrack({ id: 'track-1', name: 'Track', kind: 'audio', clips: [clipFixture] });
        vi.mocked(useStore).mockImplementation((store: unknown, defaultValue: unknown) =>
            store === trackStore ? { tracks: [track], selectedTrackId: null, ghostClips: [] } : defaultValue
        );
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        fireEvent.click(screen.getByRole('menuitem', { name: /AI Audio → MIDI/ }));

        expect(vi.mocked(audioToMidi)).toHaveBeenCalledWith({ clipId: 'clip-1', trackId: 'track-1' });
        expect(screen.queryByRole('menuitem', { name: /AI Audio → MIDI/ })).not.toBeInTheDocument();
        expect(notifyUser).not.toHaveBeenCalled();
        await act(async () => {
            release(converted);
        });
        if (converted) {
            expect(notifyUser).not.toHaveBeenCalled();
        } else {
            expect(notifyUser).toHaveBeenCalledWith('Audio to MIDI conversion failed', 'error');
        }
    });

    it('should not dispatch audio to MIDI when no track contains the clip', () => {
        const track = normalizeTrack({ id: 'track-1', name: 'Track', kind: 'audio', clips: [] });
        vi.mocked(useStore).mockImplementation((store: unknown, defaultValue: unknown) =>
            store === trackStore ? { tracks: [track], selectedTrackId: null, ghostClips: [] } : defaultValue
        );
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });
        fireEvent.click(screen.getByRole('menuitem', { name: /AI Audio → MIDI/ }));

        expect(vi.mocked(audioToMidi)).not.toHaveBeenCalled();
    });

    it('should enable warp from the context menu when disabled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: false,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

        fireEvent.click(screen.getByRole('menuitem', { name: 'Enable Warp' }));

        expect(vi.mocked(enableWarp)).toHaveBeenCalledWith('clip-1');
        expect(vi.mocked(disableWarp)).not.toHaveBeenCalled();
    });

    it('should disable warp from the context menu when enabled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);
        fireEvent.contextMenu(screen.getByLabelText('Waveform editor'), { clientX: 32, clientY: 48 });

        fireEvent.click(screen.getByRole('menuitem', { name: 'Disable Warp' }));

        expect(vi.mocked(disableWarp)).toHaveBeenCalledWith('clip-1');
        expect(vi.mocked(enableWarp)).not.toHaveBeenCalled();
    });

    it('should update the zoom level from the zoom slider', () => {
        render(<WaveformEditor {...defaultProps} />);
        const zoomSlider = screen.getByLabelText('Waveform zoom');

        fireEvent.change(zoomSlider, { target: { value: '200' } });

        expect((zoomSlider as HTMLInputElement).value).toBe('200');
    });

    it('should remove an existing warp marker on double click', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 2, warpedBeat: 2 }],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.doubleClick(screen.getByLabelText('Waveform editor'), { clientX: 80, clientY: 60 });

        expect(vi.mocked(removeWarpMarker)).toHaveBeenCalledWith('clip-1', 'm1');
        expect(vi.mocked(addManualWarpMarker)).not.toHaveBeenCalled();
    });

    it('should ignore double click when warp is disabled', () => {
        vi.mocked(getWarpState).mockReturnValue({
            enabled: false,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<WaveformEditor {...defaultProps} />);

        fireEvent.doubleClick(screen.getByLabelText('Waveform editor'), { clientX: 80, clientY: 60 });

        expect(vi.mocked(addManualWarpMarker)).not.toHaveBeenCalled();
        expect(vi.mocked(removeWarpMarker)).not.toHaveBeenCalled();
    });

    // An all-zero peak array is what the buffer cache returns for BOTH a cache
    // miss and a digitally silent buffer, so peak amplitude alone cannot decide
    // which one is on screen. Deciding on it painted the placeholder sine bars
    // and "drop an audio file" over silent audio that had loaded perfectly well.
    describe('empty-looking peaks', () => {
        // The file-level `beforeEach` is `vi.clearAllMocks()`, which clears calls
        // but keeps implementations — so a `mockReturnValue` installed here would
        // stay installed for every later test in the file. Put the module mock's
        // own defaults back.
        afterEach(() => {
            vi.mocked(getCachedAudioBuffer).mockImplementation(() => null);
            vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(() => new Float32Array([0.35, 0.15]));
        });

        it('should ask for an audio file when no buffer is loaded', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
            showClipsInStore([audioClip()]);

            render(<WaveformEditor {...defaultProps} />);

            expect(screen.getByText('Drop an audio file here')).toBeInTheDocument();
        });

        it('should draw a flat line and no drop hint for a loaded but silent buffer', () => {
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
            vi.mocked(getCachedAudioBufferWaveformPeaks).mockImplementation(({ numBins }) => new Float32Array(numBins));
            const context = stubCanvasContext();
            sizeElements(127, 48);
            showClipsInStore([audioClip()]);

            render(<WaveformEditor {...defaultProps} />);

            // The clip holds audio; telling the user to drop a file would be a lie.
            expect(screen.queryByText('Drop an audio file here')).not.toBeInTheDocument();
            // The wave is 30 tall below the ruler, so silence is half a pixel either side of 33.
            expect(context.lineTo).toHaveBeenCalledWith(expect.any(Number), 32.5);
        });
    });

    it('should not throw when the canvas cannot provide a 2d context', () => {
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
            configurable: true,
            value: vi.fn(() => null),
        });

        expect(() => render(<WaveformEditor {...defaultProps} />)).not.toThrow();
    });

    it('should redraw the waveform when the ResizeObserver reports a resize', () => {
        const reportResizes: (() => void)[] = [];
        class MockResizeObserver {
            private readonly callback: ResizeObserverCallback;
            constructor(callback: ResizeObserverCallback) {
                this.callback = callback;
            }
            observe(): void {
                reportResizes.push(() => this.callback([], this));
            }
            unobserve(): void {}
            disconnect(): void {}
        }
        const originalResizeObserver = global.ResizeObserver;
        global.ResizeObserver = MockResizeObserver;
        const context = stubCanvasContext();
        sizeElements(200, 100);

        try {
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            expect(canvas.style.width).toBe('200px');
            context.fillRect.mockClear();

            sizeElements(300, 100);
            act(() => {
                for (const reportResize of reportResizes) {
                    reportResize();
                }
            });

            expect(canvas.style.width).toBe('300px');
            expect(context.fillRect).toHaveBeenCalledWith(0, 0, 300, 100);
        } finally {
            global.ResizeObserver = originalResizeObserver;
        }
    });

    describe('in song time', () => {
        afterEach(() => {
            vi.mocked(getWarpState).mockImplementation(() => ({
                enabled: false,
                markers: [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            }));
        });

        const warpedWith = (markers: { id: string; originalBeat: number; warpedBeat: number }[]): void => {
            vi.mocked(getWarpState).mockReturnValue({
                enabled: true,
                markers,
                stretchMode: 'phase-vocoder',
                originalTempo: 120,
            });
        };

        // The file is trimmed by one second, two beats at 120 BPM, so file beat 0 sits at song beat 2.
        const trimmedClip = (): Clip => audioClip({ startBeat: 4, endBeat: 16, audioOffsetSeconds: 1 });

        it('asks for an audio file in the name tone when there is no recording', () => {
            render(<WaveformEditor {...defaultProps} />);

            expect(screen.getByText('Drop an audio file here')).toHaveClass('text-text-name');
        });

        it('places the view on a recording that arrives after the editor opened', () => {
            const context = stubCanvasContext();
            sizeElements(400, 219);
            showClipsInStore([audioClip({ startBeat: 64, endBeat: 68 })]);
            // The cache hands out one object for a recording, and the reader depends on that.
            const recording = audioBufferOfSeconds(2);
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) => {
                if (bufferId === 'audio-uuid') {
                    return recording;
                }
                return null;
            });
            const { rerender } = render(<WaveformEditor clipId="clip-1" audioBufferId="pending" />);

            rerender(<WaveformEditor clipId="clip-1" audioBufferId="audio-uuid" />);

            // The content starts four beats before the clip, so its four beats are painted from x = 160.
            expect(context.fillRect).toHaveBeenCalledWith(160, 0, 160, 219);
        });

        it('keeps the view inside the content after zooming out near its end', () => {
            const context = stubCanvasContext();
            sizeElements(400, 219);
            showClipsInStore([audioClip({ endBeat: 64 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(32));
            render(<WaveformEditor {...defaultProps} />);
            scrollWaveformTo(2320);
            context.fillRect.mockClear();

            fireEvent.change(screen.getByLabelText('Waveform zoom'), { target: { value: '50' } });

            // Twenty beats now fit and the content ends at beat 68, so the left edge is beat 48.
            expect(context.fillRect).toHaveBeenCalledWith(-960, 0, 1280, 219);
        });

        it('leaves the view still when a marker is released at the left end', () => {
            const context = stubCanvasContext();
            const clipGroundXs: number[] = [];
            context.fillRect.mockImplementation((x: number, _y: number, width: number, height: number) => {
                if (width === 160 && height === 219) {
                    clipGroundXs.push(x);
                }
            });
            sizeElements(400, 219);
            showClipsInStore([audioClip({ startBeat: 16, endBeat: 20 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
            warpedWith([{ id: 'm1', originalBeat: 0, warpedBeat: 0 }]);
            // The commit stays pending, so the moved marker stays drawn after the release.
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(new Promise(() => {}));
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            fireEvent.pointerDown(canvas, { clientX: 160, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 240, clientY: 60, pointerId: 7 });
            expect(clipGroundXs.at(-1)).toBe(240);
            clipGroundXs.length = 0;

            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(clipGroundXs.at(-1)).toBe(240);
        });

        const dragMarkerFromBeatOne = (canvas: HTMLElement): void => {
            canvas.setPointerCapture = vi.fn();
            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 84, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
        };

        it('ignores the double click that closes a marker drag', () => {
            warpedWith([{ id: 'm1', originalBeat: 1, warpedBeat: 1 }]);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            dragMarkerFromBeatOne(canvas);

            fireEvent.doubleClick(canvas, { clientX: 84, clientY: 60 });

            expect(vi.mocked(removeWarpMarker)).not.toHaveBeenCalled();
            expect(vi.mocked(addManualWarpMarker)).not.toHaveBeenCalled();
        });

        it('adds a marker on a double click on empty wave after a marker drag', () => {
            warpedWith([{ id: 'm1', originalBeat: 1, warpedBeat: 1 }]);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            dragMarkerFromBeatOne(canvas);

            fireEvent.pointerDown(canvas, { clientX: 320, clientY: 60, pointerId: 8 });
            fireEvent.pointerUp(canvas, { pointerId: 8 });
            fireEvent.doubleClick(canvas, { clientX: 320, clientY: 60 });

            expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-1', beat: 8 });
        });

        it('labels a moved marker with its ticks and leaves them out on a beat', () => {
            const context = stubCanvasContext();
            sizeElements(400, 219);
            warpedWith([
                { id: 'm1', originalBeat: 1.5, warpedBeat: 3 },
                // A hair short of the beat, as arithmetic on beats can leave it.
                { id: 'm2', originalBeat: 7.9999999999, warpedBeat: 7.9999999999 },
            ]);

            render(<WaveformEditor {...defaultProps} />);

            expect(context.fillText).toHaveBeenCalledWith('was 1.2.240', expect.any(Number), expect.any(Number));
            expect(context.fillText).toHaveBeenCalledWith('3.1', expect.any(Number), expect.any(Number));
        });

        const renderLoopWithMarker = (
            markers = [{ id: 'm1', originalBeat: 1, warpedBeat: 1 }],
            clipOverrides: Partial<Clip> = {}
        ) => {
            const context = stubCanvasContext();
            const markerLineXs: number[] = [];
            context.fillRect.mockImplementation((x: number, _y: number, width: number, height: number) => {
                if (width === 1 && height === 154 && context.fillStyle.startsWith('rgb(')) {
                    markerLineXs.push(x);
                }
            });
            sizeElements(400, 219);
            showClipsInStore([audioClip({ endBeat: 8, loopEnabled: true, loopLength: 4, ...clipOverrides })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
            warpedWith(markers);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            return { canvas, markerLineXs };
        };

        it('draws a marker of a looped clip in both passes and adds one at the sound of the second', () => {
            const { canvas, markerLineXs } = renderLoopWithMarker();

            fireEvent.doubleClick(canvas, { clientX: 240, clientY: 60 });

            expect(markerLineXs.slice(-2)).toEqual([40, 200]);
            expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-1', beat: 2 });
        });

        it('drags a marker in the second loop pass under the pointer', () => {
            const { canvas, markerLineXs } = renderLoopWithMarker();

            fireEvent.pointerDown(canvas, { clientX: 200, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 240, clientY: 60, pointerId: 7 });

            expect(markerLineXs).toContain(240);
            fireEvent.pointerUp(canvas, { pointerId: 7 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 2,
            });
        });

        it('opens a clip from the middle of a long recording on the clip', () => {
            const context = stubCanvasContext();
            sizeElements(400, 219);
            showClipsInStore([audioClip({ startBeat: 64, endBeat: 68, audioOffsetSeconds: 30 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(60));

            render(<WaveformEditor {...defaultProps} />);

            // Four beats before the clip, so the clip is painted from x = 160 although the recording starts at beat 4.
            expect(context.fillRect).toHaveBeenCalledWith(160, 0, 160, 219);
        });

        it('scrolls on from where a marker release left the view', async () => {
            const context = stubCanvasContext();
            const clipGroundXs: number[] = [];
            context.fillRect.mockImplementation((x: number, _y: number, width: number, height: number) => {
                if (width === 160 && height === 219) {
                    clipGroundXs.push(x);
                }
            });
            sizeElements(400, 219);
            showClipsInStore([audioClip({ startBeat: 16, endBeat: 20 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
            warpedWith([{ id: 'm1', originalBeat: 0, warpedBeat: 0 }]);
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(new Promise(() => {}));
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            const scroller = canvas.parentElement?.parentElement as HTMLElement;
            // A scroller never goes below zero, as in the browser.
            let scrolled = 0;
            Object.defineProperty(scroller, 'scrollLeft', {
                configurable: true,
                get: () => scrolled,
                set: (value: number) => {
                    scrolled = Math.max(0, value);
                },
            });
            fireEvent.pointerDown(canvas, { clientX: 160, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 240, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });
            clipGroundXs.length = 0;

            scroller.scrollLeft = 40;
            fireEvent.scroll(scroller);

            // Released two beats left of the content at x = 240; forty pixels on, the clip is at 200.
            await waitFor(() => expect(clipGroundXs.at(-1)).toBe(200));
        });

        // One marker on the clip's first beat, under x = 160, whose drag moves the view with it.
        const renderDraggableMarker = () => {
            const context = stubCanvasContext();
            const clipGroundXs: number[] = [];
            context.fillRect.mockImplementation((x: number, _y: number, width: number, height: number) => {
                if (width === 160 && height === 219) {
                    clipGroundXs.push(x);
                }
            });
            sizeElements(400, 219);
            showClipsInStore([audioClip({ startBeat: 16, endBeat: 20 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(2));
            warpedWith([{ id: 'm1', originalBeat: 0, warpedBeat: 0 }]);
            const view = render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            return { canvas, clipGroundXs, view };
        };

        const dragMarker = (canvas: HTMLElement, pointerId: number, button = 0): void => {
            fireEvent.pointerDown(canvas, { clientX: 160, clientY: 60, pointerId, button });
            fireEvent.pointerMove(canvas, { clientX: 240, clientY: 60, pointerId });
        };

        it('leaves a marker alone for a press of another button', () => {
            const { canvas } = renderDraggableMarker();

            dragMarker(canvas, 7, 2);
            fireEvent.pointerUp(canvas, { pointerId: 7, button: 2 });

            expect(canvas.setPointerCapture).not.toHaveBeenCalled();
            expect(vi.mocked(commitWarpMarkerBeatDrag)).not.toHaveBeenCalled();
        });

        it('gives up a marker drag on Escape, puts the view back, and takes the next drag', () => {
            const { canvas, clipGroundXs } = renderDraggableMarker();
            dragMarker(canvas, 7);

            const unclaimed = fireEvent.keyDown(document.body, { key: 'Escape' });
            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(unclaimed).toBe(false);
            expect(clipGroundXs.at(-1)).toBe(160);
            expect(vi.mocked(commitWarpMarkerBeatDrag)).not.toHaveBeenCalled();

            dragMarker(canvas, 8);
            fireEvent.pointerUp(canvas, { pointerId: 8 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledTimes(1);
        });

        it.each(['release', 'clip change', 'unmount'])('holds Escape only until a %s ends the drag', (ending) => {
            const { canvas, view } = renderDraggableMarker();
            expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
            dragMarker(canvas, 7);
            expect(document.documentElement).toHaveAttribute('data-drag-gesture-active');

            if (ending === 'release') {
                fireEvent.pointerUp(canvas, { pointerId: 7 });
            } else if (ending === 'clip change') {
                view.rerender(<WaveformEditor clipId="clip-2" />);
            } else {
                view.unmount();
            }

            expect(document.documentElement).not.toHaveAttribute('data-drag-gesture-active');
            expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
        });

        it('stops a drag at the end of its loop pass, where the marker can be picked up again', () => {
            const { canvas, markerLineXs } = renderLoopWithMarker([
                { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                { id: 'm1', originalBeat: 1, warpedBeat: 1 },
            ]);
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(new Promise(() => {}));

            fireEvent.pointerDown(canvas, { clientX: 200, clientY: 60, pointerId: 7 });
            markerLineXs.length = 0;
            fireEvent.pointerMove(canvas, { clientX: 360, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenLastCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 4,
            });
            expect(markerLineXs).toContain(320);
            fireEvent.pointerDown(canvas, { clientX: 320, clientY: 60, pointerId: 8 });
            fireEvent.pointerMove(canvas, { clientX: 280, clientY: 60, pointerId: 8 });
            fireEvent.pointerUp(canvas, { pointerId: 8 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenLastCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 3,
            });
        });

        it('stops a drag at the start of a trimmed loop pass, where the marker can be picked up again', () => {
            // One beat is cut from the head, so the second pass begins one file beat in.
            const { canvas, markerLineXs } = renderLoopWithMarker(
                [
                    { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                    { id: 'm1', originalBeat: 2, warpedBeat: 2 },
                ],
                { audioOffsetSeconds: 0.5 }
            );
            vi.mocked(commitWarpMarkerBeatDrag).mockReturnValueOnce(new Promise(() => {}));

            fireEvent.pointerDown(canvas, { clientX: 200, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 0, clientY: 60, pointerId: 7 });
            markerLineXs.length = 0;
            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenLastCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 1,
            });
            expect(markerLineXs).toContain(160);
            fireEvent.pointerDown(canvas, { clientX: 160, clientY: 60, pointerId: 8 });
            fireEvent.pointerMove(canvas, { clientX: 200, clientY: 60, pointerId: 8 });
            fireEvent.pointerUp(canvas, { pointerId: 8 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenLastCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 2,
            });
        });

        it('reads a press in a scrolled view from the canvas left edge', () => {
            warpedWith([{ id: 'm1', originalBeat: 2, warpedBeat: 3 }]);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();
            scrollWaveformTo(80);

            fireEvent.pointerDown(canvas, { clientX: 40, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 80, clientY: 60, pointerId: 7 });
            fireEvent.pointerUp(canvas, { pointerId: 7 });

            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 4,
            });
        });

        it('keeps a dragged marker under the pointer on a clip with a trimmed head', () => {
            const context = stubCanvasContext();
            const markerHeight = 154;
            const markerLineXs: number[] = [];
            context.fillRect.mockImplementation((x: number, _y: number, width: number, height: number) => {
                // Grid lines share the marker's geometry; only the marker line carries a derived colour.
                if (width === 1 && height === markerHeight && context.fillStyle.startsWith('rgb(')) {
                    markerLineXs.push(x);
                }
            });
            sizeElements(400, 219);
            showClipsInStore([trimmedClip()]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(8));
            warpedWith([{ id: 'm1', originalBeat: 4, warpedBeat: 4 }]);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            canvas.setPointerCapture = vi.fn();

            fireEvent.pointerDown(canvas, { clientX: 240, clientY: 60, pointerId: 7 });
            fireEvent.pointerMove(canvas, { clientX: 260, clientY: 60, pointerId: 7 });
            expect(markerLineXs.at(-1)).toBe(260);
            markerLineXs.length = 0;
            fireEvent.pointerMove(canvas, { clientX: 280, clientY: 60, pointerId: 7 });

            expect(markerLineXs.at(-1)).toBe(280);
            fireEvent.pointerUp(canvas, { pointerId: 7 });
            expect(vi.mocked(commitWarpMarkerBeatDrag)).toHaveBeenCalledWith({
                clipId: 'clip-1',
                markerId: 'm1',
                warpedBeat: 5,
            });
        });

        it('adds a marker on the source position under the pointer of a trimmed unwarped clip', () => {
            sizeElements(400, 219);
            showClipsInStore([trimmedClip()]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(8));
            warpedWith([]);
            render(<WaveformEditor {...defaultProps} />);

            fireEvent.doubleClick(screen.getByLabelText('Waveform editor'), { clientX: 200, clientY: 60 });

            expect(vi.mocked(addManualWarpMarker)).toHaveBeenCalledWith({ clipId: 'clip-1', beat: 3 });
        });

        it('ignores a press and a double click in the gain strip', () => {
            sizeElements(400, 219);
            warpedWith([{ id: 'm1', originalBeat: 2, warpedBeat: 2 }]);
            render(<WaveformEditor {...defaultProps} />);
            const canvas = screen.getByLabelText('Waveform editor');
            const capture = vi.fn();
            canvas.setPointerCapture = capture;

            fireEvent.pointerDown(canvas, { clientX: 80, clientY: 200, pointerId: 7 });
            fireEvent.doubleClick(canvas, { clientX: 80, clientY: 200 });

            expect(capture).not.toHaveBeenCalled();
            expect(vi.mocked(removeWarpMarker)).not.toHaveBeenCalled();
            expect(vi.mocked(addManualWarpMarker)).not.toHaveBeenCalled();
        });

        it('keeps the canvas at viewport width and reads the same peak tiles while scrolling', async () => {
            stubCanvasContext();
            sizeElements(200, 100);
            showClipsInStore([audioClip({ endBeat: 64 })]);
            vi.mocked(getCachedAudioBuffer).mockReturnValue(audioBufferOfSeconds(32));
            const peaks = vi.mocked(getCachedAudioBufferWaveformPeaks);
            const firstTile = { bufferId: 'clip-1', numBins: 1024, startSample: 0, endSample: 262_144 };
            render(<WaveformEditor {...defaultProps} />);
            expect(screen.getByLabelText('Waveform editor').style.width).toBe('200px');
            expect(peaks.mock.calls.at(-1)).toEqual([firstTile]);
            peaks.mockClear();

            scrollWaveformTo(80);

            await waitFor(() => expect(peaks).toHaveBeenCalled());
            expect(peaks.mock.calls.filter(([request]) => request.startSample !== 0)).toEqual([]);
            expect(peaks.mock.calls.at(-1)).toEqual([firstTile]);
        });
    });
});
