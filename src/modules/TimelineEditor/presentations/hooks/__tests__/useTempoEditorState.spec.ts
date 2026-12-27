import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { useTempoEditorState, type TempoEditorState } from '../useTempoEditorState';

import type { TransportState } from '#/modules/Transport/stores';

// ── Store mocks ──────────────────────────────────────────────────────────
// `mockTransportStore`/`mockTempoMapStore` are plain identity markers — the
// real stores are Automerge-backed and heavy to construct, so we replace
// `useStore` outright and branch on which store object was passed in.
const {
    mockTransportStore,
    mockTempoMapStore,
    mockTimeSignatureMapStore,
    mockPlayheadPositionRef,
    hoistedDefaultTransportState,
} = vi.hoisted(() => ({
    mockTransportStore: { name: 'transportStore' },
    mockTempoMapStore: { name: 'tempoMapStore' },
    mockTimeSignatureMapStore: { name: 'timeSignatureMapStore' },
    // Stands in for the non-reactive high-frequency playhead channel the
    // scheduler writes ~100×/s. Tests set `.current` to place the live
    // playhead somewhere the *store* playhead is not.
    mockPlayheadPositionRef: { current: 0 },
    hoistedDefaultTransportState: {
        isPlaying: false,
        tempo: 120,
        playheadPosition: 0,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    },
}));
vi.mock('#/modules/Transport/stores', () => ({
    transportStore: mockTransportStore,
    tempoMapStore: mockTempoMapStore,
    timeSignatureMapStore: mockTimeSignatureMapStore,
    playheadPositionRef: mockPlayheadPositionRef,
}));

const baseTransportState: TransportState = {
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    overdubEnabled: false,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    tempo: 120,
    timeSignatureNumerator: 3,
    timeSignatureDenominator: 8,
    playheadPosition: 0,
    loopStart: 0,
    loopEnd: 0,
    scheduleGrainMs: 10,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    countInEnabled: false,
    countInBars: 1,
    preRollEnabled: false,
    preRollBars: 2,
    masterGain: 80,
};

/** `null` reproduces `transportStore` before it has hydrated. */
let mockTransportState: TransportState | null = baseTransportState;
let mockTempoMapState: { changes: Array<{ id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }> } = {
    changes: [],
};
let mockTimeSignatureMapState: {
    changes: Array<{ id: string; beat: number; numerator: number; denominator: number }>;
} = {
    changes: [],
};

// Mirrors the real `useStore`, which is `getSnapshot() ?? defaultValue`. A hook
// that passes `null` as the default therefore observes the unhydrated store,
// while one that passes `defaultTransportState` observes the substituted default
// — the exact divergence that let the field render editable before hydration.
const mockUseStore = vi.fn((store: unknown, defaultState?: unknown) => {
    if (store === mockTransportStore) {
        return mockTransportState ?? defaultState;
    }
    if (store === mockTempoMapStore) {
        return mockTempoMapState;
    }
    if (store === mockTimeSignatureMapStore) {
        return mockTimeSignatureMapState;
    }
    throw new Error('useTempoEditorState.spec: unexpected store passed to useStore');
});
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown, defaultState: unknown) => mockUseStore(store, defaultState),
}));

const mockExecuteAppAction = vi.fn();

function setTempoActionCallCount(): number {
    return mockExecuteAppAction.mock.calls.filter(
        ([action]) => typeof action === 'object' && action !== null && 'type' in action && action.type === 'setTempo'
    ).length;
}

type TempoFieldState = {
    tempo: number;
    governedByMap: boolean;
    editable: boolean;
    lockReason: 'tempo-ramp' | 'no-transport-state' | null;
    tempoChangeId: string | null;
    minTempo: number;
    maxTempo: number;
};
type ResolveTempoFieldStateInput = {
    changes: readonly { id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }[];
    beat: number;
    defaultTempo: number;
    hasTransportState: boolean;
};
// The tempo matches neither the base tempo nor any fixture map tempo, so
// `tempoField.tempo` can only be right by routing through the resolver.
const RESOLVED_TEMPO_SENTINEL = 77;
const editableFieldState: TempoFieldState = {
    tempo: RESOLVED_TEMPO_SENTINEL,
    governedByMap: true,
    editable: true,
    lockReason: null,
    tempoChangeId: 'tc-resolved',
    minTempo: 20,
    maxTempo: 999,
};
let mockTempoFieldState: TempoFieldState = editableFieldState;
/**
 * Default stand-in: one fixed answer regardless of beat. The live-playhead tests
 * swap in a beat-sensitive implementation so the two playhead positions they
 * drive between produce visibly different answers.
 */
