import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { useStore } from '#/infra/store/useStore';
import { __resetWarpStatesForTest, getWarpState, setWarpState } from '#/modules/Arrangement/stores';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { type KneadClipState, type NoteBlob } from '#/modules/Knead/stores';
import { analyzeClipPitch, updateClipKneadState } from '#/modules/Knead/useCases';
import { setProjectKeyRoot, setProjectScaleName } from '#/modules/Project/useCases';
import { defaultTransportState, playheadPositionRef, transportStore } from '#/modules/Transport/stores';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { applyDocumentTheme } from '#/utils/UI/applyDocumentTheme';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { buildWaveformTimeline } from '../../../helpers/waveformTimeline';
import { useTracks } from '../../../hooks/useTracks';
import { readKneadTokens } from '../../../renderers/knead/kneadPalette';
import { KneadEditor } from '../KneadEditor';

const actionMocks = vi.hoisted(() => ({
    executeAddDeviceAction: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        onClick,
        variant,
        size,
        ref,
    }: {
        children: React.ReactNode;
        onClick?: () => void;
        variant?: string;
        size?: string;
        ref?: React.Ref<HTMLButtonElement>;
    }) => (
        <button ref={ref} type="button" onClick={onClick} data-variant={variant} data-size={size}>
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
            aria-label={ariaLabel}
            value={value[0]}
            min={min}
            max={max}
            step={step}
            className={className}
            onChange={(event) => onValueChange([Number(event.target.value)])}
        />
    ),
}));

vi.mock('#/components/daw/DawCompactCheckbox', () => ({
    DawCompactCheckbox: ({
        checked,
        onChange,
        id,
        className,
    }: {
        checked: boolean;
        onChange: (e: { target: { checked: boolean } }) => void;
        id?: string;
        className?: string;
    }) => (
        <input
            type="checkbox"
            checked={checked}
            onChange={(event) => onChange({ target: { checked: event.target.checked } })}
            id={id}
            className={className}
        />
    ),
}));

vi.mock('#/modules/Knead/stores', () => ({
    kneadStore: { value: { clips: {} } },
}));

vi.mock('#/modules/Knead/useCases', async (importOriginal) => ({
    hostsKnead: (await importOriginal<typeof import('#/modules/Knead/useCases')>()).hostsKnead,
    updateClipKneadState: vi.fn(),
    analyzeClipPitch: vi.fn(() => Promise.resolve({ status: 'no-buffer', reason: 'missing-clip-or-buffer' })),
    captureClipPitchAnalysis: vi.fn(),
    clearClipPitchAnalysis: vi.fn(),
    hydrateKneadFromTrackStore: vi.fn(),
    restoreClipPitchAnalysis: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => defaultValue ?? {}),
}));

vi.mock('../../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [] })),
}));

vi.mock('../../../helpers/waveformTimeline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../helpers/waveformTimeline')>();
    return { ...actual, buildWaveformTimeline: vi.fn(actual.buildWaveformTimeline) };
});

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    executeAddDeviceAction: actionMocks.executeAddDeviceAction,
}));

// One registration only: a second registration for this specifier shadows this
// one and disconnects `executeUserAppAction` from `actionMocks.executeUserAppAction`,
// which the assertions below configure and read back through the real import.
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: actionMocks.executeUserAppAction,
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
}));

vi.mock('#/modules/Project/useCases', () => ({
    setProjectKeyRoot: vi.fn(),
    setProjectScaleName: vi.fn(),
}));

