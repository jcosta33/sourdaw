import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences, resetPreferences } from '#/modules/Preferences/useCases';

type TrackStoreSubscribe = (typeof import('#/modules/Arrangement/stores'))['trackStore']['subscribe'];

const mocks = vi.hoisted(() => {
    const waveformPeaks = new Map<string, Float32Array>();
    // Source duration the cache reports for every buffer; 4 s is 8 beats at the default 120 BPM.
    const source = { seconds: 4 };
    const transport = { tempo: 120 };
    const tempoMap: {
        changes: Array<{ id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }>;
    } = { changes: [] };
    const trackStoreValue: {
        tracks: {
            id: string;
            clips: {
                id: string;
                type: string;
                audioBufferId: string | undefined;
                startBeat: number;
                endBeat: number;
            }[];
        }[];
        selectedTrackId: string;
    } = {
        tracks: [
            {
                id: 't1',
                clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf-1', startBeat: 0, endBeat: 8 }],
            },
        ],
        selectedTrackId: 't1',
    };
    const timelineEditingValue: { snapValue: number } = {
        snapValue: 0.25,
    };
    const clipSelectionValue: { selectedClipId: string | null; selectedClipIds: string[]; marqueeSelection: null } = {
        selectedClipId: 'c1',
        selectedClipIds: [],
        marqueeSelection: null,
    };
    const elasticStoreValue: {
        openClipId: string | null;
        tool: 'select';
        selectedMarkerIds: unknown[];
        redetectingClipId: string | null;
    } = {
        openClipId: 'c1',
        tool: 'select' as const,
        selectedMarkerIds: [],
        redetectingClipId: null,
    };
    return {
        setElasticTool: vi.fn(),
        setElasticSensitivity: vi.fn().mockResolvedValue(undefined),
        detect: vi.fn<(clipId: string, sensitivity: number) => Promise<boolean>>().mockResolvedValue(true),
        cancel: vi.fn(),
        selectElasticMarkers: vi.fn(),
        quantizeTransients: vi.fn(),
        addManualMarker: vi.fn(),
        removeMarker: vi.fn(),
        removeWarpMarkers: vi.fn(),
        toggleMarkerLock: vi.fn(),
        setStretchMode: vi.fn(),
        commitWarpMarkerBeatDrag: vi.fn(),
        setDefaultAlgorithm: vi.fn(),
        background: '#151515',
        waveformPeaks,
        source,
        getWaveformPeaks: vi.fn((...args: unknown[]) => {
            const key = `${String(args[0])}:${String(args[1])}`;
            let peaks = waveformPeaks.get(key);
            if (!peaks) {
                peaks = new Float32Array(Number(args[1])).fill(0.3);
                waveformPeaks.set(key, peaks);
            }
            return peaks;
        }),
        transport,
        tempoMap,
        trackStoreValue,
        timelineEditingValue,
        clipSelectionValue,
        elasticStoreValue,
        warpStates: new Map<
            string,
            {
                enabled: boolean;
                markers: Array<{
                    id: string;
                    originalBeat: number;
                    warpedBeat: number;
                    origin?: 'user' | 'transient-auto' | 'grid-snap';
                    confidence?: number;
                    locked?: boolean;
                }>;
                stretchMode: 'repitch' | 'phase-vocoder' | 'wsola';
                originalTempo: number | null;
            }
        >([
            [
                'c1',
                {
                    enabled: true,
                    markers: [
                        { id: 'm1', originalBeat: 1, warpedBeat: 1, origin: 'transient-auto', confidence: 0.9 },
                        { id: 'm2', originalBeat: 2, warpedBeat: 2, origin: 'user' },
                    ],
                    stretchMode: 'phase-vocoder' as const,
                    originalTempo: null,
                },
            ],
        ]),
    };
});

vi.mock('#/infra/store/useStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStore')>();
    return {
        useStore: (store: unknown, fallback?: unknown) => {
            if (store === preferencesStore) {
                return actual.useStore(preferencesStore, defaultPreferences);
            }
            const marker = (store as { __kind?: string }).__kind;
            if (marker === 'elastic') {
                return mocks.elasticStoreValue;
            }
            if (marker === 'track') {
                return mocks.trackStoreValue;
            }
            if (marker === 'timeline-editing') {
                return mocks.timelineEditingValue;
            }
            if (marker === 'clip-selection') {
                return mocks.clipSelectionValue;
            }
            if (marker === 'warp-states') {
                return { states: Object.fromEntries(mocks.warpStates) };
            }
            if (marker === 'warp') {
                return { clipSettings: new Map(), defaultAlgorithm: 'repitch', globalPitchShift: 0 };
            }
            if (marker === 'transport') {
                return mocks.transport;
            }
            if (marker === 'tempo-map') {
                return mocks.tempoMap;
            }
            return fallback ?? null;
        },
    };
});

vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        transportStore: { __kind: 'transport' },
        tempoMapStore: { __kind: 'tempo-map' },
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        clipSelectionStore: { __kind: 'clip-selection' },
        timelineEditingStore: { __kind: 'timeline-editing' },
        defaultTimelineEditingState: { snapValue: 1 },
        trackStore: {
            __kind: 'track',
            subscribe: vi.fn<TrackStoreSubscribe>((_callback) => () => {}),
        },
        defaultTrackState: { tracks: [], selectedTrackId: null },
        warpStateStore: { __kind: 'warp-states' },
        warpStates: mocks.warpStates,
        getWarpState: (clipId: string) =>
            mocks.warpStates.get(clipId) ?? {
                enabled: false,
                markers: [],
                stretchMode: 'phase-vocoder',
                originalTempo: null,
            },
    };
});

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        setStretchMode: (...args: unknown[]) => {
            mocks.setStretchMode(...args);
            return Promise.resolve();
        },
        addManualWarpMarker: (...args: unknown[]) => {
            mocks.addManualMarker(...args);
            return Promise.resolve();
        },
        removeWarpMarker: (...args: unknown[]) => {
            mocks.removeMarker(...args);
            return Promise.resolve();
        },
        removeWarpMarkers: (...args: unknown[]) => {
            mocks.removeWarpMarkers(...args);
            return Promise.resolve();
        },
        toggleWarpMarkerLock: (...args: unknown[]) => {
            mocks.toggleMarkerLock(...args);
            return Promise.resolve();
        },
        commitWarpMarkerBeatDrag: (...args: unknown[]): Promise<void> =>
            (mocks.commitWarpMarkerBeatDrag(...args) as Promise<void> | undefined) ?? Promise.resolve(),
    };
});

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: () => mocks.background,
}));

vi.mock('../../../stores/elasticAudio', () => ({
    elasticAudioStore: {
        __kind: 'elastic',
        value: mocks.elasticStoreValue,
        set: (v: unknown) => {
            Object.assign(mocks.elasticStoreValue, v as object);
        },
    },
    defaultElasticAudioState: {
        openClipId: null,
        tool: 'select',
        selectedMarkerIds: [],
        redetectingClipId: null,
    },
}));

vi.mock('#/modules/AudioEngine/stores', () => ({
    readNativeClapAuxReturnRecordingRefusal: vi.fn(() => null),
    engineRtDiagnosticsStore: { value: null, subscribe: () => () => {} },
    nativeEngineRearmStore: { value: null, subscribe: () => () => {} },
    audioBufferCache: {
        get: () => ({ duration: mocks.source.seconds }),
        getWaveformPeaks: (...args: unknown[]) => mocks.getWaveformPeaks(...args),
    },
}));

vi.mock('../../../stores/audioWarp', () => ({
    audioWarpStore: { __kind: 'warp' },
    WARP_ALGORITHMS: ['repitch', 'phase-vocoder', 'wsola'],
}));

vi.mock('../../../useCases/audioWarping/getAlgorithmInfo', () => ({
    getAlgorithmInfo: (id: string) => ({
        name: `algo:${id}`,
        available: id === 'repitch',
        description: '',
    }),
}));

vi.mock('../../../useCases/audioWarping/setDefaultAlgorithm', () => ({
    setDefaultAlgorithm: (...args: unknown[]) => mocks.setDefaultAlgorithm(...args),
}));

vi.mock('../../../useCases/elasticAudio/detectElasticEditorTransients', () => ({
    detectElasticEditorTransients: mocks.detect,
}));
vi.mock('../../../useCases/elasticAudio/cancelTransientDetection', () => ({ cancelTransientDetection: mocks.cancel }));

vi.mock('../../../useCases/quantizeTransients', () => ({
    quantizeTransients: (...args: unknown[]) => mocks.quantizeTransients(...args),
}));

vi.mock('../../../useCases/elasticAudio/setElasticSensitivity', () => ({
    setElasticSensitivity: (...args: unknown[]) => mocks.setElasticSensitivity(...args),
}));

vi.mock('../../../useCases/elasticAudio/setElasticTool', () => ({
    setElasticTool: (...args: unknown[]) => mocks.setElasticTool(...args),
}));

vi.mock('../../../useCases/elasticAudio/selectElasticMarkers', () => ({
    selectElasticMarkers: (...args: unknown[]) => mocks.selectElasticMarkers(...args),
}));

import { ElasticEditorPanel } from '../ElasticEditorPanel';