let mockResolveImplementation: (input: ResolveTempoFieldStateInput) => TempoFieldState = () => mockTempoFieldState;
const mockResolveTempoFieldState = vi.fn((input: ResolveTempoFieldStateInput): TempoFieldState =>
    mockResolveImplementation(input)
);
type ResolveTimeSignatureFieldStateInput = {
    changes: readonly { id: string; beat: number; numerator: number; denominator: number }[];
    beat: number;
    defaultNumerator: number;
    defaultDenominator: number;
};
type TimeSignatureFieldState = {
    numerator: number;
    denominator: number;
    baseNumerator: number;
    baseDenominator: number;
    changeBeat: number | null;
    editTarget: 'base' | 'event';
    isMidBarEvent: boolean;
    differsFromBase: boolean;
    hasBeatZeroOverride: boolean;
};

const defaultResolveTimeSignatureFieldState = (input: ResolveTimeSignatureFieldStateInput): TimeSignatureFieldState => {
    const safeBeat = Number.isFinite(input.beat) ? input.beat : 0;
    let governing: { id: string; beat: number; numerator: number; denominator: number } | undefined;
    let hasBeatZeroOverride = false;
    for (const change of input.changes) {
        if (Math.abs(change.beat) <= 1e-6) {
            hasBeatZeroOverride = true;
        }
        if (change.beat <= safeBeat && (governing === undefined || change.beat >= governing.beat)) {
            governing = change;
        }
    }
    const numerator = governing?.numerator ?? input.defaultNumerator;
    const denominator = governing?.denominator ?? input.defaultDenominator;
    const changeBeat = governing !== undefined && governing.beat > 1e-6 ? governing.beat : null;
    // Flag beat 5 as a mid-bar event in tests that supply a non-bar-line change.
    const isMidBarEvent = changeBeat === 5;
    return {
        numerator,
        denominator,
        baseNumerator: input.defaultNumerator,
        baseDenominator: input.defaultDenominator,
        changeBeat,
        editTarget: changeBeat !== null ? 'event' : 'base',
        isMidBarEvent,
        differsFromBase: numerator !== input.defaultNumerator || denominator !== input.defaultDenominator,
        hasBeatZeroOverride,
    };
};

const mockResolveTimeSignatureFieldState = vi.fn(defaultResolveTimeSignatureFieldState);

vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    resolveTempoFieldState: (input: ResolveTempoFieldStateInput): TempoFieldState => {
        return mockResolveTempoFieldState(input);
    },
    resolveTimeSignatureFieldState: (input: ResolveTimeSignatureFieldStateInput): TimeSignatureFieldState => {
        return mockResolveTimeSignatureFieldState(input);
    },
    // `useTransportState` passes this as the `useStore` default, exactly as in
    // production — which is why an unhydrated store still yields a usable-looking
    // transport object and the field needs its own null-aware subscription.
    defaultTransportState: hoistedDefaultTransportState,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: (action: unknown): void => {
        mockExecuteAppAction(action);
    },
}));