describe('KneadEditor', () => {
    const defaultProps = {
        trackId: 'track-1',
        clipId: 'clip-1',
    };

    beforeEach(() => {
        const emit = vi.fn().mockResolvedValue(undefined);
        injectDependencies(notifyUser, { eventBus: { emit } });
        vi.clearAllMocks();
        playheadPositionRef.current = 0;
        actionMocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-knead' });
        actionMocks.executeUserAppAction.mockResolvedValue(undefined);
    });

    afterEach(() => {
        playheadPositionRef.current = 0;
    });

    it('should render without crashing', () => {
        render(<KneadEditor {...defaultProps} />);
        expect(screen.getByText('Pitch Correction Disabled')).toBeInTheDocument();
    });

    it('should render enable pitch editor button when no knead device', () => {
        render(<KneadEditor {...defaultProps} />);
        expect(screen.getByText('Enable Pitch Editor')).toBeInTheDocument();

        fireEvent.click(screen.getByText('Enable Pitch Editor'));
        // One guarded dispatch door: it compiles the action and consumes a
        // committed-degraded runtime outcome instead of leaking a rejection.
        expect(executeAddDeviceAction).toHaveBeenCalledWith('track-1', 'knead');
    });

    it('should render canvas element', () => {
        render(<KneadEditor {...defaultProps} />);
        expect(document.querySelector('canvas')).toBeInTheDocument();
    });

    it('should show description text when disabled', () => {
        render(<KneadEditor {...defaultProps} />);
        expect(screen.getByText(/Enable Knead on this track/)).toBeInTheDocument();
    });

    // A clip that analyses successfully but yields no blobs must NOT keep
    // re-triggering analysis. Once a contour exists the analysis has run, so the
    // effect must treat empty blobs + a contour as a terminal state, not as
    // "never analysed".
    describe('empty-result analysis loop', () => {
        const kneadTrack = {
            id: 'track-1',
            devices: [{ type: 'Knead' }],
            clips: [{ id: 'clip-1' }],
        };

        beforeEach(() => {
            vi.mocked(useTracks).mockReturnValue({ tracks: [kneadTrack] } as never);
        });

        afterEach(() => {
            // Restore the default useStore stub for the outer suite's tests.
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => fallback ?? {});
            vi.mocked(useTracks).mockReturnValue({ tracks: [] } as never);
        });

        it('does not re-trigger analysis once a contour exists but blobs are empty', () => {
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                // The kneadStore read: analysed-but-empty terminal state.
                if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                    return {
                        activeClipId: null,
                        clips: { 'clip-1': { clipId: 'clip-1', blobs: [] } },
                        contours: { 'clip-1': { points: [], sample_rate: 48000, hop_size: 256 } },
                        isAnalyzing: false,
                        analysisProgress: 0,
                    };
                }
                return fallback ?? {};
            });

            render(<KneadEditor {...defaultProps} />);

            expect(analyzeClipPitch).not.toHaveBeenCalled();
            expect(screen.getByText('No pitch detected in this clip.')).toBeInTheDocument();
        });

        it('triggers analysis when no contour has been computed yet', () => {
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                    return {
                        activeClipId: null,
                        clips: {},
                        contours: {},
                        isAnalyzing: false,
                        analysisProgress: 0,
                    };
                }
                return fallback ?? {};
            });

            render(<KneadEditor {...defaultProps} />);

            expect(analyzeClipPitch).toHaveBeenCalledWith('clip-1');
        });

        it('logs and notifies when pitch analysis rejects', async () => {
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                    return {
                        activeClipId: null,
                        clips: {},
                        contours: {},
                        isAnalyzing: false,
                        analysisProgress: 0,
                    };
                }
                return fallback ?? {};
            });
            const emit = vi.fn().mockResolvedValue(undefined);
            injectDependencies(notifyUser, { eventBus: { emit } });
            vi.mocked(analyzeClipPitch).mockRejectedValueOnce(new Error('analysis exploded'));

            render(<KneadEditor {...defaultProps} />);

            await vi.waitFor(() => {
                expect(emit).toHaveBeenCalled();
            });
            expect(emit.mock.calls.some((call) => JSON.stringify(call).includes('Pitch analysis failed'))).toBe(true);
        });
    });

    describe('analyzed clip editing', () => {
        const kneadTrack = {
            id: 'track-1',
            devices: [{ type: 'Knead' }],
            clips: [{ id: 'clip-1', startBeat: 0, endBeat: 16 }],
        };

        // The display is 866 x 329: 66 px of keys and an 800 px canvas with rows of 24 px. The view opens
        // with the mean sung pitch of the notes centred at y = 150. At zoom 1 a second is 300 px.
        const makeBlob = (overrides: Partial<NoteBlob> = {}): NoteBlob => ({
            id: 'blob-1',
            startTime: 0.1,
            endTime: 0.5,
            pitchCenterCents: 6000,
            originalPitchCenterCents: 6000,
            pitchCurveCents: [],
            voicedConfidence: 0.9,
            driftPercent: 0,
            vibratoDepthPercent: 0,
            vibratoRateHz: 0,
            formantShiftCents: 0,
            gainDb: 0,
            muted: false,
            ...overrides,
        });

        const makeClipState = (blobs: NoteBlob[]): KneadClipState => ({
            clipId: 'clip-1',
            blobs,
            retuneSpeedMs: 25,
            toleranceCents: 0,
            toleranceTimeMs: 0,
            humanizePercent: 40,
            formantPreserve: true,
        });

        const installAnalyzedState = (clipState: KneadClipState, clipIds: string[] = ['clip-1']): void => {
            const kneadStoreState = {
                activeClipId: null,
                clips: Object.fromEntries(clipIds.map((clipId) => [clipId, clipState])),
                contours: {},
                isAnalyzing: false,
                analysisProgress: 0,
            };
            const projectState = { keyRoot: 0, scaleName: 'major' };
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                    return kneadStoreState;
                }
                if (fallback && typeof fallback === 'object' && 'isPlaying' in fallback) {
                    return fallback;
                }
                if (fallback && typeof fallback === 'object' && 'changes' in fallback) {
                    return fallback;
                }
                // projectStore read (no fallback provided by the component)
                return projectState;
            });
        };

        const lastUpdater = (): ((state: KneadClipState) => KneadClipState) => {
            const call = vi.mocked(updateClipKneadState).mock.lastCall;
            expect(call).toBeDefined();
            return call![1];
        };

        const stubDisplaySize = (width: number, height: number): void => {
            Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: width });
            Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: height });
        };

        // jsdom keeps no scroll position, so the stub holds one per element.
        const stubScrollPositions = (): void => {
            for (const property of ['scrollLeft', 'scrollTop']) {
                const positions = new WeakMap<HTMLElement, number>();
                Object.defineProperty(HTMLElement.prototype, property, {
                    configurable: true,
                    get(this: HTMLElement): number {
                        return positions.get(this) ?? 0;
                    },
                    set(this: HTMLElement, value: number) {
                        positions.set(this, value);
                    },
                });
            }
        };

        const getCanvas = (): HTMLCanvasElement => {
            const canvas = document.querySelector('canvas');
            expect(canvas).not.toBeNull();
            return canvas!;
        };

        const getScroller = (): HTMLElement => document.querySelector<HTMLElement>('[data-knead-scroller]')!;

        const scrollTo = (left: number, top: number = getScroller().scrollTop): void => {
            const scroller = getScroller();
            scroller.scrollLeft = left;
            scroller.scrollTop = top;
            fireEvent.scroll(scroller);
        };

        const zoomTo = (percent: number): void => {
            const sliders = screen.getAllByRole('slider');
            fireEvent.change(sliders.at(-1)!, { target: { value: String(percent) } });
        };

        const getReadout = (): HTMLElement => document.getElementById('knead-pitch-readout')!;

        const handleSides = (): string[] =>
            Array.from(document.querySelectorAll('[data-knead-handle]'), (handle) =>
                String(handle.getAttribute('data-knead-handle'))
            );

        type GetContext2d = (
            contextId: '2d',
            options?: CanvasRenderingContext2DSettings
        ) => CanvasRenderingContext2D | null;

        const captureCanvasContext = (): CanvasRenderingContext2D => {
            const ctx = document.createElement('canvas').getContext('2d')!;
            const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
            vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
            return ctx;
        };

        // The time lines run the display's whole height; their colour tells a beat's line from a snap line.
        const recordTimeLines = (ctx: CanvasRenderingContext2D) => {
            const tokens = readKneadTokens();
            const beatXs = new Set<number>();
            const snapXs = new Set<number>();
            vi.spyOn(ctx, 'fillRect').mockImplementation((x, _y, _width, height) => {
                if (height !== 329) {
                    return;
                }
                if (ctx.fillStyle === tokens.lineSnap) {
                    snapXs.add(x);
                }
                if (ctx.fillStyle === tokens.lineBeat || ctx.fillStyle === tokens.lineBar) {
                    beatXs.add(x);
                }
            });

            return {
                beats: (): number[] => [...beatXs],
                snaps: (): number[] => [...snapXs],
                clear: (): void => {
                    beatXs.clear();
                    snapXs.clear();
                },
            };
        };

        beforeEach(() => {
            stubDisplaySize(866, 329);
            stubScrollPositions();
            vi.mocked(useTracks).mockReturnValue({ tracks: [kneadTrack] } as never);
            installAnalyzedState(makeClipState([makeBlob()]));
        });

        afterEach(() => {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
            document.documentElement.style.removeProperty('--font-sans');
            resetResolvedTokenCache();
            Reflect.deleteProperty(document, 'fonts');
            for (const property of ['clientWidth', 'clientHeight', 'scrollLeft', 'scrollTop']) {
                Reflect.deleteProperty(HTMLElement.prototype, property);
            }
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => fallback ?? {});
            vi.mocked(useTracks).mockReturnValue({ tracks: [] } as never);
        });

        describe('toolbar', () => {
            it('retune and humanize sliders write through updateClipKneadState', () => {
                render(<KneadEditor {...defaultProps} />);
                const sliders = screen.getAllByRole('slider');

                fireEvent.change(sliders[0]!, { target: { value: '80' } });
                expect(lastUpdater()(makeClipState([makeBlob()])).retuneSpeedMs).toBe(80);

                fireEvent.change(sliders[1]!, { target: { value: '70' } });
                expect(lastUpdater()(makeClipState([makeBlob()])).humanizePercent).toBe(70);
            });

            it.each(['Retune speed', 'Humanize', 'Zoom'])('names the %s slider', (name) => {
                render(<KneadEditor {...defaultProps} />);

                expect(screen.getByRole('slider', { name })).toBeInTheDocument();
            });

            it('lists each scale by its label while the option value stays the identifier', () => {
                render(<KneadEditor {...defaultProps} />);
                const scaleSelect = screen.getByRole('combobox', { name: 'Scale' });

                expect(within(scaleSelect).getByRole('option', { name: 'Harmonic Minor' })).toHaveValue(
                    'harmonicMinor'
                );
                expect(within(scaleSelect).getByRole('option', { name: 'Whole Tone' })).toHaveValue('wholeTone');
                expect(within(scaleSelect).queryByRole('option', { name: 'harmonic Minor' })).not.toBeInTheDocument();
            });

            it('key and scale selects write the project settings', () => {
                render(<KneadEditor {...defaultProps} />);
                const rootSelect = screen.getByRole('combobox', { name: 'Root note' });
                const scaleSelect = screen.getByRole('combobox', { name: 'Scale' });

                expect(rootSelect).toBeInTheDocument();
                expect(scaleSelect).toBeInTheDocument();

                fireEvent.change(rootSelect, { target: { value: '2' } });
                expect(setProjectKeyRoot).toHaveBeenCalledWith(2);

                fireEvent.change(scaleSelect, { target: { value: 'minor' } });
                expect(setProjectScaleName).toHaveBeenCalledWith('minor');
            });

            it('Correct All quantizes every blob to the project scale', () => {
                installAnalyzedState(makeClipState([makeBlob({ pitchCenterCents: 6100 })]));
                render(<KneadEditor {...defaultProps} />);

                fireEvent.click(screen.getByText('Correct All'));

                // 6100 cents = C#4 → nearest C-major degree is C (6000) with root C
                const next = lastUpdater()(makeClipState([makeBlob({ pitchCenterCents: 6100 })]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(6000);
            });

            it('the formants checkbox toggles formantPreserve', () => {
                render(<KneadEditor {...defaultProps} />);

                fireEvent.click(screen.getByRole('checkbox'));

                expect(lastUpdater()(makeClipState([makeBlob()])).formantPreserve).toBe(false);
            });

            it('the zoom slider updates the zoom percentage shown on the control', () => {
                render(<KneadEditor {...defaultProps} />);
                const sliders = screen.getAllByRole('slider');
                const zoomSlider = sliders[sliders.length - 1]! as HTMLInputElement;
                expect(zoomSlider.value).toBe('100');

                fireEvent.change(zoomSlider, { target: { value: '150' } });

                expect(zoomSlider.value).toBe('150');
            });
        });

        // Baking a pitch edit into new audio is the one destructive step in the
        // Knead workflow, and this mode is the only place the product edits pitch
        // — so the control lives here. The action is `commitPitchEdit` with the
        // clip id, the per-blob shift segments, and the analysed contour.
        describe('pitch commit', () => {
            const contour = {
                points: [
                    { time_ms: 0, frequency_hz: 220, confidence: 0.9, voiced: true },
                    { time_ms: 500, frequency_hz: 220, confidence: 0.9, voiced: true },
                ],
                sample_rate: 48000,
                hop_size: 256,
            };

            const installKneadStoreState = (kneadStoreState: {
                clips: Record<string, unknown>;
                contours: Record<string, unknown>;
                analysisProgress?: number;
            }): void => {
                vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                    if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                        return {
                            activeClipId: null,
                            isAnalyzing: false,
                            analysisProgress: 0,
                            ...kneadStoreState,
                        };
                    }
                    if (fallback && typeof fallback === 'object' && 'isPlaying' in fallback) {
                        return fallback;
                    }
                    if (fallback && typeof fallback === 'object' && 'changes' in fallback) {
                        return fallback;
                    }
                    return { keyRoot: 0, scaleName: 'major' };
                });
            };

            const installAnalyzedStateWithContour = (clipState: KneadClipState): void => {
                installKneadStoreState({ clips: { 'clip-1': clipState }, contours: { 'clip-1': contour } });
            };

            beforeEach(() => {
                vi.mocked(executeUserAppAction).mockResolvedValue(undefined);
            });

            it('dispatches commitPitchEdit with a shift segment per blob', () => {
                installAnalyzedStateWithContour(
                    makeClipState([
                        // Dragged up three semitones: 6000 -> 6300 cents over 0.1–0.5 s.
                        makeBlob({ pitchCenterCents: 6300, originalPitchCenterCents: 6000 }),
                        makeBlob({
                            id: 'blob-2',
                            startTime: 0.6,
                            endTime: 0.9,
                            pitchCenterCents: 6000,
                            originalPitchCenterCents: 6000,
                        }),
                    ])
                );
                render(<KneadEditor {...defaultProps} />);

                fireEvent.click(screen.getByText('Bounce & Commit'));

                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'commitPitchEdit',
                    payload: {
                        clipId: 'clip-1',
                        segments: [
                            { start_time_ms: 100, end_time_ms: 500, shift_semitones: 3 },
                            { start_time_ms: 600, end_time_ms: 900, shift_semitones: 0 },
                        ],
                        contour,
                        // The authored live settings ride the payload: the bake
                        // replaces the clip's audio, so a setting the request
                        // omits is dropped for good.
                        retuneSpeedMs: 25,
                        formantPreserve: true,
                    },
                });
            });

            // The commit drops the whole analysis — contour and blobs together — and a
            // fresh analysis of the rendered audio restores both, rebuilding every blob
            // with its original pitch rebased onto the new audio. Offering the control
            // without a contour would let the same shift be baked in twice.
            it('offers no commit control until an analysis has produced a contour', () => {
                installAnalyzedState(makeClipState([makeBlob({ pitchCenterCents: 6300 })]));
                render(<KneadEditor {...defaultProps} />);

                expect(screen.queryByText('Bounce & Commit')).not.toBeInTheDocument();
            });

            it('offers no commit control for a contour that yielded no editable blobs', () => {
                installAnalyzedStateWithContour(makeClipState([]));
                render(<KneadEditor {...defaultProps} />);

                expect(screen.queryByText('Bounce & Commit')).not.toBeInTheDocument();
            });

            // This is what makes pitch editing repeatable. The analysis effect is the
            // product's only caller of `analyzeClipPitch` and it fires only when a clip
            // has neither blobs nor a contour, so a commit that dropped the contour but
            // left the blobs standing left the clip permanently un-analysable — and
            // because blobs are CRDT-persisted, permanently across reloads and for every
            // collaborator, with nothing on screen to say why.
            it('re-analyses the clip after a commit and gives the commit control back', () => {
                // Post-commit: the whole analysis is gone.
                installKneadStoreState({ clips: { 'clip-1': makeClipState([]) }, contours: {} });
                const postCommit = render(<KneadEditor {...defaultProps} />);

                expect(analyzeClipPitch).toHaveBeenCalledWith('clip-1');
                expect(screen.queryByText('Bounce & Commit')).not.toBeInTheDocument();
                postCommit.unmount();

                // What that analysis produces: blobs rebased onto the rendered audio,
                // plus its contour.
                installAnalyzedStateWithContour(makeClipState([makeBlob()]));
                render(<KneadEditor {...defaultProps} />);

                expect(screen.getByText('Bounce & Commit')).toBeInTheDocument();
            });

            // The disabled state is an absolute overlay; it does not trap focus, so a
            // control rendered behind it stays reachable with Tab and Enter. Firing a
            // destructive render from a screen that reads "Pitch Correction Disabled"
            // is not a state the user can be in.
            it('offers no commit control on a track without a Knead device', () => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [] } as never);
                installAnalyzedStateWithContour(makeClipState([makeBlob({ pitchCenterCents: 6300 })]));
                render(<KneadEditor {...defaultProps} />);

                expect(screen.getByText('Pitch Correction Disabled')).toBeInTheDocument();
                expect(screen.queryByText('Bounce & Commit')).not.toBeInTheDocument();
            });

            it('gives the display the focus of a commit button that goes', async () => {
                installAnalyzedStateWithContour(makeClipState([makeBlob({ pitchCenterCents: 6300 })]));
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                screen.getByText('Bounce & Commit').focus();

                installKneadStoreState({ clips: { 'clip-1': makeClipState([]) }, contours: {} });
                await act(async () => {
                    rerender(<KneadEditor {...defaultProps} />);
                });

                expect(screen.queryByText('Bounce & Commit')).not.toBeInTheDocument();
                expect(document.activeElement).toBe(getCanvas());
            });

            it('leaves the focus where the user moved it before the commit button went', async () => {
                installAnalyzedStateWithContour(makeClipState([makeBlob({ pitchCenterCents: 6300 })]));
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                screen.getByText('Bounce & Commit').focus();
                const zoom = screen.getByRole('slider', { name: 'Zoom' });
                zoom.focus();

                installKneadStoreState({ clips: { 'clip-1': makeClipState([]) }, contours: {} });
                await act(async () => {
                    rerender(<KneadEditor {...defaultProps} />);
                });

                expect(document.activeElement).toBe(zoom);
            });

            it('says so when no blob has a usable time span to commit', () => {
                const emit = vi.fn();
                injectDependencies(notifyUser, { eventBus: { emit } });
                installAnalyzedStateWithContour(makeClipState([makeBlob({ startTime: Number.NaN })]));
                render(<KneadEditor {...defaultProps} />);

                fireEvent.click(screen.getByText('Bounce & Commit'));

                expect(executeUserAppAction).not.toHaveBeenCalled();
                expect(emit).toHaveBeenCalledWith('ui.notify', {
                    message: "Can't commit the pitch edit: the analysis holds no usable notes.",
                    level: 'warning',
                });
            });

            // `originalPitchCenterCents` is optional in the persisted blob shape, and
            // hydration widens it straight into the store — so a blob written before the
            // field existed arrives with it missing. Subtracting it yields NaN,
            // `JSON.stringify` emits null, and the Rust side fails the WHOLE segment
            // array on one bad element: every other blob's edit silently discarded, a
            // zero shift rendered, the clip repointed at it.
            it('renders a finite shift for a blob that has no original pitch recorded', () => {
                const { originalPitchCenterCents: _absent, ...legacyBlob } = makeBlob({ pitchCenterCents: 6300 });
                installKneadStoreState({
                    clips: { 'clip-1': { ...makeClipState([]), blobs: [legacyBlob] } },
                    contours: { 'clip-1': contour },
                });
                render(<KneadEditor {...defaultProps} />);

                fireEvent.click(screen.getByText('Bounce & Commit'));

                expect(executeUserAppAction).toHaveBeenCalledWith({
                    type: 'commitPitchEdit',
                    payload: {
                        clipId: 'clip-1',
                        // No original means no shift, the same fallback the Knead worklet
                        // applies — not NaN, and not a dropped array.
                        segments: [{ start_time_ms: 100, end_time_ms: 500, shift_semitones: 0 }],
                        contour,
                        retuneSpeedMs: 25,
                        formantPreserve: true,
                    },
                });
            });
        });

        // `analysisProgress` is reported by the analyser; an indeterminate
        // spinner would leave a long take indistinguishable from a hang.
        it('shows how far the pitch analysis has got', () => {
            vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                    return {
                        activeClipId: null,
                        clips: {},
                        contours: {},
                        isAnalyzing: true,
                        analysisProgress: 0.42,
                    };
                }
                if (fallback && typeof fallback === 'object' && 'isPlaying' in fallback) {
                    return fallback;
                }
                if (fallback && typeof fallback === 'object' && 'changes' in fallback) {
                    return fallback;
                }
                return { keyRoot: 0, scaleName: 'major' };
            });

            render(<KneadEditor {...defaultProps} />);

            expect(screen.getByText('Analyzing pitch tracking data...')).toBeInTheDocument();
            expect(screen.getByText('42%')).toBeInTheDocument();
        });

        describe('blob pointer interactions', () => {
            it('hover reports resize, retune, and move affordances via the cursor', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerMove(canvas, { clientX: 35, clientY: 152 });
                expect(canvas.style.cursor).toBe('ew-resize');

                fireEvent.pointerMove(canvas, { clientX: 90, clientY: 139 });
                expect(canvas.style.cursor).toBe('pointer');

                fireEvent.pointerMove(canvas, { clientX: 90, clientY: 152 });
                expect(canvas.style.cursor).toBe('move');

                fireEvent.pointerMove(canvas, { clientX: 300, clientY: 152 });
                expect(canvas.style.cursor).toBe('crosshair');

                fireEvent.pointerMove(canvas, { clientX: 90, clientY: 161 });
                expect(canvas.style.cursor).toBe('move');
            });

            it('dragging the lower centre shifts pitch freely in cents', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                const next = lastUpdater()(makeClipState([makeBlob()]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(6050);
            });

            it('dragging the upper centre snaps the shift to whole semitones', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 148 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 136 });

                const next = lastUpdater()(makeClipState([makeBlob()]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(6100);
            });

            it.each([
                { edge: 'top', from: 140, to: 116, cents: 6100 },
                { edge: 'bottom', from: 160, to: 148, cents: 6050 },
            ])("drags the pitch from the $edge 8 px of a note's row", ({ from, to, cents }) => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: from });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: to });

                const next = lastUpdater()(makeClipState([makeBlob()]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(cents);
            });

            it.each([
                { height: 329, rowHeight: 24, noteY: 150 },
                { height: 219, rowHeight: 14, noteY: 95 },
            ])('moves a semitone for a drag of one $rowHeight px row', ({ height, rowHeight, noteY }) => {
                stubDisplaySize(866, height);
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: noteY + 2 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: noteY + 2 - rowHeight });

                const next = lastUpdater()(makeClipState([makeBlob()]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(6100);
            });

            it('writes the first pitch again when a note is dragged away and back', () => {
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 148 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 124 });
                const moved = lastUpdater()(makeClipState([makeBlob()]));
                expect(moved.blobs[0]?.pitchCenterCents).toBe(6100);

                installAnalyzedState(moved);
                rerender(<KneadEditor {...defaultProps} />);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 148 });

                expect(lastUpdater()(moved).blobs[0]?.pitchCenterCents).toBe(6000);
            });

            it('writes nothing for a move of under half a semitone in the upper half', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 148 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('starts no drag from the right button', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, button: 2, clientX: 90, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 124 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('ignores the arrow keys while a note is held', () => {
                installAnalyzedState(
                    makeClipState([makeBlob(), makeBlob({ id: 'blob-2', startTime: 4, endTime: 4.4 })])
                );
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                const pointed = getReadout().textContent;
                const wasLeftToScroll = [
                    fireEvent.keyDown(canvas, { key: 'ArrowDown' }),
                    fireEvent.keyDown(canvas, { key: 'ArrowUp' }),
                    fireEvent.keyDown(canvas, { key: 'ArrowDown', shiftKey: true }),
                    fireEvent.keyDown(canvas, { key: 'ArrowUp', metaKey: true }),
                ];
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 152 });

                expect(wasLeftToScroll).toEqual([false, false, false, false]);
                expect(getReadout().textContent).toBe(pointed);
                expect(getScroller().scrollLeft).toBe(0);
                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture'] as const)(
                "keeps a drag through another pointer's press and %s",
                (release) => {
                    render(<KneadEditor {...defaultProps} />);
                    const canvas = getCanvas();

                    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 32, clientY: 152 });
                    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 62, clientY: 128 });
                    fireEvent[release](canvas, { pointerId: 2, clientX: 62, clientY: 128 });
                    expect(updateClipKneadState).not.toHaveBeenCalled();

                    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                    expect(lastUpdater()(makeClipState([makeBlob()])).blobs[0]?.pitchCenterCents).toBe(6050);
                }
            );

            it('writes nothing to another clip the editor turns to mid-drag', () => {
                installAnalyzedState(makeClipState([makeBlob()]), ['clip-1', 'clip-2']);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                rerender(<KneadEditor trackId="track-1" clipId="clip-2" />);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('ends a drag whose note is gone', () => {
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                installAnalyzedState(makeClipState([makeBlob({ id: 'blob-2' })]));
                rerender(<KneadEditor {...defaultProps} />);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });
                expect(updateClipKneadState).not.toHaveBeenCalled();

                // The note that replaced it can be taken at once.
                fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 90, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 90, clientY: 140 });
                expect(updateClipKneadState).toHaveBeenCalledTimes(1);
            });

            it('ends a drag when the editor turns to another clip, though it turns back before a move', () => {
                installAnalyzedState(makeClipState([makeBlob()]), ['clip-1', 'clip-2']);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                rerender(<KneadEditor trackId="track-1" clipId="clip-2" />);
                rerender(<KneadEditor {...defaultProps} />);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('ends a drag whose note goes, though it comes back before a move', () => {
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                installAnalyzedState(makeClipState([makeBlob({ id: 'blob-2' })]));
                rerender(<KneadEditor {...defaultProps} />);
                installAnalyzedState(makeClipState([makeBlob()]));
                rerender(<KneadEditor {...defaultProps} />);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('ends a drag when the window loses focus', () => {
                installAnalyzedState(
                    makeClipState([makeBlob(), makeBlob({ id: 'blob-2', startTime: 4, endTime: 4.4 })])
                );
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                fireEvent.blur(window);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });
                expect(updateClipKneadState).not.toHaveBeenCalled();

                // With no note held, the arrow keys walk the notes again and a new press takes one.
                fireEvent.keyDown(canvas, { key: 'ArrowDown' });
                expect(getScroller().scrollLeft).toBe(1192);
                scrollTo(0);
                fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 90, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 90, clientY: 140 });
                expect(updateClipKneadState).toHaveBeenCalledTimes(1);
            });

            it('counts a scroll during a drag as part of the drag', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                scrollTo(0, getScroller().scrollTop - 24);
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 152 });

                const next = lastUpdater()(makeClipState([makeBlob()]));
                expect(next.blobs[0]?.pitchCenterCents).toBe(6100);
            });

            it('dragging the left edge trims the start time with a minimum span', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 32, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 62, clientY: 152 });
                expect(lastUpdater()(makeClipState([makeBlob()])).blobs[0]?.startTime).toBeCloseTo(0.2);

                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 632, clientY: 152 });
                expect(lastUpdater()(makeClipState([makeBlob()])).blobs[0]?.startTime).toBeCloseTo(0.45);
            });

            it('dragging the right edge moves the end time with a minimum span', () => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 145, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 175, clientY: 152 });
                expect(lastUpdater()(makeClipState([makeBlob()])).blobs[0]?.endTime).toBeCloseTo(0.6);

                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: -455, clientY: 152 });
                expect(lastUpdater()(makeClipState([makeBlob()])).blobs[0]?.endTime).toBeCloseTo(0.15);
            });

            it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture'] as const)('%s ends the drag', (release) => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                fireEvent[release](canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                vi.mocked(updateClipKneadState).mockClear();

                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });
        });

        describe('pitch references', () => {
            it('names C on the keys and labels the out of tune strip', () => {
                render(<KneadEditor {...defaultProps} />);

                expect(document.querySelector('[data-pitch="60"]')).toHaveTextContent('C4');
                expect(screen.getByText('Out of tune')).toBeInTheDocument();
                expect(screen.getByText('cents')).toBeInTheDocument();
            });

            it('shows detected pitch, target pitch, cents, and semitone shift on hover', () => {
                installAnalyzedState(
                    makeClipState([makeBlob({ originalPitchCenterCents: 6888, pitchCenterCents: 7006 })])
                );
                render(<KneadEditor {...defaultProps} />);
                expect(getReadout()).not.toHaveTextContent('Detected A4 -12¢');

                const canvas = getCanvas();
                fireEvent.pointerMove(canvas, { clientX: 90, clientY: 125 });

                expect(getReadout()).toHaveTextContent('Detected A4 -12¢');
                expect(getReadout()).toHaveTextContent('Target A#4 +6¢');
                expect(getReadout()).toHaveTextContent('Shift +118¢ (+1.18 st)');
                expect(getReadout()).toHaveAttribute('aria-live', 'polite');
                expect(getReadout()).toHaveClass('sr-only');

                fireEvent.pointerMove(canvas, { clientX: 400, clientY: 125 });
                expect(getReadout()).not.toHaveTextContent('Detected A4 -12¢');
            });

            it('shows the first visible note on focus and cycles notes with the arrow keys', () => {
                installAnalyzedState(
                    makeClipState([
                        makeBlob({ id: 'blob-1', originalPitchCenterCents: 6900, pitchCenterCents: 6900 }),
                        makeBlob({
                            id: 'blob-2',
                            startTime: 0.6,
                            endTime: 0.9,
                            originalPitchCenterCents: 7000,
                            pitchCenterCents: 7100,
                        }),
                    ])
                );
                render(<KneadEditor {...defaultProps} />);

                const canvas = getCanvas();
                expect(canvas.tabIndex).toBe(0);
                expect(canvas.getAttribute('aria-label')).toContain('Knead pitch editor');

                fireEvent.focus(canvas);
                expect(getReadout()).toHaveTextContent('Detected A4 0¢');
                expect(getReadout()).toHaveTextContent('Target A4 0¢');

                fireEvent.keyDown(canvas, { key: 'ArrowDown' });
                expect(getReadout()).toHaveTextContent('Detected A#4 0¢');
                expect(getReadout()).toHaveTextContent('Target B4 0¢');
                expect(getReadout()).toHaveTextContent('Shift +100¢ (+1.00 st)');
            });

            it('scrolls a note that is out of view into it when the arrow keys reach it', () => {
                installAnalyzedState(
                    makeClipState([
                        makeBlob(),
                        makeBlob({
                            id: 'blob-2',
                            startTime: 0.6,
                            endTime: 0.9,
                            pitchCenterCents: 9600,
                            originalPitchCenterCents: 9600,
                        }),
                    ])
                );
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                fireEvent.focus(canvas);
                fireEvent.keyDown(canvas, { key: 'ArrowDown' });

                expect(getScroller().scrollTop).toBe(624);
                expect(handleSides()).toEqual(['left', 'right']);
            });

            it('scrolls sideways to a later note the arrow keys reach', () => {
                installAnalyzedState(
                    makeClipState([makeBlob(), makeBlob({ id: 'blob-2', startTime: 4, endTime: 4.4 })])
                );
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                fireEvent.focus(canvas);

                fireEvent.keyDown(canvas, { key: 'ArrowDown' });

                expect(getScroller().scrollLeft).toBe(1192);
            });

            it.each([
                { under: 'the ruler', scrollTop: 1628, y: 10 },
                { under: 'the strip', scrollTop: 1338, y: 300 },
            ])('takes no hold of a note hidden under $under', ({ scrollTop, y }) => {
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                scrollTo(0, scrollTop);

                fireEvent.pointerMove(canvas, { clientX: 90, clientY: y });
                expect(handleSides()).toEqual([]);
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: y });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: y - 24 });

                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it.each([
                { by: 'the keyboard', isFocusVisible: true, scrollLeft: 1192 },
                { by: 'a click', isFocusVisible: false, scrollLeft: 0 },
            ])('scrolls to its note when $by focuses the display', ({ isFocusVisible, scrollLeft }) => {
                installAnalyzedState(makeClipState([makeBlob({ startTime: 4, endTime: 4.4 })]));
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                const matchesSpy = vi.spyOn(canvas, 'matches').mockReturnValue(isFocusVisible);

                fireEvent.focus(canvas);

                expect(matchesSpy).toHaveBeenCalledWith(':focus-visible');
                expect(getScroller().scrollLeft).toBe(scrollLeft);
            });

            it('keeps the note and the view when the window gives the display its focus back', () => {
                installAnalyzedState(
                    makeClipState([
                        makeBlob(),
                        makeBlob({
                            id: 'blob-2',
                            startTime: 4,
                            endTime: 4.4,
                            pitchCenterCents: 6100,
                            originalPitchCenterCents: 6100,
                        }),
                    ])
                );
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                vi.spyOn(canvas, 'matches').mockReturnValue(true);
                act(() => canvas.focus());
                fireEvent.keyDown(canvas, { key: 'ArrowDown' });
                const pointed = getReadout().textContent;
                scrollTo(1500);

                // The window alone loses the focus: the display stays the focused element.
                fireEvent.blur(canvas);
                expect(document.activeElement).toBe(canvas);
                fireEvent.focus(canvas);

                expect(getScroller().scrollLeft).toBe(1500);
                expect(getReadout().textContent).toBe(pointed);

                // Focus that leaves the display and returns reveals the first note again.
                act(() => canvas.blur());
                act(() => canvas.focus());
                expect(getScroller().scrollLeft).toBe(22);
            });

            it('gives the display the focus of the enable button that goes', async () => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [{ ...kneadTrack, devices: [] }] } as never);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                screen.getByText('Enable Pitch Editor').focus();

                vi.mocked(useTracks).mockReturnValue({ tracks: [kneadTrack] } as never);
                await act(async () => {
                    rerender(<KneadEditor {...defaultProps} />);
                });

                expect(screen.queryByText('Enable Pitch Editor')).not.toBeInTheDocument();
                expect(document.activeElement).toBe(getCanvas());
            });

            it('keeps the view still while a note is dragged and after the edit', () => {
                installAnalyzedState(
                    makeClipState([makeBlob({ pitchCenterCents: 6900, originalPitchCenterCents: 6900 })])
                );
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                // Away from where the view opened, so that a view put back there would show.
                const scrolledTo = getScroller().scrollTop - 40;
                scrollTo(0, scrolledTo);

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 190 });
                expect(getReadout()).toHaveTextContent('Target A4 0¢');
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 166 });
                expect(updateClipKneadState).toHaveBeenCalled();

                installAnalyzedState(
                    makeClipState([makeBlob({ originalPitchCenterCents: 6900, pitchCenterCents: 7000 })])
                );
                rerender(<KneadEditor {...defaultProps} />);
                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 90, clientY: 166 });

                expect(getReadout()).toHaveTextContent('Detected A4 0¢');
                expect(getReadout()).toHaveTextContent('Target A#4 0¢');
                expect(getReadout()).toHaveTextContent('Shift +100¢ (+1.00 st)');
                expect(getScroller().scrollTop).toBe(scrolledTo);
            });

            it.each([
                { cents: 6000, y: 150, tip: 'C4' },
                { cents: 6033, y: 142, tip: 'C4 +33 cents' },
                { cents: 6162, y: 111, tip: 'D4 −38 cents' },
            ])('names the target of the pointed note: $tip', ({ cents, y, tip }) => {
                // Sung at middle C, so the view opens in the same place for every case.
                installAnalyzedState(makeClipState([makeBlob({ pitchCenterCents: cents })]));
                render(<KneadEditor {...defaultProps} />);
                expect(document.querySelector('[data-knead-tip]')).toBeNull();
                expect(handleSides()).toEqual([]);

                fireEvent.pointerMove(getCanvas(), { clientX: 90, clientY: y });

                expect(document.querySelector('[data-knead-tip]')?.textContent).toBe(tip);
                expect(handleSides()).toEqual(['left', 'right']);
            });
        });

        describe('display states', () => {
            it('keeps the display but offers nothing to drag while Knead is off', () => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [{ ...kneadTrack, devices: [] }] } as never);
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 90, clientY: 152 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 90, clientY: 140 });

                expect(canvas.width).toBe(800);
                expect(roundRectSpy).not.toHaveBeenCalled();
                expect(updateClipKneadState).not.toHaveBeenCalled();
                expect(document.querySelector('[data-pitch]')).toBeNull();
                expect(screen.queryByText('Out of tune')).not.toBeInTheDocument();
            });

            // The display is 800 x 329: the ruler is 18 high and the strip starts at 282. Time lines run the
            // whole height; row lines, the zero line and the gap line run the whole width, 1 high.
            const paintedGrid = (devices: (typeof kneadTrack)['devices']) => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [{ ...kneadTrack, devices }] } as never);
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                render(<KneadEditor {...defaultProps} />);
                const rects = fillRectSpy.mock.calls;

                return {
                    hasRuler: rects.some(
                        ([x, y, width, height]) => x === 0 && y === 0 && width === 800 && height === 18
                    ),
                    timeLines: rects.filter(([, , width, height]) => width < 800 && height === 329),
                    acrossTops: rects.filter(([, , width, height]) => width === 800 && height === 1).map(([, y]) => y),
                };
            };

            it('paints the grounds and the ruler behind a message, with no row or beat lines', () => {
                const { hasRuler, timeLines, acrossTops } = paintedGrid([]);

                expect(hasRuler).toBe(true);
                expect(timeLines).toEqual([]);
                expect([...new Set(acrossTops)]).toEqual([282]);
            });

            it('paints row and beat lines behind the notes', () => {
                const { hasRuler, timeLines, acrossTops } = paintedGrid(kneadTrack.devices);

                expect(hasRuler).toBe(true);
                expect(timeLines.length).toBeGreaterThan(0);
                expect(new Set(acrossTops).size).toBeGreaterThan(1);
            });

            it("opens at the clip's start when the notes arrive after a scroll during the analysis", () => {
                installAnalyzedState(makeClipState([]));
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                scrollTo(100);

                installAnalyzedState(makeClipState([makeBlob()]));
                rerender(<KneadEditor {...defaultProps} />);

                expect(getScroller().scrollLeft).toBe(0);
            });

            it('reports analysis progress on a progress bar', () => {
                vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                    if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                        return { ...fallback, isAnalyzing: true, analysisProgress: 0.42 };
                    }
                    return fallback ?? { keyRoot: 0, scaleName: 'major' };
                });

                render(<KneadEditor {...defaultProps} />);

                expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
            });
        });

        // The view opens with C4 across y = 150, so D4 runs from 90 to 114 and E4 from 42 to 66.
        describe('the pointed key', () => {
            const getRail = (): HTMLElement => document.querySelector<HTMLElement>('[data-pitch="60"]')!.parentElement!;

            const pointAt = (clientY: number, clientX = 400): void => {
                fireEvent.pointerMove(getCanvas(), { pointerId: 1, clientX, clientY });
            };

            const isNamed = (name: string): boolean => within(getRail()).queryByText(name) !== null;

            it('names the key of the row under the pointer, and follows it to another row', () => {
                render(<KneadEditor {...defaultProps} />);
                expect(isNamed('D4')).toBe(false);

                pointAt(100);
                expect(isNamed('D4')).toBe(true);

                pointAt(50);
                expect(isNamed('E4')).toBe(true);
                expect(isNamed('D4')).toBe(false);
            });

            it.each([
                ['leaves the display', () => fireEvent.pointerLeave(getCanvas())],
                ['is over the ruler', () => pointAt(10)],
                ['is over the strip', () => pointAt(300)],
                ['has had the rows scrolled from under it', () => scrollTo(0, 1500)],
            ])('names no key once the pointer %s', (_case, takeAway) => {
                render(<KneadEditor {...defaultProps} />);
                const resting = getRail().textContent;
                pointAt(100);
                expect(getRail().textContent).not.toBe(resting);

                takeAway();

                expect(getRail().textContent).toBe(resting);
            });

            it('names the row under the pointer over a note and while the note is held', () => {
                installAnalyzedState(
                    makeClipState([makeBlob({ pitchCenterCents: 6200, originalPitchCenterCents: 6200 })])
                );
                render(<KneadEditor {...defaultProps} />);

                pointAt(150, 90);
                expect(handleSides()).toEqual(['left', 'right']);
                expect(isNamed('D4')).toBe(true);

                fireEvent.pointerDown(getCanvas(), { pointerId: 1, clientX: 90, clientY: 150 });
                pointAt(100, 90);
                expect(isNamed('E4')).toBe(true);
                expect(isNamed('D4')).toBe(false);
            });

            it('renders and paints nothing while the pointer moves, within a row or to another', () => {
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                render(<KneadEditor {...defaultProps} />);
                pointAt(100);
                const paints = fillRectSpy.mock.calls.length;
                const renders = vi.mocked(buildWaveformTimeline).mock.calls.length;

                pointAt(105, 420);
                pointAt(110, 440);
                pointAt(50);

                expect(isNamed('E4')).toBe(true);
                expect(fillRectSpy.mock.calls.length).toBe(paints);
                expect(vi.mocked(buildWaveformTimeline).mock.calls.length).toBe(renders);
            });

            it('forgets the row when another clip is shown', () => {
                installAnalyzedState(makeClipState([makeBlob()]), ['clip-1', 'clip-2']);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                pointAt(100);

                rerender(<KneadEditor {...defaultProps} clipId="clip-2" />);

                expect(isNamed('D4')).toBe(false);
            });

            it('forgets the row when the notes go away', () => {
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                pointAt(100);

                installAnalyzedState(makeClipState([]));
                rerender(<KneadEditor {...defaultProps} />);
                installAnalyzedState(makeClipState([makeBlob()]));
                rerender(<KneadEditor {...defaultProps} />);

                expect(isNamed('D4')).toBe(false);
            });
        });

        describe('repainting', () => {
            afterEach(() => {
                document.documentElement.classList.remove('light', 'dark');
                document.documentElement.removeAttribute('style');
            });

            it('repaints when the theme changes', async () => {
                applyDocumentTheme('light');
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                render(<KneadEditor {...defaultProps} />);
                fillRectSpy.mockClear();

                act(() => {
                    applyDocumentTheme('dark');
                });

                await waitFor(() => expect(fillRectSpy).toHaveBeenCalledWith(0, 0, 800, 329));
            });

            it('asks for no frame and leaves the canvas alone while nothing changes', () => {
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
                render(<KneadEditor {...defaultProps} />);
                const paints = fillRectSpy.mock.calls.length;

                // Pointing at a note puts elements over the canvas and draws nothing on it.
                fireEvent.pointerMove(getCanvas(), { clientX: 90, clientY: 152 });

                expect(handleSides()).toEqual(['left', 'right']);
                expect(fillRectSpy.mock.calls.length).toBe(paints);
                expect(rafSpy).not.toHaveBeenCalled();
            });

            it('repaints for new notes, a zoom, a scroll and a restored context', () => {
                const ctx = captureCanvasContext();
                const roundRectSpy = vi.spyOn(ctx, 'roundRect');
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                expect(roundRectSpy).toHaveBeenCalledWith(30.5, 142, 119, 16, 2);

                installAnalyzedState(makeClipState([makeBlob({ startTime: 1, endTime: 2 })]));
                rerender(<KneadEditor {...defaultProps} />);
                expect(roundRectSpy).toHaveBeenCalledWith(300.5, 142, 299, 16, 2);

                zoomTo(50);
                expect(roundRectSpy).toHaveBeenCalledWith(150.5, 142, 149, 16, 2);

                scrollTo(100);
                expect(roundRectSpy).toHaveBeenCalledWith(50.5, 142, 149, 16, 2);

                roundRectSpy.mockClear();
                fireEvent(getCanvas(), new Event('contextrestored'));
                expect(roundRectSpy).toHaveBeenCalledWith(50.5, 142, 149, 16, 2);
            });

            it('repaints in the app sans font once fonts finish loading', () => {
                const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
                Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
                document.documentElement.style.setProperty('--font-sans', "'First Sans', sans-serif");
                resetResolvedTokenCache();
                const ctx = captureCanvasContext();
                render(<KneadEditor {...defaultProps} />);
                expect(ctx.font).toContain('First Sans');

                document.documentElement.style.setProperty('--font-sans', "'Later Sans', sans-serif");
                resetResolvedTokenCache();
                ctx.font = '';
                act(() => {
                    fonts.dispatchEvent(new Event('loadingdone'));
                });

                expect(ctx.font).toContain('Later Sans');
            });

            it('shades and rules the rows where a scroll of part of a row puts them', () => {
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                render(<KneadEditor {...defaultProps} />);
                fillRectSpy.mockClear();

                scrollTo(0, 1500);

                // C#4, outside C major: 18 of ruler, 66 rows of 24 above it, 1500 scrolled away.
                expect(fillRectSpy).toHaveBeenCalledWith(0, 102, 800, 24);
                expect(fillRectSpy).toHaveBeenCalledWith(0, 125, 800, 1);
            });

            it('rules the ruler and the snap lines at the new distances after a zoom', () => {
                const ctx = captureCanvasContext();
                const fillTextSpy = vi.spyOn(ctx, 'fillText');
                const lines = recordTimeLines(ctx);
                render(<KneadEditor {...defaultProps} />);
                // At 100% a beat is 150 px.
                expect(fillTextSpy).toHaveBeenCalledWith('1.2', 154, 13);
                expect(lines.snaps().slice(0, 3)).toEqual([38, 75, 113]);
                fillTextSpy.mockClear();
                lines.clear();

                zoomTo(200);

                expect(fillTextSpy).toHaveBeenCalledWith('1.2', 304, 13);
                expect(fillTextSpy).toHaveBeenCalledWith('1.3', 604, 13);
                expect(fillTextSpy).not.toHaveBeenCalledWith('1.2', 154, 13);
                expect(lines.beats()).toEqual([0, 300, 600]);
                expect(lines.snaps()).toEqual([75, 150, 225, 375, 450, 525, 675, 750, 825]);
            });

            it('takes the new size of a resized display and paints it', () => {
                const measures: (() => void)[] = [];
                vi.stubGlobal(
                    'ResizeObserver',
                    class {
                        readonly measure: () => void;
                        constructor(measure: () => void) {
                            this.measure = measure;
                        }
                        observe(element: Element): void {
                            if (element.hasAttribute('data-knead-scroller')) {
                                measures.push(this.measure);
                            }
                        }
                        unobserve(): void {}
                        disconnect(): void {}
                    }
                );
                const fillRectSpy = vi.spyOn(captureCanvasContext(), 'fillRect');
                render(<KneadEditor {...defaultProps} />);
                fillRectSpy.mockClear();

                stubDisplaySize(666, 429);
                act(() => {
                    for (const measure of measures) {
                        measure();
                    }
                });

                expect(getCanvas().width).toBe(600);
                expect(getCanvas().height).toBe(429);
                expect(fillRectSpy).toHaveBeenCalledWith(0, 0, 600, 429);
            });
        });

        describe('trimmed clip source window', () => {
            type TempoChangeFixture = { id: string; beat: number; tempo: number; curve: 'instant' | 'linear' };

            const trimmedClip = {
                id: 'clip-1',
                startBeat: 64,
                endBeat: 96,
                audioOffsetSeconds: 8,
            };
            const trimmedTrack = {
                id: 'track-1',
                devices: [{ type: 'Knead' }],
                clips: [trimmedClip],
            };

            const trackWith = (clip: Record<string, unknown>) =>
                ({ tracks: [{ id: 'track-1', devices: [{ type: 'Knead' }], clips: [clip] }] }) as never;

            type StoreOptions = {
                blobs?: NoteBlob[];
                tempoChanges?: TempoChangeFixture[];
                /** The project tempo, which rules where the tempo map is empty. */
                projectTempo?: number;
            };

            const noteAt = (startTime: number, endTime: number, overrides: Partial<NoteBlob> = {}): NoteBlob =>
                makeBlob({
                    startTime,
                    endTime,
                    pitchCenterCents: 6900,
                    originalPitchCenterCents: 6900,
                    ...overrides,
                });

            const installStores = ({
                blobs = [noteAt(9, 12)],
                tempoChanges = [],
                projectTempo = defaultTransportState.tempo,
            }: StoreOptions = {}) => {
                const state = {
                    knead: {
                        activeClipId: null,
                        clips: { 'clip-1': makeClipState(blobs) },
                        contours: {},
                        isAnalyzing: false,
                        analysisProgress: 0,
                    },
                    tempo: { changes: tempoChanges },
                    project: { keyRoot: 0, scaleName: 'major' },
                    projectTempo,
                };
                vi.mocked(useStore).mockImplementation((_store: unknown, fallback: unknown) => {
                    if (fallback && typeof fallback === 'object' && 'isAnalyzing' in fallback) {
                        return state.knead;
                    }
                    if (fallback && typeof fallback === 'object' && 'isPlaying' in fallback) {
                        return { ...fallback, tempo: state.projectTempo };
                    }
                    if (fallback && typeof fallback === 'object' && 'changes' in fallback) {
                        return state.tempo;
                    }
                    return state.project;
                });
                return state;
            };

            const parkPlayhead = (playheadPosition: number): void => {
                transportStore.set({ ...defaultTransportState, isPlaying: false, playheadPosition });
            };

            const playheadX = (): number | null => {
                const line = document.querySelector<HTMLElement>('[data-song-playhead]')!;
                if (line.hidden) {
                    return null;
                }
                return Number(/translate3d\((-?[\d.]+)px/.exec(line.style.transform)?.[1]);
            };

            const clipWidth = (): string => getCanvas().parentElement!.style.width;

            const hasPoint = (spy: MockInstance<CanvasRenderingContext2D['lineTo']>, x: number, y: number): boolean =>
                spy.mock.calls.some(
                    (call) => Math.abs(Number(call[0]) - x) < 1e-6 && Math.abs(Number(call[1]) - y) < 1e-6
                );

            beforeEach(() => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [trimmedTrack] } as never);
            });

            afterEach(() => {
                transportStore.set(defaultTransportState);
                __resetWarpStatesForTest();
            });

            it('opens on the notes the trimmed clip shows, however high the hidden part was sung', () => {
                installStores({
                    blobs: [noteAt(1, 2, { pitchCenterCents: 9600, originalPitchCenterCents: 9600 }), noteAt(9, 12)],
                });

                render(<KneadEditor {...defaultProps} />);

                // A4 across the middle of the 264 px of rows: 58.5 rows of 24 above it, less 132.
                expect(getScroller().scrollTop).toBe(1272);
            });

            it('scrolls over the whole clip window on a canvas no wider than the view', () => {
                installStores();
                render(<KneadEditor {...defaultProps} />);
                expect(clipWidth()).toBe('4800px');
                expect(getCanvas().width).toBe(800);

                zoomTo(50);
                expect(clipWidth()).toBe('2400px');
                expect(getCanvas().width).toBe(800);
            });

            it('keeps the left source second across a zoom and stays hit-testable on a long clip', () => {
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0, endBeat: 256 }));
                installStores({ blobs: [noteAt(127, 127.5)] });
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                expect(clipWidth()).toBe('38400px');

                scrollTo(38_100);
                expect(roundRectSpy).toHaveBeenCalledWith(0.5, 142, 149, 16, 2);
                fireEvent.pointerMove(canvas, { clientX: 2, clientY: 150 });
                expect(canvas.style.cursor).toBe('ew-resize');
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 2, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 32, clientY: 150 });
                const next = lastUpdater()(makeClipState([noteAt(127, 127.5)]));
                expect(next.blobs[0]?.startTime).toBeCloseTo(127.1);
                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 32, clientY: 150 });

                zoomTo(400);
                expect(clipWidth()).toBe('153600px');
                expect(getScroller().scrollLeft).toBe(152_400);
                expect(roundRectSpy).toHaveBeenCalledWith(0.5, 142, 599, 16, 2);
                expect(canvas.width).toBe(800);
            });

            it('maps notes and pitch curves from the trimmed window start', () => {
                installStores({
                    blobs: [
                        noteAt(2, 3, { id: 'blob-before' }),
                        noteAt(9, 12, { pitchCurveCents: [10, -10, 5] }),
                        noteAt(30, 31, { id: 'blob-after' }),
                    ],
                });
                const ctx = captureCanvasContext();
                const roundRectSpy = vi.spyOn(ctx, 'roundRect');
                const moveToSpy = vi.spyOn(ctx, 'moveTo');
                const lineToSpy = vi.spyOn(ctx, 'lineTo');

                render(<KneadEditor {...defaultProps} />);

                // One visible note: its body and its outline.
                expect(roundRectSpy).toHaveBeenCalledTimes(2);
                expect(roundRectSpy).toHaveBeenCalledWith(300.5, 142, 899, 16, 2);
                expect(hasPoint(moveToSpy, 300, 147.6)).toBe(true);
                expect(hasPoint(lineToSpy, 600, 152.4)).toBe(true);
                expect(hasPoint(lineToSpy, 900, 148.8)).toBe(true);
            });

            it('keeps the same window mapping at 50% zoom', () => {
                installStores();
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');

                render(<KneadEditor {...defaultProps} />);
                zoomTo(50);

                expect(roundRectSpy).toHaveBeenCalledWith(150.5, 142, 449, 16, 2);
            });

            it('hovers the note at its clip-relative edge', () => {
                installStores();
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();

                fireEvent.pointerMove(canvas, { clientX: 302, clientY: 150 });

                expect(canvas.style.cursor).toBe('ew-resize');
                const left = document.querySelector<HTMLElement>('[data-knead-handle="left"]');
                expect(left?.style.left).toBe('300.5px');
                expect(left?.style.width).toBe('3px');
                expect(document.querySelector<HTMLElement>('[data-knead-handle="right"]')?.style.left).toBe('1196.5px');
            });

            it("takes the project's tempo where there is no tempo map", () => {
                installStores({ projectTempo: 60 });
                render(<KneadEditor {...defaultProps} />);

                // 32 beats at 60 BPM are 32 s, at 300 px a second.
                expect(clipWidth()).toBe('9600px');
            });

            it('rules the beats of a trimmed window where a scroll puts them', () => {
                installStores();
                const ctx = captureCanvasContext();
                const fillTextSpy = vi.spyOn(ctx, 'fillText');
                const fillRectSpy = vi.spyOn(ctx, 'fillRect');
                const translateSpy = vi.spyOn(ctx, 'translate');
                render(<KneadEditor {...defaultProps} />);
                fillTextSpy.mockClear();
                fillRectSpy.mockClear();
                translateSpy.mockClear();

                scrollTo(675);

                // Beat 69 stands 5 beats of 150 px into the clip, 75 px into the view. The ruler counts from beat zero.
                expect(translateSpy).toHaveBeenCalledWith(-10_275, 0);
                expect(fillTextSpy).toHaveBeenCalledWith('18.2', 10_354, 13);
                expect(fillRectSpy).toHaveBeenCalledWith(75, 0, 1, 329);
            });

            it.each([
                { kind: 'looped', clip: { loopEnabled: true, loopLength: 4 }, beat: 5, x: 150 },
                { kind: 'stretched', clip: { stretchMode: 'repitch', stretchRatio: 2 }, beat: 2, x: 600 },
            ])('stands the playhead over the source heard in a $kind clip', ({ clip, beat, x }) => {
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0, endBeat: 16, ...clip }));
                installStores();
                parkPlayhead(beat);

                render(<KneadEditor {...defaultProps} />);

                expect(playheadX()).toBe(x);
            });

            it('clips a left-straddling note and hides its off-window left handle', () => {
                installStores({ blobs: [noteAt(7.99, 12)] });
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                expect(roundRectSpy).toHaveBeenCalledWith(0.5, 142, 1199, 16, 2);

                fireEvent.pointerMove(canvas, { clientX: 1, clientY: 150 });
                expect(canvas.style.cursor).toBe('move');
                expect(handleSides()).toEqual(['right']);
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 1, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 31, clientY: 150 });
                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('clips a right-straddling note and hides its off-window right handle', () => {
                installStores({ blobs: [noteAt(20, 24.01)] });
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                scrollTo(4200);
                expect(roundRectSpy).toHaveBeenCalledWith(-599.5, 142, 1199, 16, 2);

                fireEvent.pointerMove(canvas, { clientX: 596, clientY: 150 });
                expect(canvas.style.cursor).toBe('move');
                expect(handleSides()).toEqual(['left']);
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 596, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 626, clientY: 150 });
                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('ignores the old source-zero coordinate', () => {
                installStores();
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                scrollTo(2400);

                fireEvent.pointerMove(canvas, { clientX: 302, clientY: 150 });
                expect(canvas.style.cursor).toBe('crosshair');
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 302, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 332, clientY: 150 });
                expect(updateClipKneadState).not.toHaveBeenCalled();
            });

            it('drags the note ends at their clip-relative coordinates and keeps source-time state', () => {
                installStores();
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                const original = makeClipState([noteAt(9, 12)]);

                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 302, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 332, clientY: 150 });
                const leftDrag = lastUpdater()(original);
                expect(leftDrag.blobs[0]?.startTime).toBeCloseTo(9.1);
                expect(leftDrag.blobs[0]?.endTime).toBe(12);

                fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 332, clientY: 150 });
                scrollTo(600);
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 598, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 628, clientY: 150 });
                const rightDrag = lastUpdater()(original);
                expect(rightDrag.blobs[0]?.startTime).toBe(9);
                expect(rightDrag.blobs[0]?.endTime).toBeCloseTo(12.1);
            });

            it('allows an untrimmed clip right edge to extend past the visible window end', () => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [kneadTrack] } as never);
                installStores({ blobs: [noteAt(7.7, 7.9)] });
                render(<KneadEditor {...defaultProps} />);
                const canvas = getCanvas();
                scrollTo(1600);

                // The untrimmed window ends at 8 s; +60 px at 300 px/s moves the
                // stored end to 8.1 s, the base min-span behaviour.
                fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 768, clientY: 150 });
                fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 828, clientY: 150 });

                const next = lastUpdater()(makeClipState([noteAt(7.7, 7.9)]));
                expect(next.blobs[0]?.startTime).toBe(7.7);
                expect(next.blobs[0]?.endTime).toBeCloseTo(8.1);
            });

            it('stands a parked playhead over the source point heard there', () => {
                installStores();
                parkPlayhead(84);
                render(<KneadEditor {...defaultProps} />);
                expect(playheadX()).toBeNull();

                scrollTo(2700);

                expect(playheadX()).toBe(300);
            });

            it('follows the live playhead while playing', () => {
                installStores();
                const registerSpy = vi.spyOn(animationScheduler, 'register').mockImplementation(() => undefined);
                transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 64 });
                playheadPositionRef.current = 68;
                render(<KneadEditor {...defaultProps} />);
                expect(playheadX()).toBe(600);

                playheadPositionRef.current = 69;
                act(() => {
                    registerSpy.mock.lastCall?.[1](0, 16);
                });

                expect(playheadX()).toBe(750);
            });

            it('does not draw the playhead outside the clip', () => {
                // One beat is 150 px of an 800 px view, so there is room beside the clip for a playhead to show.
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 4, endBeat: 5 }));
                installStores();
                parkPlayhead(4.5);
                render(<KneadEditor {...defaultProps} />);
                expect(playheadX()).toBe(75);

                act(() => {
                    parkPlayhead(2);
                });
                expect(playheadX()).toBeNull();

                act(() => {
                    parkPlayhead(6);
                });
                expect(playheadX()).toBeNull();
            });

            // Each of the next three changes leaves the clip's source window as it was, so nothing but the
            // change itself can ask for the repaint.
            it('moves the beat lines when the project tempo changes under warp markers', () => {
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0, endBeat: 16 }));
                setWarpState('clip-1', {
                    ...getWarpState('clip-1'),
                    enabled: true,
                    originalTempo: null,
                    markers: [
                        { id: 'first', originalBeat: 0, warpedBeat: 0 },
                        { id: 'last', originalBeat: 16, warpedBeat: 32 },
                    ],
                });
                const state = installStores({
                    blobs: [noteAt(1, 2)],
                    tempoChanges: [{ id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' }],
                    projectTempo: 120,
                });
                const lines = recordTimeLines(captureCanvasContext());
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                expect(lines.beats()).toEqual([0, 75, 150, 225, 300, 375, 450, 525, 600, 675, 750]);
                lines.clear();

                state.projectTempo = 60;
                rerender(<KneadEditor {...defaultProps} />);

                expect(lines.beats()).toEqual([0, 150, 300, 450, 600, 750]);
            });

            it('moves the beat lines when the tempo map changes inside the clip', () => {
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0, endBeat: 16 }));
                const state = installStores({ blobs: [noteAt(1, 2)] });
                const lines = recordTimeLines(captureCanvasContext());
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                expect(lines.beats()).toEqual([0, 150, 300, 450, 600, 750]);
                lines.clear();

                // Eight beats in 5 s and eight in 3 s: as long as sixteen at 120 BPM.
                state.tempo = {
                    changes: [
                        { id: 'tempo-0', beat: 0, tempo: 96, curve: 'instant' },
                        { id: 'tempo-1', beat: 8, tempo: 160, curve: 'instant' },
                    ],
                };
                rerender(<KneadEditor {...defaultProps} />);

                expect(lines.beats()).toEqual([0, 188, 375, 563, 750]);
            });

            it('moves the beat lines when the clip moves on the timeline', () => {
                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0, endBeat: 16 }));
                installStores({ blobs: [noteAt(1, 2)] });
                const lines = recordTimeLines(captureCanvasContext());
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                expect(lines.beats()).toEqual([0, 150, 300, 450, 600, 750]);
                lines.clear();

                vi.mocked(useTracks).mockReturnValue(trackWith({ id: 'clip-1', startBeat: 0.5, endBeat: 16.5 }));
                rerender(<KneadEditor {...defaultProps} />);

                expect(lines.beats()).toEqual([75, 225, 375, 525, 675]);
            });

            it('widens the window and moves the playhead with the tempo map', () => {
                const state = installStores();
                parkPlayhead(84);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                scrollTo(3300);
                expect(playheadX()).toBeNull();

                // 64→80 at 120 BPM (8 s) then 80→96 at 60 BPM (16 s): a 24 s
                // window, and beat 84 sits 12 s after the clip start.
                state.tempo = {
                    changes: [
                        { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'tempo-1', beat: 80, tempo: 60, curve: 'instant' },
                    ],
                };
                rerender(<KneadEditor {...defaultProps} />);

                expect(clipWidth()).toBe('7200px');
                expect(playheadX()).toBe(300);
            });

            it('repaints from a clip source window that starts at a different offset', () => {
                installStores();
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');
                const { rerender } = render(<KneadEditor {...defaultProps} />);

                vi.mocked(useTracks).mockReturnValue(trackWith({ ...trimmedClip, audioOffsetSeconds: 7 }));
                rerender(<KneadEditor {...defaultProps} />);

                expect(roundRectSpy).toHaveBeenCalledWith(600.5, 142, 899, 16, 2);
            });

            it('reads the playhead without rebuilding the time axis', () => {
                installStores();
                parkPlayhead(66);
                render(<KneadEditor {...defaultProps} />);
                const builds = vi.mocked(buildWaveformTimeline).mock.calls.length;

                act(() => {
                    parkPlayhead(68);
                });

                expect(playheadX()).not.toBeNull();
                expect(vi.mocked(buildWaveformTimeline).mock.calls.length).toBe(builds);
            });

            it('moves the playhead when the clip starts at a different beat', () => {
                installStores();
                parkPlayhead(84);
                const { rerender } = render(<KneadEditor {...defaultProps} />);
                scrollTo(1500);
                expect(playheadX()).toBeNull();

                // Same 32-beat, 8 s-offset window, moved 8 beats later: beat 84
                // is now 6 s after the clip start instead of 10 s.
                vi.mocked(useTracks).mockReturnValue(trackWith({ ...trimmedClip, startBeat: 72, endBeat: 104 }));
                rerender(<KneadEditor {...defaultProps} />);

                expect(playheadX()).toBe(300);
            });

            it('keeps an untrimmed offset-zero clip mapped from source zero', () => {
                vi.mocked(useTracks).mockReturnValue({ tracks: [kneadTrack] } as never);
                installStores({ blobs: [noteAt(1, 2)] });
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');

                render(<KneadEditor {...defaultProps} />);

                expect(clipWidth()).toBe('2400px');
                expect(roundRectSpy).toHaveBeenCalledWith(300.5, 142, 299, 16, 2);
            });

            it('integrates the tempo map over the clip window and playhead span', () => {
                vi.mocked(useTracks).mockReturnValue(
                    trackWith({ id: 'clip-1', startBeat: 4, endBeat: 12, audioOffsetSeconds: 5 })
                );
                installStores({
                    blobs: [noteAt(9, 10)],
                    tempoChanges: [
                        { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'tempo-1', beat: 8, tempo: 60, curve: 'instant' },
                    ],
                });
                parkPlayhead(10);
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');

                render(<KneadEditor {...defaultProps} />);
                expect(clipWidth()).toBe('1800px');
                scrollTo(900);

                expect(roundRectSpy).toHaveBeenCalledWith(300.5, 142, 299, 16, 2);
                expect(playheadX()).toBe(300);
            });

            it('resolves a legacy beat offset at the clip-start tempo from the tempo map', () => {
                vi.mocked(useTracks).mockReturnValue(
                    trackWith({ id: 'clip-1', startBeat: 4, endBeat: 20, audioOffsetBeats: 8 })
                );
                installStores({ tempoChanges: [{ id: 'tempo-0', beat: 0, tempo: 60, curve: 'instant' }] });
                const roundRectSpy = vi.spyOn(captureCanvasContext(), 'roundRect');

                render(<KneadEditor {...defaultProps} />);

                // At the clip-start tempo of 60 BPM (not the 120 BPM transport
                // default) eight legacy beats are 8 s; 16 beats span 16 s.
                expect(clipWidth()).toBe('4800px');
                expect(roundRectSpy).toHaveBeenCalledWith(300.5, 142, 899, 16, 2);
            });
        });
    });
});