describe('ElasticEditorPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.waveformPeaks.clear();
        mocks.source.seconds = 4;
        mocks.transport.tempo = 120;
        mocks.tempoMap = { changes: [] };
        mocks.background = '#151515';
        preferencesStore.trySet(defaultPreferences);
        mocks.trackStoreValue = {
            tracks: [
                { id: 't1', clips: [{ id: 'c1', type: 'audio', audioBufferId: 'buf-1', startBeat: 0, endBeat: 8 }] },
            ],
            selectedTrackId: 't1',
        };
        mocks.timelineEditingValue = { snapValue: 0.25 };
        mocks.clipSelectionValue = { selectedClipId: 'c1', selectedClipIds: [], marqueeSelection: null };
        mocks.elasticStoreValue = {
            openClipId: 'c1',
            tool: 'select',
            selectedMarkerIds: [],
            redetectingClipId: null,
        };
        mocks.warpStates.set('c1', {
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 1, warpedBeat: 1, origin: 'transient-auto', confidence: 0.9 },
                { id: 'm2', originalBeat: 2, warpedBeat: 2, origin: 'user' },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
    });

    afterEach(() => {
        preferencesStore.trySet(defaultPreferences);
        vi.clearAllMocks();
    });

    it('renders the waveform canvas and marker count for the open clip', () => {
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-waveform-canvas')).toBeInTheDocument();
        expect(screen.getByTestId('elastic-detail-strip')).toHaveTextContent('1 transient, 1 user, 0 locked');
    });

    describe('waveform drawing', () => {
        // The panel paints in an animation frame; each case runs the pending frame explicitly.
        const frames = new Map<number, FrameRequestCallback>();
        let lastFrame = 0;

        function flushFrame(): void {
            const pending = [...frames.values()];
            frames.clear();
            for (const callback of pending) {
                callback(performance.now());
            }
        }

        beforeEach(() => {
            frames.clear();
            vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
                lastFrame += 1;
                frames.set(lastFrame, callback);
                return lastFrame;
            });
            vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
                frames.delete(handle);
            });
        });

        function publishEquivalentSnapshot(): void {
            const state = mocks.warpStates.get('c1');
            if (!state) {
                throw new Error('Missing fixture warp state');
            }
            mocks.warpStates.set('c1', structuredClone(state));
        }

        function observeDrawing() {
            const context = document.createElement('canvas').getContext('2d');
            if (!context) {
                throw new Error('Missing fixture canvas context');
            }
            const strokeColors: string[] = [];
            const fillColors: string[] = [];
            vi.spyOn(context, 'stroke').mockImplementation(() => {
                if (typeof context.strokeStyle !== 'string') {
                    throw new TypeError('Expected a string stroke color');
                }
                strokeColors.push(context.strokeStyle);
            });
            const fill = vi.spyOn(context, 'fillRect').mockImplementation(() => {
                if (typeof context.fillStyle !== 'string') {
                    throw new TypeError('Expected a string fill color');
                }
                fillColors.push(context.fillStyle);
            });
            return { context, fill, line: vi.spyOn(context, 'lineTo'), strokeColors, fillColors };
        }

        afterEach(() => {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        });

        it('paints in the next frame, coalesces changes to the latest arguments and cancels on unmount', () => {
            const drawing = observeDrawing();
            const view = render(<ElasticEditorPanel />);
            expect(drawing.fill).not.toHaveBeenCalled();
            flushFrame();
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, 2560, 120);
            const state = mocks.warpStates.get('c1');
            const marker = state?.markers[0];
            if (!state || !marker) {
                throw new Error('Missing fixture marker');
            }
            drawing.fill.mockClear();
            mocks.warpStates.set('c1', { ...state, markers: [{ ...marker, originalBeat: 80 }] });
            view.rerender(<ElasticEditorPanel />);
            mocks.warpStates.set('c1', { ...state, markers: [{ ...marker, originalBeat: 100 }] });
            view.rerender(<ElasticEditorPanel />);
            expect(frames.size).toBe(1);
            expect(drawing.fill).not.toHaveBeenCalled();
            flushFrame();
            // contentBeats = 100 + 8 at 40 px per beat; the superseded 80-beat width never paints.
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, 4320, 120);
            expect(drawing.fill).not.toHaveBeenCalledWith(0, 0, 3520, 120);
            drawing.fill.mockClear();
            mocks.warpStates.set('c1', { ...state, markers: [{ ...marker, originalBeat: 120 }] });
            view.rerender(<ElasticEditorPanel />);
            view.unmount();
            flushFrame();
            expect(drawing.fill).not.toHaveBeenCalled();
        });

        it('does not clear or resubmit pixels for a distinct authoritative snapshot with equal visual inputs', () => {
            const drawing = observeDrawing();
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, 2560, 120);
            expect(drawing.line).toHaveBeenCalledWith(40, 120);
            const fills = drawing.fill.mock.calls.length;
            const lines = drawing.line.mock.calls.length;
            const backingWidth = vi.spyOn(canvas, 'width', 'set');
            const backingHeight = vi.spyOn(canvas, 'height', 'set');
            publishEquivalentSnapshot();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(drawing.fill).toHaveBeenCalledTimes(fills);
            expect(drawing.line).toHaveBeenCalledTimes(lines);
            expect(backingWidth).not.toHaveBeenCalled();
            expect(backingHeight).not.toHaveBeenCalled();
        });

        it.each(['warpedBeat', 'originalBeat', 'origin', 'confidence', 'locked'] as const)(
            'redraws changed marker %s even when the marker array identity is retained',
            (field) => {
                const drawing = observeDrawing();
                const view = render(<ElasticEditorPanel />);
                flushFrame();
                drawing.fill.mockClear();
                drawing.line.mockClear();
                const state = mocks.warpStates.get('c1');
                const marker = state?.markers[0];
                if (!state || !marker) {
                    throw new Error('Missing fixture marker');
                }
                if (field === 'origin') {
                    marker.origin = 'grid-snap';
                } else if (field === 'locked') {
                    marker.locked = true;
                } else {
                    marker[field] = field === 'confidence' ? 0.2 : 80;
                }
                mocks.warpStates.set('c1', {
                    enabled: state.enabled,
                    markers: state.markers,
                    stretchMode: state.stretchMode,
                    originalTempo: state.originalTempo,
                });
                view.rerender(<ElasticEditorPanel />);
                flushFrame();
                expect(drawing.fill).toHaveBeenCalledWith(
                    0,
                    0,
                    field === 'originalBeat' || field === 'warpedBeat' ? 3520 : 2560,
                    120
                );
                if (field === 'warpedBeat') {
                    expect(drawing.line).toHaveBeenCalledWith(3200, 120);
                } else if (field === 'locked') {
                    expect(drawing.fill).toHaveBeenCalledWith(38, 10, 4, 4);
                } else if (field === 'origin') {
                    expect(drawing.strokeColors).toContain('rgba(120, 190, 130, 0.85)');
                } else if (field === 'confidence') {
                    expect(drawing.strokeColors).toContain('rgba(99, 160, 214, 0.46)');
                }
            }
        );

        it.each(['source', 'peaks', 'width', 'height', 'dpr', 'theme', 'zoom', 'scroll'])(
            'redraws after changing %s',
            (input) => {
                const drawing = observeDrawing();
                const view = render(<ElasticEditorPanel />);
                flushFrame();
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                const container = canvas.parentElement;
                if (!container) {
                    throw new Error('Missing waveform container');
                }
                drawing.fill.mockClear();
                if (input === 'source') {
                    mocks.trackStoreValue.tracks[0]!.clips[0]!.audioBufferId = 'buf-2';
                } else if (input === 'peaks') {
                    mocks.waveformPeaks.set('buf-1:320', new Float32Array(320).fill(0.8));
                } else if (input === 'width' || input === 'height') {
                    Object.defineProperty(container, input === 'width' ? 'clientWidth' : 'clientHeight', {
                        configurable: true,
                        value: input === 'width' ? 3000 : 180,
                    });
                } else if (input === 'dpr') {
                    vi.stubGlobal('devicePixelRatio', 2);
                } else if (input === 'theme') {
                    mocks.background = '#202020';
                } else if (input === 'zoom') {
                    fireEvent.keyDown(screen.getByRole('slider', { name: 'Waveform zoom' }), { key: 'ArrowRight' });
                } else {
                    container.scrollLeft = 40;
                    fireEvent.scroll(container);
                }
                publishEquivalentSnapshot();
                view.rerender(<ElasticEditorPanel />);
                flushFrame();
                expect(drawing.fill).toHaveBeenCalled();
                if (input === 'source') {
                    expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-2', 320);
                } else if (input === 'peaks') {
                    expect(drawing.line).toHaveBeenCalledWith(0, expect.closeTo(16.8, 4));
                } else if (input === 'width' || input === 'height') {
                    expect(drawing.fill).toHaveBeenCalledWith(
                        0,
                        0,
                        input === 'width' ? 3000 : 2560,
                        input === 'height' ? 180 : 120
                    );
                } else if (input === 'dpr') {
                    expect(canvas.width).toBe(5120);
                    expect(canvas.height).toBe(240);
                } else if (input === 'theme') {
                    expect(drawing.fillColors).toContain('#202020');
                } else if (input === 'zoom') {
                    expect(canvas.width).toBe(3200);
                }
            }
        );

        it('redraws after the canvas or its context is replaced', () => {
            const drawing = observeDrawing();
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const originalCanvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            const replacementContext = { ...drawing.context, fillRect: vi.fn() };
            Object.defineProperty(originalCanvas, 'getContext', {
                configurable: true,
                value: (kind: string) => (kind === '2d' ? replacementContext : null),
            });
            publishEquivalentSnapshot();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(replacementContext.fillRect).toHaveBeenCalledWith(0, 0, 2560, 120);

            mocks.elasticStoreValue = { ...mocks.elasticStoreValue, openClipId: 'missing' };
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            drawing.fill.mockClear();
            mocks.elasticStoreValue = { ...mocks.elasticStoreValue, openClipId: 'c1' };
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(screen.getByTestId('elastic-waveform-canvas')).not.toBe(originalCanvas);
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, 2560, 120);
            drawing.fill.mockClear();
            fireEvent(originalCanvas, new Event('contextrestored'));
            flushFrame();
            expect(drawing.fill).not.toHaveBeenCalled();
        });

        it('updates the visible marker window on scroll and container resize without changing content width', () => {
            const state = mocks.warpStates.get('c1');
            if (!state) {
                throw new Error('Missing fixture warp state');
            }
            state.markers = Array.from({ length: 201 }, (_, index) => ({
                id: `marker-${index}`,
                originalBeat: index * 2,
                warpedBeat: index * 2,
            }));
            const drawing = observeDrawing();
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            const container = canvas.parentElement;
            if (!container) {
                throw new Error('Missing waveform container');
            }
            Object.defineProperty(container, 'clientWidth', { configurable: true, value: 100 });
            publishEquivalentSnapshot();
            drawing.line.mockClear();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(drawing.line).toHaveBeenCalledWith(5, 0);
            expect(drawing.line).not.toHaveBeenCalledWith(8005, 0);

            drawing.line.mockClear();
            container.scrollLeft = 8000;
            fireEvent.scroll(container);
            flushFrame();
            expect(drawing.line).toHaveBeenCalledWith(8005, 0);
            expect(drawing.line).not.toHaveBeenCalledWith(5, 0);
            expect(drawing.line).not.toHaveBeenCalledWith(8245, 0);

            Object.defineProperty(container, 'clientWidth', { configurable: true, value: 300 });
            publishEquivalentSnapshot();
            drawing.line.mockClear();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(canvas.width).toBe(16320);
            expect(drawing.line).toHaveBeenCalledWith(8245, 0);
        });

        it('keeps the canvas size when markers are added to a clip longer than the default extent', () => {
            const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
            const state = mocks.warpStates.get('c1');
            if (!clip || !state) {
                throw new Error('Missing fixture clip or warp state');
            }
            clip.endBeat = 240;
            state.markers = [];
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            const widthBeforeDetect = canvas.width;
            expect(widthBeforeDetect).toBe((240 + 8) * 40);

            state.markers = [{ id: 'late', originalBeat: 200, warpedBeat: 200, origin: 'transient-auto' }];
            publishEquivalentSnapshot();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();

            expect(canvas.width).toBe(widthBeforeDetect);
        });

        describe('beat space', () => {
            const TEMPO = 120;
            const BEAT_WIDTH = 40;
            const TRANSIENT_SECONDS = 100;
            const TRANSIENT_BEAT = (TRANSIENT_SECONDS * TEMPO) / 60;
            const PEAK_HEIGHT_Y = 120 / 2 - 1 * (120 / 2) * 0.9;

            /** One loud peak at the bin that holds the transient, for a source of `seconds`. */
            function publishImpulse(seconds: number): number {
                const bins = Math.floor(((seconds * TEMPO) / 60) * BEAT_WIDTH);
                const peaks = new Float32Array(bins);
                const bin = Math.floor((TRANSIENT_SECONDS / seconds) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                return bin;
            }

            /** The x where the painted waveform peaks, and the x of each marker stroke. */
            function observeBeatSpace() {
                const drawing = observeDrawing();
                const moves: number[] = [];
                const peakXs: number[] = [];
                const markerXs: number[] = [];
                vi.spyOn(drawing.context, 'moveTo').mockImplementation((x) => {
                    moves.push(x);
                });
                vi.spyOn(drawing.context, 'lineTo').mockImplementation((x, y) => {
                    if (Math.abs(y - PEAK_HEIGHT_Y) < 1e-6 && !peakXs.includes(x)) {
                        peakXs.push(x);
                    }
                });
                vi.spyOn(drawing.context, 'stroke').mockImplementation(() => {
                    if (drawing.context.strokeStyle === 'rgba(99, 160, 214, 0.90)' && moves.length > 0) {
                        markerXs.push(moves[moves.length - 1]!);
                    }
                });
                return { drawing, peakXs, markerXs };
            }

            function detectedMarker(): void {
                const state = mocks.warpStates.get('c1');
                if (!state) {
                    throw new Error('Missing fixture warp state');
                }
                state.originalTempo = TEMPO;
                state.markers = [
                    {
                        id: 'late',
                        originalBeat: TRANSIENT_BEAT,
                        warpedBeat: TRANSIENT_BEAT,
                        origin: 'transient-auto',
                        confidence: 1,
                    },
                ];
            }

            it('draws a marker at the x of the waveform peak it marks for an untrimmed clip', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                if (!clip) {
                    throw new Error('Missing fixture clip');
                }
                // A 240-beat source on a clip as long as the source: the canvas is wider than the source.
                mocks.source.seconds = 120;
                clip.endBeat = 240;
                const bin = publishImpulse(120);
                detectedMarker();
                const observed = observeBeatSpace();
                render(<ElasticEditorPanel />);
                flushFrame();

                expect(observed.markerXs).toEqual([TRANSIENT_BEAT * BEAT_WIDTH]);
                expect(observed.peakXs).toHaveLength(1);
                expect(Math.abs(observed.peakXs[0]! - observed.markerXs[0]!)).toBeLessThanOrEqual(1);
                expect(observed.peakXs[0]).toBe(bin);
            });

            it('keeps saved markers aligned with the same source bins after a live tempo change', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.source.seconds = 120;
                clip.endBeat = 240;
                const bin = publishImpulse(120);
                detectedMarker();
                const savedMarkers = structuredClone(state.markers);
                const observed = observeBeatSpace();
                const view = render(<ElasticEditorPanel />);
                flushFrame();

                mocks.transport.tempo = 60;
                view.rerender(<ElasticEditorPanel />);
                flushFrame();

                expect(observed.markerXs.at(-1)).toBe(TRANSIENT_BEAT * BEAT_WIDTH);
                expect(observed.peakXs.at(-1)).toBe(bin);
                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 9600);
                expect(state.markers).toEqual(savedMarkers);
            });

            it('moves the drawn peak x when a warp marker is moved and redraws when warp enabled toggles', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.source.seconds = 2;
                clip.endBeat = 4;
                const bins = Math.floor(((2 * TEMPO) / 60) * BEAT_WIDTH);
                const peaks = new Float32Array(bins);
                const midBin = Math.floor(bins / 2);
                peaks[midBin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.enabled = true;
                state.originalTempo = TEMPO;
                state.markers = [
                    { id: 'm0', originalBeat: 0, warpedBeat: 0, origin: 'user' },
                    { id: 'm1', originalBeat: 2, warpedBeat: 2, origin: 'user' },
                    { id: 'm2', originalBeat: 4, warpedBeat: 4, origin: 'user' },
                ];
                const observed = observeBeatSpace();
                const view = render(<ElasticEditorPanel />);
                flushFrame();
                expect(observed.peakXs.at(-1)).toBeCloseTo(2 * BEAT_WIDTH, 0);

                // Move m1 from warpedBeat 2 to 3 -> peak moves from 80 to 120.
                observed.peakXs.length = 0;
                mocks.warpStates.set('c1', {
                    ...state,
                    markers: [
                        { id: 'm0', originalBeat: 0, warpedBeat: 0, origin: 'user' },
                        { id: 'm1', originalBeat: 2, warpedBeat: 3, origin: 'user' },
                        { id: 'm2', originalBeat: 4, warpedBeat: 4, origin: 'user' },
                    ],
                });
                view.rerender(<ElasticEditorPanel />);
                flushFrame();
                expect(observed.peakXs.at(-1)).toBeCloseTo(3 * BEAT_WIDTH, 0);

                // Toggle enabled off with identical markers -> must redraw back to linear x = 80.
                observed.peakXs.length = 0;
                const movedState = mocks.warpStates.get('c1')!;
                mocks.warpStates.set('c1', { ...movedState, enabled: false });
                view.rerender(<ElasticEditorPanel />);
                flushFrame();
                expect(observed.peakXs.at(-1)).toBeCloseTo(2 * BEAT_WIDTH, 0);
            });

            it('draws a marker at the x of the waveform peak it marks for a clip with a trimmed head', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0] as
                    { endBeat: number; audioOffsetSeconds?: number } | undefined;
                if (!clip) {
                    throw new Error('Missing fixture clip');
                }
                mocks.source.seconds = 120;
                // The head is trimmed 60 s (120 beats): the audible window is file beats 120 to 240.
                clip.audioOffsetSeconds = 60;
                clip.endBeat = 120;
                const bin = publishImpulse(120);
                detectedMarker();
                const observed = observeBeatSpace();
                render(<ElasticEditorPanel />);
                flushFrame();

                expect(observed.markerXs).toEqual([TRANSIENT_BEAT * BEAT_WIDTH]);
                expect(observed.peakXs).toHaveLength(1);
                expect(Math.abs(observed.peakXs[0]! - observed.markerXs[0]!)).toBeLessThanOrEqual(1);
                expect(observed.peakXs[0]).toBe(bin);
                // The editor opens scrolled to the audible window and dims the trimmed head.
                const container = screen.getByTestId('elastic-waveform-canvas').parentElement;
                expect(container?.scrollLeft).toBe(120 * BEAT_WIDTH);
                expect(observed.drawing.fill).toHaveBeenCalledWith(0, 0, 120 * BEAT_WIDTH, 120);
            });

            it('uses clip-start tempo for a legacy beat offset when scrolling and dimming', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0] as
                    { audioOffsetBeats?: number; clipStartTempo?: number } | undefined;
                if (!clip) {
                    throw new Error('Missing fixture clip');
                }
                mocks.source.seconds = 120;
                clip.audioOffsetBeats = 2;
                clip.clipStartTempo = 60;
                const drawing = observeDrawing();

                render(<ElasticEditorPanel />);
                flushFrame();

                const container = screen.getByTestId('elastic-waveform-canvas').parentElement;
                expect(container?.scrollLeft).toBe(4 * BEAT_WIDTH);
                expect(drawing.fill).toHaveBeenCalledWith(0, 0, 4 * BEAT_WIDTH, 120);
                expect(drawing.fill).not.toHaveBeenCalledWith(0, 0, 2 * BEAT_WIDTH, 120);
            });

            type StretchedClip = { endBeat: number; stretchMode?: string; stretchRatio?: number };

            function fixtureClip(): StretchedClip {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0] as StretchedClip | undefined;
                if (!clip) {
                    throw new Error('Missing fixture clip');
                }
                return clip;
            }

            it('ends the audible window at the source position a stretched clip reaches', () => {
                const clip = fixtureClip();
                // An 8-beat clip at ratio 2 plays 16 beats of the file.
                mocks.source.seconds = 40;
                clip.stretchMode = 'repitch';
                clip.stretchRatio = 2;
                const drawing = observeDrawing();
                render(<ElasticEditorPanel />);
                flushFrame();

                const width = screen.getByTestId('elastic-waveform-canvas').style.width;
                expect(width).toBe(`${88 * BEAT_WIDTH}px`);
                expect(drawing.fill).toHaveBeenCalledWith(16 * BEAT_WIDTH, 0, 88 * BEAT_WIDTH - 16 * BEAT_WIDTH, 120);
            });

            it('ignores the stored ratio for a clip whose stretch mode is off', () => {
                const clip = fixtureClip();
                mocks.source.seconds = 40;
                clip.stretchMode = 'off';
                clip.stretchRatio = 2;
                const drawing = observeDrawing();
                render(<ElasticEditorPanel />);
                flushFrame();

                expect(drawing.fill).toHaveBeenCalledWith(8 * BEAT_WIDTH, 0, 88 * BEAT_WIDTH - 8 * BEAT_WIDTH, 120);
            });

            it('leaves undimmed only the source a looped clip replays on every pass', () => {
                const clip = fixtureClip() as StretchedClip & { loopEnabled?: boolean; loopLength?: number };
                // A 16-beat clip looping 4 beats plays file beats 0 to 4 (2 s) on every pass.
                mocks.source.seconds = 40;
                clip.endBeat = 16;
                clip.loopEnabled = true;
                clip.loopLength = 4;
                const drawing = observeDrawing();
                render(<ElasticEditorPanel />);
                flushFrame();

                const loopEndX = 4 * BEAT_WIDTH;
                const width = 88 * BEAT_WIDTH;
                expect(drawing.fill).toHaveBeenCalledWith(loopEndX, 0, width - loopEndX, 120);
                expect(drawing.fill).not.toHaveBeenCalledWith(16 * BEAT_WIDTH, 0, width - 16 * BEAT_WIDTH, 120);
            });

            it('leaves undimmed the source a stretched looped clip consumes on every pass', () => {
                const clip = fixtureClip() as StretchedClip & { loopEnabled?: boolean; loopLength?: number };
                // Playback restarts each 4-beat pass at file beat 0 and reads source at twice the timeline
                // rate (`offset + ratio * elapsed`), so a pass consumes 4 x 2 = 8 file beats.
                mocks.source.seconds = 40;
                clip.endBeat = 16;
                clip.loopEnabled = true;
                clip.loopLength = 4;
                clip.stretchMode = 'repitch';
                clip.stretchRatio = 2;
                const drawing = observeDrawing();
                render(<ElasticEditorPanel />);
                flushFrame();

                const passEndX = 8 * BEAT_WIDTH;
                const width = 88 * BEAT_WIDTH;
                expect(drawing.fill).toHaveBeenCalledWith(passEndX, 0, width - passEndX, 120);
                expect(drawing.fill).not.toHaveBeenCalledWith(4 * BEAT_WIDTH, 0, width - 4 * BEAT_WIDTH, 120);
            });

            it('sizes the canvas to the whole source when the source is far longer than the clip', () => {
                const clip = fixtureClip();
                // A 4-beat clip of a 120-beat source: only the source extent makes the canvas this wide.
                mocks.source.seconds = 60;
                clip.endBeat = 4;
                observeDrawing();
                render(<ElasticEditorPanel />);
                flushFrame();

                expect(screen.getByTestId('elastic-waveform-canvas').style.width).toBe(`${(120 + 8) * BEAT_WIDTH}px`);
            });

            it('strokes only the peak bins near the viewport of a long source', () => {
                const clip = fixtureClip() as StretchedClip & { audioOffsetSeconds?: number };
                // 120 beats is 4800 bins. The editor opens scrolled to beat 50 (x 2000) in a 200 px viewport.
                mocks.source.seconds = 60;
                clip.audioOffsetSeconds = 25;
                mocks.waveformPeaks.set('buf-1:4800', new Float32Array(4800).fill(0.5));
                const drawing = observeDrawing();
                const upperEdgeY = 120 / 2 - 0.5 * (120 / 2) * 0.9;
                const peakXs: number[] = [];
                vi.spyOn(drawing.context, 'lineTo').mockImplementation((x, y) => {
                    if (Math.abs(y - upperEdgeY) < 1e-6) {
                        peakXs.push(x);
                    }
                });
                render(<ElasticEditorPanel />);
                const container = screen.getByTestId('elastic-waveform-canvas').parentElement;
                if (!container) {
                    throw new Error('Missing waveform container');
                }
                Object.defineProperty(container, 'clientWidth', { configurable: true, value: 200 });
                flushFrame();

                expect(container.scrollLeft).toBe(2000);
                expect(peakXs[0]).toBe(2000 - 16);
                expect(peakXs[peakXs.length - 1]).toBe(2200 + 16);
                expect(peakXs).toHaveLength(200 + 2 * 16 + 1);
            });

            function stubScrolledCanvasRect(canvas: HTMLCanvasElement, container: HTMLElement): void {
                canvas.getBoundingClientRect = () => ({
                    left: -container.scrollLeft,
                    top: 0,
                    right: 0,
                    bottom: 0,
                    width: 0,
                    height: 0,
                    x: -container.scrollLeft,
                    y: 0,
                    toJSON: () => ({}),
                });
            }

            it('hit-tests and adds markers using scrolled canvas coordinates after automatic scroll', () => {
                const clip = fixtureClip() as StretchedClip & { audioOffsetSeconds?: number };
                const state = mocks.warpStates.get('c1');
                if (!state) {
                    throw new Error('Missing fixture warp state');
                }
                mocks.source.seconds = 60;
                clip.audioOffsetSeconds = 25;
                state.markers = [{ id: 'm-late', originalBeat: 52, warpedBeat: 52, origin: 'user' }];
                observeDrawing();

                const view = render(<ElasticEditorPanel />);
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                const container = canvas.parentElement;
                if (!container) {
                    throw new Error('Missing waveform container');
                }
                Object.defineProperty(container, 'clientWidth', { configurable: true, value: 200 });
                stubScrolledCanvasRect(canvas, container);
                canvas.setPointerCapture = vi.fn();
                flushFrame();
                expect(container.scrollLeft).toBe(2000);

                fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 1 });
                expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m-late']);

                mocks.elasticStoreValue = { ...mocks.elasticStoreValue, tool: 'add-marker' as unknown as 'select' };
                view.rerender(<ElasticEditorPanel />);
                fireEvent.pointerDown(canvas, { clientX: 120, pointerId: 2 });
                expect(mocks.addManualMarker).toHaveBeenCalledWith({ clipId: 'c1', beat: 53 });
            });

            it('redraws dimmed windows when the tempo map changes', () => {
                mocks.source.seconds = 40;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
                    ],
                };
                const drawing = observeDrawing();
                const view = render(<ElasticEditorPanel />);
                flushFrame();

                const width = 88 * BEAT_WIDTH;
                expect(drawing.fill).toHaveBeenCalledWith(12 * BEAT_WIDTH, 0, width - 12 * BEAT_WIDTH, 120);

                drawing.fill.mockClear();
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 4, tempo: 240, curve: 'instant' },
                    ],
                };
                view.rerender(<ElasticEditorPanel />);
                flushFrame();

                expect(drawing.fill).toHaveBeenCalledWith(6 * BEAT_WIDTH, 0, width - 6 * BEAT_WIDTH, 120);
            });

            it('aligns peaks, markers, bin count, and audible window using warpState.originalTempo when it differs from transport tempo', () => {
                const state = mocks.warpStates.get('c1');
                if (!state) {
                    throw new Error('Missing fixture warp state');
                }
                mocks.source.seconds = 60;
                mocks.transport.tempo = 180;
                state.originalTempo = 90;
                const bins = 3600;
                const peaks = new Float32Array(bins);
                const bin = Math.floor((30 / 60) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.markers = [
                    {
                        id: 'm-90',
                        originalBeat: 45,
                        warpedBeat: 45,
                        origin: 'transient-auto',
                        confidence: 1,
                    },
                ];
                const observed = observeBeatSpace();

                render(<ElasticEditorPanel />);
                flushFrame();

                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 3600);
                expect(mocks.getWaveformPeaks).not.toHaveBeenCalledWith('buf-1', 7200);
                expect(observed.markerXs).toEqual([45 * BEAT_WIDTH]);
                expect(observed.peakXs).toEqual([bin]);
                expect(observed.peakXs[0]).toBe(1800);
                const width = (90 + 8) * BEAT_WIDTH;
                expect(observed.drawing.fill).toHaveBeenCalledWith(4 * BEAT_WIDTH, 0, width - 4 * BEAT_WIDTH, 120);
            });

            it('uses base transport tempo instead of clip-start tempo when originalTempo is null and markers exist', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.transport.tempo = 120;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
                    ],
                };
                clip.startBeat = 4;
                clip.endBeat = 8;
                mocks.source.seconds = 10;
                const bins = 800;
                const peaks = new Float32Array(bins);
                const bin = Math.floor((2 / 10) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.originalTempo = null;
                state.markers = [{ id: 'u1', originalBeat: 4, warpedBeat: 4, origin: 'transient-auto', confidence: 1 }];
                const observed = observeBeatSpace();

                render(<ElasticEditorPanel />);
                flushFrame();

                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 800);
                expect(mocks.getWaveformPeaks).not.toHaveBeenCalledWith('buf-1', 400);
                expect(observed.markerXs).toEqual([160]);
                expect(observed.peakXs).toEqual([160]);
            });

            it('uses clip-start tempo from the tempo map when originalTempo is null and no markers exist', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.transport.tempo = 120;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
                    ],
                };
                clip.startBeat = 4;
                clip.endBeat = 8;
                mocks.source.seconds = 60;
                state.originalTempo = null;
                state.markers = [];
                observeDrawing();

                render(<ElasticEditorPanel />);
                flushFrame();

                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 2400);
                expect(mocks.getWaveformPeaks).not.toHaveBeenCalledWith('buf-1', 4800);
            });

            it('aligns waveform peaks, marker position, marker drag, and audible-window edge across a stepped tempo change', async () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.transport.tempo = 120;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 8, tempo: 60, curve: 'instant' },
                    ],
                };
                // 16 beats from bar 1 (beat 0): beats 0..8 at 120 BPM = 4 s, beats 8..16 at 60 BPM = 8 s → 12 s total = 24 beats at 120 BPM.
                clip.startBeat = 0;
                clip.endBeat = 16;
                mocks.source.seconds = 20;
                const bins = Math.floor(((20 * 120) / 60) * BEAT_WIDTH);
                const peaks = new Float32Array(bins);
                const transientSeconds = 10;
                const transientBeat = (transientSeconds * 120) / 60;
                const bin = Math.floor((transientSeconds / 20) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.originalTempo = 120;
                state.markers = [
                    {
                        id: 'm-step',
                        originalBeat: transientBeat,
                        warpedBeat: transientBeat,
                        origin: 'transient-auto',
                        confidence: 1,
                    },
                ];
                const observed = observeBeatSpace();

                render(<ElasticEditorPanel />);
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                canvas.setPointerCapture = vi.fn();
                canvas.releasePointerCapture = vi.fn();
                flushFrame();

                const width = 2560;
                expect(observed.markerXs).toEqual([transientBeat * BEAT_WIDTH]);
                expect(observed.peakXs).toEqual([bin]);
                expect(Math.abs(observed.peakXs[0]! - observed.markerXs[0]!)).toBeLessThanOrEqual(1);
                expect(observed.drawing.fill).toHaveBeenCalledWith(24 * BEAT_WIDTH, 0, width - 24 * BEAT_WIDTH, 120);

                fireEvent.pointerDown(canvas, { clientX: transientBeat * BEAT_WIDTH, pointerId: 9 });
                await act(async () => {
                    fireEvent.pointerMove(canvas, { clientX: (transientBeat + 1) * BEAT_WIDTH, pointerId: 9 });
                    fireEvent.pointerUp(canvas, { pointerId: 9 });
                });
                expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
                    clipId: 'c1',
                    markerId: 'm-step',
                    warpedBeat: transientBeat + 1,
                });
            });

            it('aligns waveform peaks, marker position, marker drag, and audible-window edge across a linear tempo ramp', async () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.transport.tempo = 120;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 60, curve: 'linear' },
                        { id: 't1', beat: 4, tempo: 120, curve: 'instant' },
                    ],
                };
                // Linear ramp 60→120 over beats 0..4 takes 60 * 4 * ln(2) / 60 = 4 * ln(2) s.
                // At sourceTempo 60 BPM, that equals 4 * ln(2) source beats.
                clip.startBeat = 0;
                clip.endBeat = 4;
                mocks.source.seconds = 10;
                const sourceTempo = 60;
                const bins = Math.floor(((10 * sourceTempo) / 60) * BEAT_WIDTH);
                const peaks = new Float32Array(bins);
                const transientSeconds = 2;
                const transientBeat = (transientSeconds * sourceTempo) / 60;
                const bin = Math.floor((transientSeconds / 10) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.originalTempo = sourceTempo;
                state.markers = [
                    {
                        id: 'm-ramp',
                        originalBeat: transientBeat,
                        warpedBeat: transientBeat,
                        origin: 'transient-auto',
                        confidence: 1,
                    },
                ];
                const observed = observeBeatSpace();

                render(<ElasticEditorPanel />);
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                canvas.setPointerCapture = vi.fn();
                canvas.releasePointerCapture = vi.fn();
                flushFrame();

                const rampEndX = 4 * Math.LN2 * BEAT_WIDTH;
                const width = 2560;
                expect(observed.markerXs).toEqual([transientBeat * BEAT_WIDTH]);
                expect(observed.peakXs).toEqual([bin]);
                expect(Math.abs(observed.peakXs[0]! - observed.markerXs[0]!)).toBeLessThanOrEqual(1);
                expect(observed.drawing.fill).toHaveBeenCalledWith(
                    expect.closeTo(rampEndX, 3),
                    0,
                    expect.closeTo(width - rampEndX, 3),
                    120
                );

                fireEvent.pointerDown(canvas, { clientX: transientBeat * BEAT_WIDTH, pointerId: 10 });
                await act(async () => {
                    fireEvent.pointerMove(canvas, { clientX: (transientBeat + 0.5) * BEAT_WIDTH, pointerId: 10 });
                    fireEvent.pointerUp(canvas, { pointerId: 10 });
                });
                expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
                    clipId: 'c1',
                    markerId: 'm-ramp',
                    warpedBeat: transientBeat + 0.5,
                });
            });

            it('keeps waveform bin count and marker alignment stable when the first manual marker stamps clip-start tempo', () => {
                const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
                const state = mocks.warpStates.get('c1');
                if (!clip || !state) {
                    throw new Error('Missing fixture clip or warp state');
                }
                mocks.transport.tempo = 120;
                mocks.tempoMap = {
                    changes: [
                        { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
                    ],
                };
                clip.startBeat = 4;
                clip.endBeat = 8;
                mocks.source.seconds = 60;
                // At 60 BPM, 60 s is 60 beats → 2400 bins; a 2 s impulse sits at beat 2 (bin 80, x = 80).
                const bins = 2400;
                const peaks = new Float32Array(bins);
                const bin = Math.floor((2 / 60) * bins);
                peaks[bin] = 1;
                mocks.waveformPeaks.set(`buf-1:${bins}`, peaks);
                state.originalTempo = null;
                state.markers = [];
                mocks.elasticStoreValue = { ...mocks.elasticStoreValue, tool: 'add-marker' as unknown as 'select' };
                const observed = observeBeatSpace();
                const userMarkerXs: number[] = [];
                let lastMoveX = 0;
                vi.spyOn(observed.drawing.context, 'moveTo').mockImplementation((x) => {
                    lastMoveX = x;
                });
                vi.spyOn(observed.drawing.context, 'stroke').mockImplementation(() => {
                    if (observed.drawing.context.strokeStyle === 'rgba(220, 150, 60, 0.9)') {
                        userMarkerXs.push(lastMoveX);
                    }
                });

                const view = render(<ElasticEditorPanel />);
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                canvas.setPointerCapture = vi.fn();
                flushFrame();
                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 2400);

                fireEvent.pointerDown(canvas, { clientX: 2 * BEAT_WIDTH, pointerId: 11 });
                expect(mocks.addManualMarker).toHaveBeenCalledWith({ clipId: 'c1', beat: 2 });

                // First manual marker add stamps originalTempo to clip-start tempo (60 BPM),
                // keeping bin count at 2400 instead of jumping to 4800 (120 BPM base) and aligning the marker with the 2 s peak.
                mocks.warpStates.set('c1', {
                    ...state,
                    originalTempo: 60,
                    markers: [{ id: 'u1', originalBeat: 2, warpedBeat: 2, origin: 'user', locked: false }],
                });
                observed.peakXs.length = 0;
                view.rerender(<ElasticEditorPanel />);
                flushFrame();

                expect(mocks.getWaveformPeaks).toHaveBeenLastCalledWith('buf-1', 2400);
                expect(mocks.getWaveformPeaks).not.toHaveBeenCalledWith('buf-1', 4800);
                expect(userMarkerXs).toEqual([2 * BEAT_WIDTH]);
                expect(observed.peakXs).toEqual([bin]);
                expect(Math.abs(observed.peakXs[0]! - userMarkerXs[0]!)).toBeLessThanOrEqual(1);
            });

            it('paints and hit-tests virtualized markers in the auto-scrolled viewport before any scroll event', () => {
                const clip = fixtureClip() as StretchedClip & { audioOffsetSeconds?: number };
                const state = mocks.warpStates.get('c1');
                if (!state) {
                    throw new Error('Missing fixture warp state');
                }
                clip.audioOffsetSeconds = 25;
                mocks.source.seconds = 60;
                state.markers = [
                    ...Array.from({ length: 200 }, (_, i) => ({
                        id: `m-${i}`,
                        originalBeat: i * 0.05,
                        warpedBeat: i * 0.05,
                        origin: 'user' as const,
                    })),
                    { id: 'm-late', originalBeat: 52, warpedBeat: 52, origin: 'user' as const },
                ];
                const drawing = observeDrawing();
                const paintedUserMarkerXs: number[] = [];
                let lastMoveX = 0;
                vi.spyOn(drawing.context, 'moveTo').mockImplementation((x) => {
                    lastMoveX = x;
                });
                vi.spyOn(drawing.context, 'stroke').mockImplementation(() => {
                    if (drawing.context.strokeStyle === 'rgba(220, 150, 60, 0.9)') {
                        paintedUserMarkerXs.push(lastMoveX);
                    }
                });

                render(<ElasticEditorPanel />);
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                const container = canvas.parentElement;
                if (!container) {
                    throw new Error('Missing waveform container');
                }
                Object.defineProperty(container, 'clientWidth', { configurable: true, value: 200 });
                stubScrolledCanvasRect(canvas, container);
                canvas.setPointerCapture = vi.fn();
                flushFrame();

                expect(container.scrollLeft).toBe(2000);
                expect(paintedUserMarkerXs).toEqual([2080]);

                fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 1 });
                expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m-late']);
            });
        });

        it('keeps the backing store within the canvas limits for a long clip at a high pixel ratio', () => {
            const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
            if (!clip) {
                throw new Error('Missing fixture clip');
            }
            clip.endBeat = 1000;
            vi.stubGlobal('devicePixelRatio', 2);
            const drawing = observeDrawing();
            render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            const cssWidth = (1000 + 8) * 40;

            expect(canvas.width).toBeGreaterThan(0);
            expect(canvas.width).toBeLessThanOrEqual(65535);
            expect(canvas.height).toBeLessThanOrEqual(65535);
            expect(canvas.width * canvas.height).toBeLessThanOrEqual(268435456);
            expect(canvas.style.width).toBe(`${cssWidth}px`);
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, cssWidth, 120);
        });

        it('keeps the backing store within the canvas area limit in a tall pane', () => {
            const clip = mocks.trackStoreValue.tracks[0]?.clips[0];
            if (!clip) {
                throw new Error('Missing fixture clip');
            }
            clip.endBeat = 800;
            vi.stubGlobal('devicePixelRatio', 2);
            const drawing = observeDrawing();
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            const container = canvas.parentElement;
            if (!container) {
                throw new Error('Missing waveform container');
            }
            // Each side stays under the per-side limit at the full pixel ratio (64,640 x 4,600),
            // while their product passes the area limit, so only the area bound can hold it.
            Object.defineProperty(container, 'clientHeight', { configurable: true, value: 2300 });
            publishEquivalentSnapshot();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            const cssWidth = (800 + 8) * 40;

            expect(canvas.width).toBeGreaterThan(0);
            expect(canvas.height).toBeGreaterThan(0);
            expect(canvas.width * canvas.height).toBeLessThanOrEqual(268435456);
            expect(canvas.style.width).toBe(`${cssWidth}px`);
            expect(canvas.style.height).toBe('2300px');
            expect(drawing.fill).toHaveBeenCalledWith(0, 0, cssWidth, 2300);
        });

        it.each(['width', 'height', 'context reset', 'context restored'])(
            'restores pixels after an external %s even when visual inputs are unchanged',
            (reset) => {
                const drawing = observeDrawing();
                const view = render(<ElasticEditorPanel />);
                flushFrame();
                const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
                drawing.fill.mockClear();
                if (reset === 'width' || reset === 'height') {
                    const size = canvas[reset];
                    canvas[reset] = size;
                }
                if (reset !== 'context restored') {
                    // jsdom does not implement the default drawing-state reset of native Canvas2D.
                    drawing.context.strokeStyle = '#000000';
                }
                if (reset === 'context restored') {
                    fireEvent(canvas, new Event('contextlost'));
                    fireEvent(canvas, new Event('contextrestored'));
                    expect(drawing.fill).toHaveBeenCalledWith(0, 0, 2560, 120);
                }
                publishEquivalentSnapshot();
                view.rerender(<ElasticEditorPanel />);
                flushFrame();
                expect(drawing.fill).toHaveBeenCalledWith(0, 0, 2560, 120);
                expect(drawing.context.strokeStyle).not.toBe('#000000');
            }
        );

        it('truncates fractional backing dimensions once and retains them during a material marker redraw', () => {
            const drawing = observeDrawing();
            mocks.warpStates.get('c1')!.markers[0]!.originalBeat = 80.123;
            const view = render(<ElasticEditorPanel />);
            flushFrame();
            const canvas = screen.getByTestId<HTMLCanvasElement>('elastic-waveform-canvas');
            expect(canvas.width).toBe(3524);
            const backingWidth = vi.spyOn(canvas, 'width', 'set');
            const backingHeight = vi.spyOn(canvas, 'height', 'set');
            mocks.warpStates.get('c1')!.markers[0]!.locked = true;
            publishEquivalentSnapshot();
            drawing.fill.mockClear();
            view.rerender(<ElasticEditorPanel />);
            flushFrame();
            expect(drawing.fill).toHaveBeenCalledWith(38, 10, 4, 4);
            expect(backingWidth).not.toHaveBeenCalled();
            expect(backingHeight).not.toHaveBeenCalled();
        });
    });

    it('uses the selected audio target without requiring an explicitly opened editor', () => {
        mocks.elasticStoreValue.openClipId = null;
        render(<ElasticEditorPanel />);
        expect(screen.getByRole('slider', { name: 'Transient detection sensitivity' })).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Detect' }));
        expect(mocks.detect).toHaveBeenCalledWith('c1', 0.5);
        expect(mocks.elasticStoreValue.openClipId).toBeNull();
    });

    it.each(['missing', 'midi'])('does not fall through an explicitly opened %s target to selected audio', (id) => {
        if (id === 'midi') {
            mocks.trackStoreValue.tracks[0]?.clips.push({
                id,
                type: 'midi',
                audioBufferId: undefined,
                startBeat: 0,
                endBeat: 8,
            });
        }
        mocks.elasticStoreValue.openClipId = id;
        render(<ElasticEditorPanel />);
        expect(screen.getByText(/Select an audio clip/i)).toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Transient detection sensitivity' })).not.toBeInTheDocument();
        expect(mocks.detect).not.toHaveBeenCalled();
    });

    it('hides the warp algorithm selector and surfaces no third-party engine while only repitch is available', () => {
        render(<ElasticEditorPanel />);
        expect(screen.queryByLabelText('Warp algorithm')).not.toBeInTheDocument();
        expect(screen.queryByText(/élastique|elastique|rubber\s*band/i)).not.toBeInTheDocument();
    });

    it('hides the stretch selector and offers no mode without an executor', () => {
        render(<ElasticEditorPanel />);

        // The toolbar itself renders — the Quantize control is right beside the
        // stretch selector, so its presence proves the strip is not simply absent.
        expect(screen.getByRole('button', { name: 'Quantize' })).toBeInTheDocument();

        expect(screen.queryByLabelText('Stretch mode')).not.toBeInTheDocument();
        // The selector renders from STRETCH_MODES alone: the canonical executor
        // labels, and never the pre-ADR 0024 names.
        for (const label of ['Repitch', 'Phase-vocoder', 'WSOLA', 'Complex', 'Texture', 'Beats']) {
            expect(screen.queryByRole('option', { name: label })).not.toBeInTheDocument();
        }
    });

    it('calls setElasticSensitivity when the sensitivity slider changes', () => {
        render(<ElasticEditorPanel />);
        const slider = screen.getByLabelText('Transient detection sensitivity');
        expect(slider).toBeInTheDocument();
        fireEvent.keyDown(slider, { key: 'ArrowRight' });
        expect(mocks.setElasticSensitivity).toHaveBeenCalled();
    });

    it('switches tool mode when a tool button is clicked', () => {
        render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-tool-add-marker'));
        expect(mocks.setElasticTool).toHaveBeenCalledWith('add-marker');
        fireEvent.click(screen.getByTestId('elastic-tool-remove-marker'));
        expect(mocks.setElasticTool).toHaveBeenCalledWith('remove-marker');
        fireEvent.click(screen.getByTestId('elastic-tool-lock-marker'));
        expect(mocks.setElasticTool).toHaveBeenCalledWith('lock-marker');
    });

    it('shows completion only for the owning Detect receipt', async () => {
        render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        expect(mocks.detect).toHaveBeenCalledWith('c1', 0.5);
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Detection complete'));
    });

    it('shows neither completion nor failure when Detect resolves false on a refused project', async () => {
        const settled = Promise.withResolvers<boolean>();
        mocks.detect.mockReturnValueOnce(settled.promise);
        render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        expect(screen.getByRole('status')).toHaveTextContent('Detecting');

        await act(async () => settled.resolve(false));

        expect(screen.getByRole('status')).not.toHaveTextContent('Detect');
    });

    it('keeps pending Detect incomplete, reports failure and permits a successful retry', async () => {
        let fail: ((error: Error) => void) | undefined;
        mocks.detect.mockImplementationOnce(
            () =>
                new Promise<boolean>((_resolve, reject) => {
                    fail = reject;
                })
        );
        render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        expect(screen.getByRole('status')).toHaveTextContent('Detecting');
        await act(async () => fail?.(new Error('Worker failed')));
        expect(screen.getByRole('status')).toHaveTextContent('failed');
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Detection complete'));
    });

    it('revokes a pending request on unmount', async () => {
        let complete: (() => void) | undefined;
        mocks.detect.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    complete = () => resolve(false);
                })
        );
        const view = render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        view.unmount();
        expect(mocks.cancel).toHaveBeenCalledWith('c1');
        await act(async () => complete?.());
    });

    it('clears a retired receipt while retaining a successor request status', async () => {
        const retired = Promise.withResolvers<boolean>();
        const successor = Promise.withResolvers<boolean>();
        mocks.detect.mockReturnValueOnce(retired.promise).mockReturnValueOnce(successor.promise);
        render(<ElasticEditorPanel />);
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        await act(async () => retired.resolve(false));
        expect(screen.getByRole('status')).toHaveTextContent('Detecting');
        await act(async () => successor.resolve(false));
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('uses the saved sensitivity for the first Detect on a newly opened clip', () => {
        preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
        mocks.trackStoreValue.tracks[0]?.clips.push({
            id: 'c2',
            type: 'audio',
            audioBufferId: 'buf-2',
            startBeat: 0,
            endBeat: 8,
        });
        mocks.elasticStoreValue.openClipId = 'c2';

        render(<ElasticEditorPanel />);

        expect(screen.getByText('82')).toBeInTheDocument();
        expect(mocks.detect).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        expect(mocks.detect).toHaveBeenCalledWith('c2', 0.82);
    });

    it('reacts to Reset Preferences while the editor stays open', async () => {
        preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
        render(<ElasticEditorPanel />);
        expect(screen.getByText('82')).toBeInTheDocument();

        await act(async () => {
            resetPreferences();
        });

        expect(screen.getByText('50')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('elastic-detect-button'));
        expect(mocks.detect).toHaveBeenCalledWith('c1', 0.5);
    });

    it('selects an existing marker through the elastic selection use case', () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, {
            clientX: 40,
            pointerId: 4,
        });

        expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m1']);
        expect(mocks.addManualMarker).not.toHaveBeenCalled();
        expect(mocks.removeMarker).not.toHaveBeenCalled();
        expect(mocks.toggleMarkerLock).not.toHaveBeenCalled();
    });

    it('commits the snapped warpedBeat once, on release, through the Arrangement use case', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, {
            clientX: 40,
            pointerId: 4,
        });
        fireEvent.pointerMove(canvas, {
            clientX: 69,
            pointerId: 4,
            ctrlKey: true,
        });
        expect(mocks.commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
        await act(async () => {
            fireEvent.pointerUp(canvas, {
                pointerId: 4,
            });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
            clipId: 'c1',
            markerId: 'm1',
            warpedBeat: 1.75,
        });
    });

    it('commits the originalBeat on an alt marker drag', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, {
            clientX: 40,
            pointerId: 4,
            altKey: true,
        });
        fireEvent.pointerMove(canvas, {
            clientX: 72,
            pointerId: 4,
            altKey: true,
        });
        await act(async () => {
            fireEvent.pointerUp(canvas, {
                pointerId: 4,
            });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
            clipId: 'c1',
            markerId: 'm1',
            originalBeat: 1.8,
        });
    });

    it('commits the moved beat when pointerup follows pointermove before any re-render', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });

        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
            clipId: 'c1',
            markerId: 'm1',
            warpedBeat: 1.725,
        });
    });

    it('keeps a second drag preview when the first drag commit settles during it', async () => {
        const firstCommit = Promise.withResolvers<void>();
        mocks.commitWarpMarkerBeatDrag.mockReturnValueOnce(firstCommit.promise);
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });
        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 100, pointerId: 5 });
        });

        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(2);
        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenLastCalledWith({
            clipId: 'c1',
            markerId: 'm2',
            warpedBeat: 2.5,
        });
    });

    it('writes nothing for an unmoved click on another marker while the first drag commit is pending', async () => {
        const firstCommit = Promise.withResolvers<void>();
        mocks.commitWarpMarkerBeatDrag.mockReturnValueOnce(firstCommit.promise);
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });

        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
    });

    it('commits both beats when Alt is pressed only for a later move of the same drag', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });

        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 80, pointerId: 4 });
            fireEvent.pointerMove(canvas, { clientX: 100, pointerId: 4, altKey: true });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
            clipId: 'c1',
            markerId: 'm1',
            warpedBeat: 2,
            originalBeat: 2.5,
        });
    });

    it('draws the stored marker position again once its commit has settled', async () => {
        const firstCommit = Promise.withResolvers<void>();
        mocks.commitWarpMarkerBeatDrag.mockReturnValueOnce(firstCommit.promise);
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });
        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
        mocks.selectElasticMarkers.mockClear();

        // The marker is hit where it is drawn: the dragged position is gone, the stored one is back.
        fireEvent.pointerDown(canvas, { clientX: 69, pointerId: 6 });
        expect(mocks.selectElasticMarkers).not.toHaveBeenCalled();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 7 });
        expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m1']);
    });

    it('keeps a newer drag preview drawn when an older commit settles', async () => {
        const firstCommit = Promise.withResolvers<void>();
        mocks.commitWarpMarkerBeatDrag.mockReturnValueOnce(firstCommit.promise);
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });
        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 100, pointerId: 5 });
        });
        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
        mocks.selectElasticMarkers.mockClear();

        // The second marker is still drawn at its dragged position, so a press there hits it.
        fireEvent.pointerDown(canvas, { clientX: 100, pointerId: 6 });
        expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m2']);
    });

    it('commits a released drag only once when the same marker is pressed again before the commit settles', async () => {
        const firstCommit = Promise.withResolvers<void>();
        mocks.commitWarpMarkerBeatDrag.mockReturnValueOnce(firstCommit.promise);
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });

        fireEvent.pointerDown(canvas, { clientX: 69, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        await act(async () => {
            firstCommit.resolve();
            await firstCommit.promise;
        });
    });

    it('never commits one marker with the beat another marker was dragged to', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
        });

        // A second press while the first drag is unreleased ends that drag, committing its own move,
        // and the unmoved press on the other marker commits nothing.
        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledTimes(1);
        expect(mocks.commitWarpMarkerBeatDrag).toHaveBeenCalledWith({
            clipId: 'c1',
            markerId: 'm1',
            warpedBeat: 1.725,
        });
    });

    it('commits the first marker move and then the second marker own move when a second marker is pressed mid-drag', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
        });

        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 100, pointerId: 5 });
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag.mock.calls).toEqual([
            [{ clipId: 'c1', markerId: 'm1', warpedBeat: 1.725 }],
            [{ clipId: 'c1', markerId: 'm2', warpedBeat: 2.5 }],
        ]);
    });

    it('draws and hit-tests the marker at its stored beat after switching clips mid-drag and back', async () => {
        mocks.trackStoreValue.tracks[0]?.clips.push({
            id: 'c2',
            type: 'audio',
            audioBufferId: 'buf-2',
            startBeat: 0,
            endBeat: 8,
        });
        const { rerender } = render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
        });

        // A fresh store value each time, as the real store publishes, so the target is recomputed.
        mocks.elasticStoreValue = { ...mocks.elasticStoreValue, openClipId: 'c2' };
        rerender(<ElasticEditorPanel />);
        mocks.elasticStoreValue = { ...mocks.elasticStoreValue, openClipId: 'c1' };
        rerender(<ElasticEditorPanel />);
        mocks.selectElasticMarkers.mockClear();

        fireEvent.pointerDown(canvas, { clientX: 69, pointerId: 5 });
        expect(mocks.selectElasticMarkers).not.toHaveBeenCalled();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 6 });
        expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m1']);
    });

    it('draws and hit-tests the marker at its stored beat again after the gesture is canceled', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
        });
        await act(async () => {
            fireEvent.pointerCancel(canvas, { pointerId: 4 });
        });
        mocks.selectElasticMarkers.mockClear();

        fireEvent.pointerDown(canvas, { clientX: 69, pointerId: 5 });
        expect(mocks.selectElasticMarkers).not.toHaveBeenCalled();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 6 });
        expect(mocks.selectElasticMarkers).toHaveBeenCalledWith(['m1']);
    });

    it('writes nothing for a click without movement on a second marker after an earlier drag', async () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();
        canvas.releasePointerCapture = vi.fn();
        fireEvent.pointerDown(canvas, { clientX: 40, pointerId: 4 });
        await act(async () => {
            fireEvent.pointerMove(canvas, { clientX: 69, pointerId: 4 });
            fireEvent.pointerUp(canvas, { pointerId: 4 });
        });
        mocks.commitWarpMarkerBeatDrag.mockClear();

        fireEvent.pointerDown(canvas, { clientX: 80, pointerId: 5 });
        await act(async () => {
            fireEvent.pointerUp(canvas, { pointerId: 5 });
        });

        expect(mocks.commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
    });

    it('writes nothing when the pointer gesture is canceled mid-drag', () => {
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.setPointerCapture = vi.fn();

        fireEvent.pointerDown(canvas, {
            clientX: 40,
            pointerId: 4,
        });
        fireEvent.pointerMove(canvas, {
            clientX: 69,
            pointerId: 4,
        });
        fireEvent.pointerCancel(canvas, {
            pointerId: 4,
        });
        fireEvent.pointerUp(canvas, {
            pointerId: 4,
        });

        expect(mocks.commitWarpMarkerBeatDrag).not.toHaveBeenCalled();
    });

    it('quantizes to the snap grid at the saved sensitivity on Quantize when markers exist and detection ran', () => {
        preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });
        render(<ElasticEditorPanel />);
        const btn = screen.getByTestId('elastic-quantize-button');
        expect(btn).not.toBeDisabled();
        fireEvent.click(btn);
        expect(mocks.quantizeTransients).toHaveBeenCalledWith('c1', 0.25, 0.82);
    });

    it('quantizes to the snap grid from the G shortcut', () => {
        mocks.timelineEditingValue = { snapValue: 0.5 };
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.focus();
        fireEvent.keyDown(canvas, { key: 'g' });
        expect(mocks.quantizeTransients).toHaveBeenCalledWith(
            'c1',
            0.5,
            defaultPreferences.elasticTransientSensitivity
        );
    });

    it('ignores Elastic shortcuts when focus is outside the panel or dispatched on window', () => {
        mocks.elasticStoreValue.selectedMarkerIds = ['m1'];
        render(
            <div>
                <button type="button">Device button</button>
                <ElasticEditorPanel />
            </div>
        );
        const externalButton = screen.getByRole('button', { name: 'Device button' });
        externalButton.focus();

        for (const key of ['Delete', 'Backspace', 't', 'T', 'g', 'G']) {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            externalButton.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }

        for (const key of ['g', 't', 'Delete', 'Backspace']) {
            const windowEvent = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            window.dispatchEvent(windowEvent);
            expect(windowEvent.defaultPrevented).toBe(false);
        }

        expect(mocks.removeWarpMarkers).not.toHaveBeenCalled();
        expect(mocks.setElasticTool).not.toHaveBeenCalled();
        expect(mocks.quantizeTransients).not.toHaveBeenCalled();
    });

    it('ignores Elastic shortcuts when modifier keys are held inside the panel', () => {
        mocks.elasticStoreValue.selectedMarkerIds = ['m1'];
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');
        canvas.focus();

        const modifiers: Array<{ metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }> = [
            { metaKey: true },
            { ctrlKey: true },
            { altKey: true },
        ];
        for (const modifier of modifiers) {
            for (const key of ['g', 'G', 't', 'T', 'Delete', 'Backspace']) {
                const event = new KeyboardEvent('keydown', {
                    key,
                    ...modifier,
                    bubbles: true,
                    cancelable: true,
                });
                canvas.dispatchEvent(event);
                expect(event.defaultPrevented).toBe(false);
            }
        }

        expect(mocks.removeWarpMarkers).not.toHaveBeenCalled();
        expect(mocks.setElasticTool).not.toHaveBeenCalled();
        expect(mocks.quantizeTransients).not.toHaveBeenCalled();
    });

    it('ignores Elastic shortcuts when the event is already defaultPrevented', () => {
        mocks.elasticStoreValue.selectedMarkerIds = ['m1'];
        render(<ElasticEditorPanel />);
        const panel = screen.getByTestId('elastic-editor-panel');
        const child = document.createElement('button');
        child.type = 'button';
        const preventBeforePanel = (event: KeyboardEvent): void => {
            event.preventDefault();
        };
        child.addEventListener('keydown', preventBeforePanel);
        panel.appendChild(child);

        try {
            child.focus();
            for (const key of ['g', 't', 'Delete']) {
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                child.dispatchEvent(event);
                expect(event.defaultPrevented).toBe(true);
            }
        } finally {
            child.removeEventListener('keydown', preventBeforePanel);
            child.remove();
        }

        expect(mocks.removeWarpMarkers).not.toHaveBeenCalled();
        expect(mocks.setElasticTool).not.toHaveBeenCalled();
        expect(mocks.quantizeTransients).not.toHaveBeenCalled();
    });

    it('ignores Elastic shortcuts from editable targets inside the panel', () => {
        mocks.elasticStoreValue.selectedMarkerIds = ['m1'];
        render(<ElasticEditorPanel />);
        const panel = screen.getByTestId('elastic-editor-panel');
        const input = document.createElement('input');
        const textarea = document.createElement('textarea');
        const select = document.createElement('select');
        const editableDiv = document.createElement('div');
        editableDiv.setAttribute('contenteditable', 'true');
        Object.defineProperty(editableDiv, 'isContentEditable', { value: true, configurable: true });
        const editableTargets = [input, textarea, select, editableDiv];
        for (const target of editableTargets) {
            panel.appendChild(target);
        }

        try {
            for (const target of editableTargets) {
                target.focus();
                for (const key of ['t', 'g', 'Delete', 'Backspace']) {
                    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                    target.dispatchEvent(event);
                    expect(event.defaultPrevented).toBe(false);
                }
            }
        } finally {
            for (const target of editableTargets) {
                target.remove();
            }
        }

        expect(mocks.removeWarpMarkers).not.toHaveBeenCalled();
        expect(mocks.setElasticTool).not.toHaveBeenCalled();
        expect(mocks.quantizeTransients).not.toHaveBeenCalled();
    });

    it('handles Elastic shortcuts when the waveform canvas or an in-panel control is focused', () => {
        mocks.elasticStoreValue.selectedMarkerIds = ['m1'];
        mocks.timelineEditingValue = { snapValue: 0.5 };
        render(<ElasticEditorPanel />);
        const canvas = screen.getByTestId('elastic-waveform-canvas');

        fireEvent.pointerDown(canvas, { clientX: 10, pointerId: 1 });
        expect(document.activeElement).toBe(canvas);

        for (const key of ['t', 'T']) {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            canvas.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
        }
        expect(mocks.setElasticTool).toHaveBeenCalledTimes(2);
        expect(mocks.setElasticTool).toHaveBeenNthCalledWith(1, 'add-marker');
        expect(mocks.setElasticTool).toHaveBeenNthCalledWith(2, 'add-marker');

        for (const key of ['g', 'G']) {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            canvas.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
        }
        expect(mocks.quantizeTransients).toHaveBeenCalledTimes(2);
        expect(mocks.quantizeTransients).toHaveBeenNthCalledWith(
            1,
            'c1',
            0.5,
            defaultPreferences.elasticTransientSensitivity
        );
        expect(mocks.quantizeTransients).toHaveBeenNthCalledWith(
            2,
            'c1',
            0.5,
            defaultPreferences.elasticTransientSensitivity
        );

        for (const key of ['Delete', 'Backspace']) {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            canvas.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
        }
        expect(mocks.removeWarpMarkers).toHaveBeenCalledTimes(2);
        expect(mocks.removeWarpMarkers).toHaveBeenNthCalledWith(1, 'c1', ['m1']);
        expect(mocks.removeWarpMarkers).toHaveBeenNthCalledWith(2, 'c1', ['m1']);

        vi.clearAllMocks();
        const selectToolButton = screen.getByTestId('elastic-tool-select');
        selectToolButton.focus();

        const toolEvent = new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true });
        selectToolButton.dispatchEvent(toolEvent);
        expect(toolEvent.defaultPrevented).toBe(true);
        expect(mocks.setElasticTool).toHaveBeenCalledWith('add-marker');

        const quantizeEvent = new KeyboardEvent('keydown', { key: 'g', bubbles: true, cancelable: true });
        selectToolButton.dispatchEvent(quantizeEvent);
        expect(quantizeEvent.defaultPrevented).toBe(true);
        expect(mocks.quantizeTransients).toHaveBeenCalledWith(
            'c1',
            0.5,
            defaultPreferences.elasticTransientSensitivity
        );

        const removeEvent = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true });
        selectToolButton.dispatchEvent(removeEvent);
        expect(removeEvent.defaultPrevented).toBe(true);
        expect(mocks.removeWarpMarkers).toHaveBeenCalledWith('c1', ['m1']);
    });

    describe('displayed selected clip when BottomDock opens the Elastic tab without an explicit open', () => {
        // BottomDock renders ElasticEditorPanel for the selected audio clip without calling openElasticEditor,
        // so the panel displays c1 while the store keeps openClipId null.
        const DISPLAYED_SNAP = 0.75;
        const SAVED_SENSITIVITY = 0.63;
        const SELECTED_MARKER_IDS = ['m2', 'm1'];

        function renderDisplayedSelectedClipWithoutExplicitOpen(): HTMLElement {
            mocks.elasticStoreValue = {
                openClipId: null,
                tool: 'select',
                selectedMarkerIds: SELECTED_MARKER_IDS,
                redetectingClipId: null,
            };
            mocks.timelineEditingValue = { snapValue: DISPLAYED_SNAP };
            preferencesStore.trySet({ ...defaultPreferences, elasticTransientSensitivity: SAVED_SENSITIVITY });
            render(<ElasticEditorPanel />);
            const canvas = screen.getByTestId('elastic-waveform-canvas');
            canvas.focus();
            expect(document.activeElement).toBe(canvas);
            return canvas;
        }

        it.each(['t', 'T'])(
            'sets the add-marker tool from the %s shortcut on the displayed selected clip when BottomDock opens the Elastic tab without an explicit open',
            (key) => {
                const canvas = renderDisplayedSelectedClipWithoutExplicitOpen();
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                canvas.dispatchEvent(event);
                expect(mocks.setElasticTool).toHaveBeenCalledWith('add-marker');
                expect(event.defaultPrevented).toBe(true);
            }
        );

        it.each(['g', 'G'])(
            'quantizes at the displayed snap and saved sensitivity from the %s shortcut on the displayed selected clip when BottomDock opens the Elastic tab without an explicit open',
            (key) => {
                const canvas = renderDisplayedSelectedClipWithoutExplicitOpen();
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                canvas.dispatchEvent(event);
                expect(mocks.quantizeTransients).toHaveBeenCalledWith('c1', DISPLAYED_SNAP, SAVED_SENSITIVITY);
                expect(event.defaultPrevented).toBe(true);
            }
        );

        it.each(['Delete', 'Backspace'])(
            'removes the selected markers from the %s shortcut on the displayed selected clip when BottomDock opens the Elastic tab without an explicit open',
            (key) => {
                const canvas = renderDisplayedSelectedClipWithoutExplicitOpen();
                const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
                canvas.dispatchEvent(event);
                expect(mocks.removeWarpMarkers).toHaveBeenCalledWith('c1', SELECTED_MARKER_IDS);
                expect(event.defaultPrevented).toBe(true);
            }
        );
    });

    it('disables the Quantize button when there are no markers', () => {
        mocks.warpStates.set('c1', {
            enabled: true,
            markers: [],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-quantize-button')).toBeDisabled();
    });

    it('disables the Quantize button when the clip has only user markers', () => {
        mocks.warpStates.set('c1', {
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 1, warpedBeat: 1, origin: 'user' }],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-quantize-button')).toBeDisabled();
    });

    it('enables the Quantize button when a transient-auto marker follows a user marker', () => {
        mocks.warpStates.set('c1', {
            enabled: true,
            markers: [
                { id: 'm1', originalBeat: 1, warpedBeat: 1, origin: 'user' },
                { id: 'm2', originalBeat: 2, warpedBeat: 2, origin: 'transient-auto' },
            ],
            stretchMode: 'phase-vocoder',
            originalTempo: null,
        });
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-quantize-button')).toBeEnabled();
    });

    it('disables the Quantize button while the shown clip is re-detecting', () => {
        mocks.elasticStoreValue = {
            openClipId: 'c1',
            tool: 'select',
            selectedMarkerIds: [],
            redetectingClipId: 'c1',
        };
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-quantize-button')).toBeDisabled();
    });

    it('enables the Quantize button when transient-auto markers exist and another clip is re-detecting', () => {
        mocks.elasticStoreValue = {
            openClipId: 'c1',
            tool: 'select',
            selectedMarkerIds: [],
            redetectingClipId: 'c2',
        };
        render(<ElasticEditorPanel />);
        expect(screen.getByTestId('elastic-quantize-button')).toBeEnabled();
    });

    it('shows an empty state when no audio clip is selected', () => {
        mocks.timelineEditingValue = { snapValue: 0.25 };
        mocks.clipSelectionValue = { selectedClipId: null, selectedClipIds: [], marqueeSelection: null };
        mocks.elasticStoreValue = {
            openClipId: null,
            tool: 'select',
            selectedMarkerIds: [],
            redetectingClipId: null,
        };
        render(<ElasticEditorPanel />);
        expect(screen.getByText(/Select an audio clip/i)).toBeInTheDocument();

        // The placeholder returns before any warp toolbar renders, which is the
        // only reason the no-clip warp state is never read. Pin that: if the
        // early return is ever removed, this fails instead of silently
        // surfacing placeholder warp state.
        expect(screen.queryByTestId('elastic-quantize-button')).not.toBeInTheDocument();
        expect(screen.queryByTestId('elastic-waveform-canvas')).not.toBeInTheDocument();
    });

    it('shows an empty state when the selected clip is not audio', () => {
        mocks.trackStoreValue = {
            tracks: [
                {
                    id: 't1',
                    clips: [{ id: 'cmidi', type: 'midi', audioBufferId: undefined, startBeat: 0, endBeat: 8 }],
                },
            ],
            selectedTrackId: 't1',
        };
        mocks.timelineEditingValue = { snapValue: 0.25 };
        mocks.clipSelectionValue = { selectedClipId: 'cmidi', selectedClipIds: [], marqueeSelection: null };
        mocks.elasticStoreValue = {
            openClipId: null,
            tool: 'select',
            selectedMarkerIds: [],
            redetectingClipId: null,
        };
        render(<ElasticEditorPanel />);
        expect(screen.getByText(/Select an audio clip/i)).toBeInTheDocument();
    });
});