describe('useTempoEditorState', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockTransportState = baseTransportState;
        mockTempoMapState = { changes: [] };
        mockTimeSignatureMapState = { changes: [] };
        mockTempoFieldState = editableFieldState;
        mockResolveImplementation = () => mockTempoFieldState;
        mockPlayheadPositionRef.current = 0;
    });

    describe('tempo field state', () => {
        it('resolves the readout from the tempo map at the stopped playhead', () => {
            mockTempoMapState = { changes: [{ id: 'tc-0', beat: 0, tempo: 90, curve: 'instant' }] };
            mockTransportState = { ...baseTransportState, tempo: 120, playheadPosition: 6, isPlaying: false };

            const { result } = renderHook(() => useTempoEditorState());

            expect(mockResolveTempoFieldState).toHaveBeenCalledWith({
                changes: mockTempoMapState.changes,
                beat: 6,
                defaultTempo: 120,
                hasTransportState: true,
            });
            expect(result.current.tempoField.tempo).toBe(RESOLVED_TEMPO_SENTINEL);
            expect(result.current.tempoField.governedByMap).toBe(true);
        });

        it('passes the empty map through so the resolver can report the base tempo', () => {
            mockTempoMapState = { changes: [] };
            mockTransportState = { ...baseTransportState, tempo: 120, playheadPosition: 0 };

            renderHook(() => useTempoEditorState());

            expect(mockResolveTempoFieldState).toHaveBeenCalledWith({
                changes: [],
                beat: 0,
                defaultTempo: 120,
                hasTransportState: true,
            });
        });

        it('tells the resolver the transport store has not hydrated instead of passing off the defaults', () => {
            // `useTransportState` substitutes `defaultTransportState`, so the
            // transport object still looks usable here. Without a null-aware
            // subscription the field renders editable at 120 and a drag reaches
            // `getTempoWriteTarget`, resolves `null`, and vanishes silently.
            mockTransportState = null;

            renderHook(() => useTempoEditorState());

            expect(mockResolveTempoFieldState).toHaveBeenCalledWith(
                expect.objectContaining({ hasTransportState: false })
            );
        });
    });

    describe('live playhead during playback', () => {
        // 120 BPM from bar 1, 160 BPM from bar 9 (beat 32 at 4/4). Two positions
        // on the same map that the resolver answers differently, so a readout
        // taken from the store playhead and one taken from the live ref cannot be
        // confused for each other.
        const BEAT_AT_BAR_9 = 32;
        const bandedMap = [
            { id: 'tc-bar1', beat: 0, tempo: 120, curve: 'instant' as const },
            { id: 'tc-bar9', beat: BEAT_AT_BAR_9, tempo: 160, curve: 'instant' as const },
        ];

        const bandedResolver = (input: ResolveTempoFieldStateInput): TempoFieldState => {
            const inSecondBand = input.beat >= BEAT_AT_BAR_9;
            return {
                tempo: inSecondBand ? 160 : 120,
                governedByMap: true,
                editable: input.hasTransportState,
                lockReason: input.hasTransportState ? null : 'no-transport-state',
                tempoChangeId: inSecondBand ? 'tc-bar9' : 'tc-bar1',
                minTempo: 20,
                maxTempo: 999,
            };
        };

        beforeEach(() => {
            mockTempoMapState = { changes: bandedMap };
            mockResolveImplementation = bandedResolver;
        });

        it('reads out the tempo sounding now, not the one at the beat playback started from', () => {
            // Play from bar 1 to bar 12: the store playhead still holds bar 1
            // (it is written only on start/pause/stop/seek) while the scheduler
            // has advanced the ref past bar 9.
            mockTransportState = { ...baseTransportState, tempo: 100, playheadPosition: 0, isPlaying: true };
            mockPlayheadPositionRef.current = 44;

            const { result } = renderHook(() => useTempoEditorState());

            expect(result.current.tempoField.tempo).toBe(160);
            expect(result.current.tempoField.tempoChangeId).toBe('tc-bar9');
        });

        it('stays editable while the transport runs, since the write path resolves the same live beat', () => {
            mockTransportState = { ...baseTransportState, tempo: 100, playheadPosition: 0, isPlaying: true };
            mockPlayheadPositionRef.current = 44;

            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setTempoValue(150);
            });

            expect(result.current.tempoField.editable).toBe(true);
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setTempo',
                payload: { bpm: 150, tempoChangeId: 'tc-bar9' },
            });
        });

        it('follows the ref across a tempo event mid-playback rather than freezing on the first reading', () => {
            const frames: FrameRequestCallback[] = [];
            vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
                frames.push(callback);
                return frames.length;
            });
            vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);

            mockTransportState = { ...baseTransportState, tempo: 100, playheadPosition: 0, isPlaying: true };
            mockPlayheadPositionRef.current = 4;

            const { result } = renderHook(() => useTempoEditorState());
            expect(result.current.tempoField.tempo).toBe(120);

            mockPlayheadPositionRef.current = 40;
            act(() => {
                frames.shift()?.(0);
            });

            expect(result.current.tempoField.tempo).toBe(160);
            expect(result.current.tempoField.tempoChangeId).toBe('tc-bar9');
        });

        it('ignores the live ref when stopped, so a seek is what moves the readout', () => {
            mockTransportState = { ...baseTransportState, tempo: 100, playheadPosition: 0, isPlaying: false };
            mockPlayheadPositionRef.current = 44;

            const { result } = renderHook(() => useTempoEditorState());

            expect(result.current.tempoField.tempo).toBe(120);
            expect(result.current.tempoField.tempoChangeId).toBe('tc-bar1');
        });
    });

    describe('tempo writes', () => {
        it('pins the write to the event the readout came from rather than re-resolving it later', () => {
            // Without the id on the payload, `setTempo` resolves its target again
            // at execute time — which under `commitMode="release"` is seconds
            // after the drag started. A seek, a collaborator, or an AI
            // `seekPlayhead` in between lands the value on a different event.
            mockTempoFieldState = { ...editableFieldState, tempoChangeId: 'tc-displayed' };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setTempoValue(133);
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setTempo',
                payload: { bpm: 133, tempoChangeId: 'tc-displayed' },
            });
        });

        it('names no event when the base tempo governs, where there is none to name', () => {
            mockTempoFieldState = {
                ...editableFieldState,
                governedByMap: false,
                tempoChangeId: null,
                maxTempo: 300,
            };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setTempoValue(133);
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({ type: 'setTempo', payload: { bpm: 133 } });
        });

        it('drops the write when the field is locked instead of writing the wrong event', () => {
            mockTempoFieldState = { ...editableFieldState, editable: false, lockReason: 'no-transport-state' };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setTempoValue(133);
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('offers no double-click reset while a tempo map governs', () => {
            const { result } = renderHook(() => useTempoEditorState());

            expect(result.current.resetTempoValue).toBeNull();
        });

        it('resets to the default base tempo through executeUserAppAction when no map governs', () => {
            mockTempoFieldState = {
                ...editableFieldState,
                governedByMap: false,
                tempoChangeId: null,
                maxTempo: 300,
            };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.resetTempoValue?.();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({ type: 'setTempo', payload: { bpm: 120 } });
        });
    });

    describe('time signature editing', () => {
        it('seeds the edit fields from the live transport signature on start', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });

            expect(result.current.timeSignatureControl.editingTimeSig).toBe(true);
            expect(result.current.timeSignatureControl.numValue).toBe('3');
            expect(result.current.timeSignatureControl.denValue).toBe('8');
        });

        it('commits the parsed numerator/denominator and closes the editor', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.setNumValue('7');
                result.current.timeSignatureControl.setDenValue('16');
            });
            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setTimeSignature',
                payload: { numerator: 7, denominator: 16 },
            });
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
        });

        it('cancels without touching the transport', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.cancelTimeSigEdit();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
        });

        it.each([
            ['an empty numerator field', '', '4'],
            ['non-numeric numerator text', 'nope', '4'],
            ['a fractional numerator', '6.5', '4'],
            ['a numerator with trailing text', '6abc', '4'],
            ['an out-of-range numerator', '99', '4'],
            ['an invalid denominator', '4', '3'],
        ])('rejects %s without dispatching or closing the editor', (_label, num, den) => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.setNumValue(num);
                result.current.timeSignatureControl.setDenValue(den);
            });
            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(true);
        });

        it('resolves the active 6/8 meter at a stopped playhead inside a meter event', () => {
            mockTransportState = {
                ...baseTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 153,
                isPlaying: false,
            };
            mockTimeSignatureMapState = {
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
                ],
            };

            const { result } = renderHook(() => useTempoEditorState());

            expect(result.current.timeSignatureControl.timeSignatureField).toEqual({
                numerator: 6,
                denominator: 8,
                baseNumerator: 4,
                baseDenominator: 4,
                changeBeat: 148,
                editTarget: 'event',
                isMidBarEvent: false,
                differsFromBase: true,
                hasBeatZeroOverride: true,
            });
        });

        it('tracks live rAF playhead crossings across meter boundaries during playback', () => {
            const frames: FrameRequestCallback[] = [];
            vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
                frames.push(callback);
                return frames.length;
            });
            vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);

            mockTransportState = {
                ...baseTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 0,
                isPlaying: true,
            };
            mockTimeSignatureMapState = {
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
                ],
            };
            mockPlayheadPositionRef.current = 140;

            const { result } = renderHook(() => useTempoEditorState());
            expect(result.current.timeSignatureControl.timeSignatureField.numerator).toBe(4);
            expect(result.current.timeSignatureControl.timeSignatureField.denominator).toBe(4);

            mockPlayheadPositionRef.current = 148;
            act(() => {
                frames.shift()?.(0);
            });
            expect(result.current.timeSignatureControl.timeSignatureField.numerator).toBe(6);
            expect(result.current.timeSignatureControl.timeSignatureField.denominator).toBe(8);
            expect(result.current.timeSignatureControl.timeSignatureField.changeBeat).toBe(148);

            mockPlayheadPositionRef.current = 160;
            act(() => {
                frames.shift()?.(0);
            });
            expect(result.current.timeSignatureControl.timeSignatureField.numerator).toBe(4);
            expect(result.current.timeSignatureControl.timeSignatureField.denominator).toBe(4);
            expect(result.current.timeSignatureControl.timeSignatureField.changeBeat).toBe(160);
        });

        it('pins the meter edit target at open time even if playback crosses a boundary before commit', () => {
            const frames: FrameRequestCallback[] = [];
            vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
                frames.push(callback);
                return frames.length;
            });
            vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined);

            mockTransportState = {
                ...baseTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 0,
                isPlaying: true,
            };
            mockTimeSignatureMapState = {
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
                ],
            };
            mockPlayheadPositionRef.current = 152;

            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            expect(result.current.timeSignatureControl.numValue).toBe('6');
            expect(result.current.timeSignatureControl.denValue).toBe('8');
            expect(result.current.timeSignatureControl.timeSigEditTarget).toEqual({
                kind: 'event',
                beat: 148,
                initialNumerator: 6,
                initialDenominator: 8,
                baseNumerator: 4,
                baseDenominator: 4,
            });

            mockPlayheadPositionRef.current = 164;
            act(() => {
                frames.shift()?.(0);
            });
            act(() => {
                result.current.timeSignatureControl.setNumValue('5');
            });
            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'addTimeSignatureChange',
                payload: { beat: 148, numerator: 5, denominator: 8 },
            });
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
        });

        it('closes without dispatching when committing an unchanged time signature', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
        });

        it('closes without dispatching when committing an unchanged meter event', () => {
            mockTransportState = {
                ...baseTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 152,
                isPlaying: false,
            };
            mockTimeSignatureMapState = {
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                ],
            };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
        });

        it('refuses startTimeSigEdit and commitTimeSig when transport state has not loaded', () => {
            mockTransportState = null;
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('refuses commitTimeSig when transport state becomes unavailable mid-edit', () => {
            const { result, rerender } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            act(() => {
                result.current.timeSignatureControl.setNumValue('5');
                result.current.timeSignatureControl.setDenValue('8');
            });

            mockTransportState = null;
            rerender();

            act(() => {
                result.current.timeSignatureControl.commitTimeSig();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(true);
        });

        it('refuses startTimeSigEdit on a mid-bar meter event', () => {
            mockTransportState = {
                ...baseTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
                playheadPosition: 5,
                isPlaying: false,
            };
            mockTimeSignatureMapState = {
                changes: [
                    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                    { id: 'ts-5', beat: 5, numerator: 3, denominator: 4 },
                ],
            };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });

            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
        });

        it('clears timeSigEditTarget when cancelling', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.timeSignatureControl.startTimeSigEdit();
            });
            expect(result.current.timeSignatureControl.timeSigEditTarget).not.toBeNull();

            act(() => {
                result.current.timeSignatureControl.cancelTimeSigEdit();
            });
            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
        });
    });

    describe('adding a tempo change', () => {
        it.each([
            ['negative beat', '-1', '120'],
            ['non-numeric beat', 'nope', '120'],
            ['tempo below the 20bpm floor', '4', '19'],
            ['tempo above the 999bpm ceiling', '4', '1000'],
        ])('rejects %s without calling addTempoChange', (_label, beat, tempo) => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setNewBeat(beat);
                result.current.setNewTempo(tempo);
            });
            act(() => {
                result.current.handleAddTempoChange();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.newBeat).toBe(beat);
        });

        it('accepts a boundary-valid change and advances newBeat by 4', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setNewBeat('8');
                result.current.setNewTempo('20');
                result.current.setNewCurve('linear');
            });
            act(() => {
                result.current.handleAddTempoChange();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'editTempoMap',
                payload: { edit: { type: 'add', beat: 8, tempo: 20, curve: 'linear' } },
            });
            expect(result.current.newBeat).toBe('12');
        });
    });

    describe('editing an existing tempo change', () => {
        const change = { id: 'tc-1', beat: 4, tempo: 140, curve: 'instant' as const };

        it('seeds the edit fields for the selected change', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.startEditChange(change);
            });

            expect(result.current.editingChangeId).toBe('tc-1');
            expect(result.current.editingChangeTempo).toBe('140');
        });

        it('commits a valid bpm and clears the editing id', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.startEditChange(change);
            });
            act(() => {
                result.current.setEditingChangeTempo('200');
            });
            act(() => {
                result.current.commitEditChange();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'editTempoMap',
                payload: { edit: { type: 'update', id: 'tc-1', tempo: 200 } },
            });
            expect(result.current.editingChangeId).toBeNull();
        });

        it('discards an out-of-range bpm but still clears the editing id', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.startEditChange(change);
            });
            act(() => {
                result.current.setEditingChangeTempo('1000');
            });
            act(() => {
                result.current.commitEditChange();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.editingChangeId).toBeNull();
        });

        it('is a no-op when nothing is being edited', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.commitEditChange();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('cancels without committing', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.startEditChange(change);
            });
            act(() => {
                result.current.cancelEditChange();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
            expect(result.current.editingChangeId).toBeNull();
        });

        it('dispatches removeChange through a tempo-map Command action', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.removeChange('tc-1');
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'editTempoMap',
                payload: { edit: { type: 'remove', id: 'tc-1' } },
            });
        });
    });

    describe('tap tempo', () => {
        // `performance.now()` is driven by a mutable cursor so unrelated
        // calls (React scheduling, RTL internals) can't desync a fragile
        // once-queue — only the value at the moment `handleTapTempo` runs
        // matters.
        let currentNow = 0;

        beforeEach(() => {
            currentNow = 0;
            vi.spyOn(performance, 'now').mockImplementation(() => currentNow);
        });

        it('waits for a second tap before computing a bpm', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.handleTapTempo();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('derives bpm from the average interval between recent taps', () => {
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 500;
            act(() => {
                result.current.handleTapTempo();
            });

            // 500ms interval → 60000 / 500 = 120bpm, landing on the same event the
            // field is reading out.
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setTempo',
                payload: { bpm: 120, tempoChangeId: 'tc-resolved' },
            });
        });

        it('taps a tempo onto the event governing the live playhead while the transport runs', () => {
            // Tap tempo means "the music is at this BPM", so the state it is most
            // for is tapping along to a running transport. It used to early-return
            // there against a `playback` lock, silently.
            mockTransportState = { ...baseTransportState, isPlaying: true, playheadPosition: 0 };
            mockPlayheadPositionRef.current = 44;
            mockTempoFieldState = { ...editableFieldState, tempoChangeId: 'tc-live' };
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 500;
            act(() => {
                result.current.handleTapTempo();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setTempo',
                payload: { bpm: 120, tempoChangeId: 'tc-live' },
            });
        });

        it('does not tap a tempo into a locked field', () => {
            mockTempoFieldState = { ...editableFieldState, editable: false, lockReason: 'tempo-ramp' };
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 500;
            act(() => {
                result.current.handleTapTempo();
            });

            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('ignores a tap pair too fast to be a plausible tempo', () => {
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 50;
            act(() => {
                result.current.handleTapTempo();
            });

            // 50ms interval → 1200bpm, above the 300bpm ceiling.
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        it('drops stale taps outside the 4s window instead of averaging across them', () => {
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 5000;
            act(() => {
                result.current.handleTapTempo();
            });

            // The first tap ages out of the 4s window, leaving only one
            // recent tap — too few to derive a bpm from.
            expect(mockExecuteAppAction).not.toHaveBeenCalled();
        });

        // Every tempo-map edit resets what the user is timing against, so each
        // edit path must clear the tap train: a post-edit tap averaged with
        // pre-edit taps lands between two tempi neither gesture asked for.
        type EditorHook = { current: TempoEditorState };
        const mapEdits: Array<[string, (hook: EditorHook) => void]> = [
            [
                'adding a tempo change',
                (hook) => {
                    act(() => {
                        hook.current.handleAddTempoChange();
                    });
                },
            ],
            [
                'committing a tempo change edit',
                (hook) => {
                    // Separate acts, like the commit tests above: the commit reads
                    // `editingChangeId` from the last committed render.
                    act(() => {
                        hook.current.startEditChange({ id: 'tc-1', beat: 4, tempo: 140, curve: 'instant' });
                    });
                    act(() => {
                        hook.current.setEditingChangeTempo('200');
                    });
                    act(() => {
                        hook.current.commitEditChange();
                    });
                },
            ],
            [
                'removing a tempo change',
                (hook) => {
                    act(() => {
                        hook.current.removeChange('tc-1');
                    });
                },
            ],
        ];

        it.each(mapEdits)('clears the tap train when %s happens between taps', (_label, edit) => {
            const { result } = renderHook(() => useTempoEditorState());

            currentNow = 0;
            act(() => {
                result.current.handleTapTempo();
            });
            currentNow = 500;
            act(() => {
                result.current.handleTapTempo();
            });
            // The pair derives 120bpm; that write is the train's only effect.
            expect(setTempoActionCallCount()).toBe(1);

            edit(result);

            // A tap inside the 4s window after the edit: with the train cleared
            // it is a first tap again and derives nothing. Pre-fix it averaged
            // with the pre-edit taps and wrote a second bpm.
            currentNow = 1000;
            act(() => {
                result.current.handleTapTempo();
            });
            expect(setTempoActionCallCount()).toBe(1);
        });
    });

    describe('opening the tempo map panel', () => {
        it('seeds the new-change beat from the stopped playhead instead of leaving it at 0', () => {
            // Inserting a change *at the playhead* is the escape route from the
            // ramp lock. Seeding '0' made the user transcribe a beat number off
            // the ruler to use it.
            mockTransportState = { ...baseTransportState, playheadPosition: 12, isPlaying: false };
            const { result } = renderHook(() => useTempoEditorState());

            expect(result.current.newBeat).toBe('0');

            act(() => {
                result.current.setMapOpen(true);
            });

            expect(result.current.newBeat).toBe('12');
        });

        it('seeds from the live playhead while the transport runs, not the beat playback started at', () => {
            mockTransportState = { ...baseTransportState, playheadPosition: 0, isPlaying: true };
            mockPlayheadPositionRef.current = 44.5;
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setMapOpen(true);
            });

            expect(result.current.newBeat).toBe('44.5');
        });

        it('recomputes and vertically clamps the panel position on resize', () => {
            const originalInnerHeight = window.innerHeight;
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });
            const { result } = renderHook(() => useTempoEditorState());
            const trigger = document.createElement('button');
            const panel = document.createElement('div');
            trigger.getBoundingClientRect = () => DOMRect.fromRect({ x: 40, y: 250, width: 40, height: 30 });
            panel.getBoundingClientRect = () => DOMRect.fromRect({ width: 352, height: 100 });
            result.current.mapTriggerRef.current = trigger;
            result.current.mapPanelRef.current = panel;

            act(() => {
                result.current.setMapOpen(true);
            });

            expect(result.current.mapPanelPosition.top).toBe(188);

            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 240 });
            act(() => {
                window.dispatchEvent(new Event('resize'));
            });

            expect(result.current.mapPanelPosition.top).toBe(128);
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
        });

        it('leaves the seeded beat alone when the panel closes', () => {
            mockTransportState = { ...baseTransportState, playheadPosition: 12, isPlaying: false };
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setMapOpen(true);
            });
            act(() => {
                result.current.setNewBeat('20');
            });
            act(() => {
                result.current.setMapOpen(false);
            });

            expect(result.current.newBeat).toBe('20');
            expect(result.current.mapOpen).toBe(false);
        });
    });

    describe('tempo map panel Escape', () => {
        it('cancels an inline tempo edit before a second Escape closes the map', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setMapOpen(true);
                result.current.startEditChange({ id: 'tc-1', beat: 4, tempo: 140, curve: 'instant' });
            });

            const cancelEscape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
            act(() => {
                window.dispatchEvent(cancelEscape);
            });

            expect(result.current.editingChangeId).toBeNull();
            expect(result.current.mapOpen).toBe(true);
            expect(cancelEscape.defaultPrevented).toBe(true);

            const closeEscape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
            act(() => {
                window.dispatchEvent(closeEscape);
            });

            expect(result.current.mapOpen).toBe(false);
            expect(closeEscape.defaultPrevented).toBe(true);
        });

        it('cancels a time-signature edit before closing the map', () => {
            const { result } = renderHook(() => useTempoEditorState());

            act(() => {
                result.current.setMapOpen(true);
                result.current.timeSignatureControl.startTimeSigEdit();
            });

            const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
            act(() => {
                window.dispatchEvent(escape);
            });

            expect(result.current.timeSignatureControl.editingTimeSig).toBe(false);
            expect(result.current.timeSignatureControl.timeSigEditTarget).toBeNull();
            expect(result.current.mapOpen).toBe(true);
            expect(escape.defaultPrevented).toBe(true);
        });

        it('closes only the map and restores focus to its trigger', () => {
            const { result } = renderHook(() => useTempoEditorState());
            const trigger = document.createElement('button');
            const panel = document.createElement('div');
            document.body.append(trigger, panel);
            result.current.mapTriggerRef.current = trigger;
            result.current.mapPanelRef.current = panel;
            const parentDismiss = vi.fn();
            window.addEventListener('keydown', parentDismiss);

            act(() => {
                result.current.setMapOpen(true);
            });
            const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            act(() => {
                panel.dispatchEvent(escape);
            });

            expect(result.current.mapOpen).toBe(false);
            expect(trigger).toHaveFocus();
            expect(escape.defaultPrevented).toBe(true);
            expect(parentDismiss).not.toHaveBeenCalled();
            window.removeEventListener('keydown', parentDismiss);
            trigger.remove();
            panel.remove();
        });
    });

    describe('tempo map panel click-outside', () => {
        it('closes the panel when a mousedown lands outside it', () => {
            const { result } = renderHook(() => useTempoEditorState());
            const panel = document.createElement('div');
            const outside = document.createElement('div');
            document.body.append(panel, outside);
            result.current.mapPanelRef.current = panel;

            act(() => {
                result.current.setMapOpen(true);
            });
            act(() => {
                outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            });

            expect(result.current.mapOpen).toBe(false);
            panel.remove();
            outside.remove();
        });

        it('leaves the panel open when the mousedown lands inside it', () => {
            const { result } = renderHook(() => useTempoEditorState());
            const panel = document.createElement('div');
            document.body.append(panel);
            result.current.mapPanelRef.current = panel;

            act(() => {
                result.current.setMapOpen(true);
            });
            act(() => {
                panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            });

            expect(result.current.mapOpen).toBe(true);
            panel.remove();
        });
    });
});
