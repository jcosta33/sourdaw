import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTrack } from '../../../models/Track';
import { handleDisableTrack } from '../disableTrack';
import { handleRestoreMidiOutput } from '../restoreMidiOutput';
import { handleRestoreTrackDisabled } from '../restoreTrackDisabled';
import { handleRestoreTrackInput } from '../restoreTrackInput';

type TrackFixture = {
    readonly id: string;
    readonly kind?: string;
    readonly disabled?: boolean;
    readonly sends?: readonly { readonly busId: string; readonly level: number; readonly preFader: boolean }[];
    readonly midiOutputTrackId?: string | null;
    readonly inputId?: string | null;
};

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => { tracks: TrackFixture[] } | null>(),
    disableTrack: vi.fn(),
    updateTrack: vi.fn<(trackId: string, updater: (track: TrackFixture) => TrackFixture) => void>(),
    setTrackInput: vi.fn<() => boolean>(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/toggleTrackState/disableTrack', () => ({
    disableTrack: mocks.disableTrack,
}));

vi.mock('../../../useCases/updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

vi.mock('../../../useCases/setTrackInput', () => ({
    setTrackInput: mocks.setTrackInput,
}));

function withTrack(track: TrackFixture): void {
    mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });
}

function makeRestoreTrackAction(
    trackId: string,
    overrides: { midiOutputTrackId?: string | null; inputId?: string | null }
) {
    const track = {
        ...createTrack({ id: trackId, name: 'Track 1', kind: 'midi' }),
        ...overrides,
    };
    return {
        type: 'restoreTrack' as const,
        payload: {
            trackId,
            trackSnapshot: track,
            trackName: track.name,
            trackKind: track.kind,
            trackGain: track.gain,
            trackParentId: track.parentId,
            trackIndex: 0,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        },
    };
}

/**
 * The three guarded restores `disableTrack`, `setMidiOutput`/`clearMidiOutput` and
 * `setTrackInput` unwind through. None is `undoable`, so the registry's coverage floor
 * cannot see them; they are reached only by `undo()` and `redo()` dispatching them with
 * `skipUndo`, which is why each one has to refuse rather than overwrite when the live
 * value has moved on since the entry was filed.
 */
describe('guarded track restores', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe('restoreTrackDisabled', () => {
        it('writes the replacement when the live value is the expected one', () => {
            withTrack({ id: 't1', disabled: true });

            expect(
                handleRestoreTrackDisabled.execute({
                    type: 'restoreTrackDisabled',
                    payload: { trackId: 't1', expected: true, replacement: false },
                })
            ).toEqual({ status: 'written' });
            expect(mocks.disableTrack).toHaveBeenCalledWith('t1', false);
        });

        it('refuses without writing when the track was disabled again after the entry was filed', () => {
            withTrack({ id: 't1', disabled: true });

            expect(
                handleRestoreTrackDisabled.execute({
                    type: 'restoreTrackDisabled',
                    payload: { trackId: 't1', expected: false, replacement: true },
                })
            ).toEqual({ status: 'conflict' });
            expect(mocks.disableTrack).not.toHaveBeenCalled();
        });

        it('refuses when the track is gone rather than treating its absence as a match', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            expect(
                handleRestoreTrackDisabled.execute({
                    type: 'restoreTrackDisabled',
                    payload: { trackId: 't1', expected: false, replacement: true },
                })
            ).toEqual({ status: 'conflict' });
        });

        it('reports no-write, and is a noop, only when the live value already matches both expected and replacement', () => {
            withTrack({ id: 't1', disabled: false });
            const noopAction = {
                type: 'restoreTrackDisabled',
                payload: { trackId: 't1', expected: false, replacement: false },
            } as const;
            const divergedAction = {
                type: 'restoreTrackDisabled',
                payload: { trackId: 't1', expected: true, replacement: false },
            } as const;

            expect(handleRestoreTrackDisabled.execute(noopAction)).toEqual({
                status: 'no-write',
            });
            expect(handleRestoreTrackDisabled.isNoop?.(noopAction)).toBe(true);
            expect(handleRestoreTrackDisabled.isNoop?.(divergedAction)).toBe(false);
            expect(mocks.disableTrack).not.toHaveBeenCalled();
        });

        it('validates expected state and refuses diverged or missing tracks with their reason', () => {
            withTrack({ id: 't1', disabled: true });
            const matching = {
                type: 'restoreTrackDisabled',
                payload: { trackId: 't1', expected: true, replacement: false },
            } as const;
            const diverged = {
                type: 'restoreTrackDisabled',
                payload: { trackId: 't1', expected: false, replacement: true },
            } as const;

            expect(handleRestoreTrackDisabled.validate?.(matching, { actions: [matching], actionIndex: 0 })).toBe(true);
            expect(
                handleRestoreTrackDisabled.validationRefusalReason?.(matching, { actions: [matching], actionIndex: 0 })
            ).toBeNull();

            expect(handleRestoreTrackDisabled.validate?.(diverged, { actions: [diverged], actionIndex: 0 })).toBe(
                false
            );
            expect(
                handleRestoreTrackDisabled.validationRefusalReason?.(diverged, { actions: [diverged], actionIndex: 0 })
            ).toBe('Track "t1" was enabled or disabled after the edit this restores');

            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            expect(handleRestoreTrackDisabled.validate?.(matching, { actions: [matching], actionIndex: 0 })).toBe(
                false
            );
            expect(
                handleRestoreTrackDisabled.validationRefusalReason?.(matching, { actions: [matching], actionIndex: 0 })
            ).toBe('Track "t1" does not exist');
        });

        it('is not itself undoable and declares canReportConflict', () => {
            expect(handleRestoreTrackDisabled.undoable).toBe(false);
            expect(handleRestoreTrackDisabled.canReportConflict).toBe(true);
        });

        describe('as the compensation of a disableTrack inside an atomic batch', () => {
            function describeDisable() {
                withTrack({ id: 't1', disabled: false });
                const forward = { type: 'disableTrack', payload: { trackId: 't1', disabled: true } } as const;
                return handleDisableTrack.describe(forward, { actions: [forward], actionIndex: 0 });
            }

            it('certifies reapplication after divergence for the guarded inverse the disable describes', () => {
                const { inverseAction } = describeDisable();

                expect(inverseAction).toEqual({
                    type: 'restoreTrackDisabled',
                    payload: { trackId: 't1', expected: true, replacement: false },
                });
                if (inverseAction?.type !== 'restoreTrackDisabled') {
                    throw new Error('disableTrack described no restoreTrackDisabled inverse');
                }
                expect(
                    handleRestoreTrackDisabled.canReapplyAfterDivergence?.(inverseAction, {
                        actions: [inverseAction],
                        actionIndex: 0,
                    })
                ).toBe(true);
            });

            it('certifies the guarded redo too, and does so without reading the live track', () => {
                const { redoAction } = describeDisable();
                if (redoAction?.type !== 'restoreTrackDisabled') {
                    throw new Error('disableTrack described no restoreTrackDisabled redo');
                }
                mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

                expect(
                    handleRestoreTrackDisabled.canReapplyAfterDivergence?.(redoAction, {
                        actions: [redoAction],
                        actionIndex: 0,
                    })
                ).toBe(true);
            });

            it('satisfies every check the atomic batch makes of a compensation handler', () => {
                const { inverseAction } = describeDisable();
                if (inverseAction?.type !== 'restoreTrackDisabled') {
                    throw new Error('disableTrack described no restoreTrackDisabled inverse');
                }
                const compensation = [inverseAction];

                expect(handleRestoreTrackDisabled.validate).toBeTypeOf('function');
                expect(handleRestoreTrackDisabled.batchRestriction).not.toBe('missing-validation');
                expect(
                    handleRestoreTrackDisabled.canReapplyAfterDivergence?.(inverseAction, {
                        actions: compensation,
                        actionIndex: compensation.length - 1,
                    })
                ).toBe(true);
            });
        });
    });

    describe('restoreMidiOutput', () => {
        it('writes the replacement routing when the live routing is the expected one', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 't1', kind: 'midi', midiOutputTrackId: null },
                    { id: 't2', kind: 'midi', midiOutputTrackId: null },
                ],
            });

            expect(
                handleRestoreMidiOutput.execute({
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: null, replacement: 't2' },
                })
            ).toEqual({ status: 'written' });

            const [trackId, updater] = mocks.updateTrack.mock.calls[0] ?? [];
            expect(trackId).toBe('t1');
            expect(updater?.({ id: 't1', kind: 'midi', midiOutputTrackId: null })).toEqual({
                id: 't1',
                kind: 'midi',
                midiOutputTrackId: 't2',
            });
        });

        it('refuses without writing when the routing was repointed after the entry was filed', () => {
            withTrack({ id: 't1', kind: 'midi', midiOutputTrackId: 't3' });

            expect(
                handleRestoreMidiOutput.execute({
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: null, replacement: 't2' },
                })
            ).toEqual({ status: 'conflict' });
            expect(mocks.updateTrack).not.toHaveBeenCalled();
        });

        it('refuses when the replacement destination is missing or would create a routing cycle', () => {
            withTrack({ id: 't1', kind: 'midi', midiOutputTrackId: null });

            expect(
                handleRestoreMidiOutput.execute({
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: null, replacement: 'missing' },
                })
            ).toEqual({
                status: 'conflict',
                reason: 'Destination track "missing" was not found',
            });

            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 't1', kind: 'midi', midiOutputTrackId: null },
                    { id: 't2', kind: 'midi', midiOutputTrackId: 't1' },
                ],
            });

            expect(
                handleRestoreMidiOutput.execute({
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: null, replacement: 't2' },
                })
            ).toEqual({
                status: 'conflict',
                reason: 'Routing MIDI from "t1" to "t2" would create a routing cycle',
            });
            expect(mocks.updateTrack).not.toHaveBeenCalled();
        });

        it('refuses when the track is gone rather than treating its absence as a match', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
            const action = {
                type: 'restoreMidiOutput' as const,
                payload: { trackId: 't1', expected: null, replacement: 't2' },
            };
            const context = { actions: [action], actionIndex: 0 };

            expect(handleRestoreMidiOutput.validate?.(action, context)).toBe(false);
            expect(handleRestoreMidiOutput.validationRefusalReason?.(action, context)).toBe('Track "t1" was not found');
            expect(handleRestoreMidiOutput.execute(action)).toEqual({ status: 'conflict' });
            expect(mocks.updateTrack).not.toHaveBeenCalled();
        });

        it('refuses invalid replacement routes in validation with the route-law reason', () => {
            const cases: { tracks: TrackFixture[]; replacement: string; reason: string }[] = [
                {
                    tracks: [{ id: 't1', kind: 'midi', midiOutputTrackId: null }],
                    replacement: 'missing',
                    reason: 'Destination track "missing" was not found',
                },
                {
                    tracks: [
                        { id: 't1', kind: 'midi', midiOutputTrackId: null },
                        { id: 'audio-1', kind: 'audio', midiOutputTrackId: null },
                    ],
                    replacement: 'audio-1',
                    reason: 'Destination track "audio-1" cannot receive MIDI',
                },
                {
                    tracks: [{ id: 't1', kind: 'midi', midiOutputTrackId: null }],
                    replacement: 't1',
                    reason: 'A track cannot route MIDI output to itself',
                },
                {
                    tracks: [
                        { id: 't1', kind: 'midi', midiOutputTrackId: null },
                        { id: 't2', kind: 'midi', midiOutputTrackId: 't1' },
                    ],
                    replacement: 't2',
                    reason: 'Routing MIDI from "t1" to "t2" would create a routing cycle',
                },
            ];

            for (const testCase of cases) {
                mocks.getTrackStoreState.mockReturnValue({ tracks: testCase.tracks });
                const action = {
                    type: 'restoreMidiOutput' as const,
                    payload: { trackId: 't1', expected: null, replacement: testCase.replacement },
                };
                const context = { actions: [action], actionIndex: 0 };
                expect(handleRestoreMidiOutput.validate?.(action, context)).toBe(false);
                expect(handleRestoreMidiOutput.validationRefusalReason?.(action, context)).toBe(testCase.reason);
            }
        });

        it('refuses validation and execution for a non-MIDI source', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 'audio-1', kind: 'audio', midiOutputTrackId: null },
                    { id: 't2', kind: 'midi', midiOutputTrackId: null },
                ],
            });
            const reason = 'Track "audio-1" cannot send MIDI';

            for (const replacement of [null, 't2']) {
                const action = {
                    type: 'restoreMidiOutput' as const,
                    payload: { trackId: 'audio-1', expected: null, replacement },
                };
                const context = { actions: [action], actionIndex: 0 };
                expect(handleRestoreMidiOutput.validate?.(action, context)).toBe(false);
                expect(handleRestoreMidiOutput.validationRefusalReason?.(action, context)).toBe(reason);
                expect(handleRestoreMidiOutput.execute(action)).toEqual({ status: 'conflict', reason });
            }
            expect(mocks.updateTrack).not.toHaveBeenCalled();
        });

        it('reports no-write, and is a noop, only when live routing matches both expected and replacement', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 't1', kind: 'midi', midiOutputTrackId: 't2' },
                    { id: 't2', kind: 'midi', midiOutputTrackId: null },
                ],
            });
            const matchingAction = {
                type: 'restoreMidiOutput',
                payload: { trackId: 't1', expected: 't2', replacement: 't2' },
            } as const;
            const divergedAction = {
                type: 'restoreMidiOutput',
                payload: { trackId: 't1', expected: 't3', replacement: 't2' },
            } as const;

            expect(handleRestoreMidiOutput.execute(matchingAction)).toEqual({
                status: 'no-write',
            });
            expect(handleRestoreMidiOutput.isNoop?.(matchingAction)).toBe(true);
            expect(handleRestoreMidiOutput.isNoop?.(divergedAction)).toBe(false);
            expect(
                handleRestoreMidiOutput.isNoop?.({
                    type: 'restoreMidiOutput',
                    payload: { trackId: 't1', expected: null, replacement: 't2' },
                })
            ).toBe(false);
            expect(mocks.updateTrack).not.toHaveBeenCalled();
        });

        it('validates expected MIDI output across sequential batch actions', () => {
            withTrack({ id: 't1', kind: 'midi', midiOutputTrackId: 't1-out' });
            const first = {
                type: 'setMidiOutput' as const,
                payload: { trackId: 't1', destinationTrackId: 't2' },
            };
            const second = {
                type: 'restoreMidiOutput' as const,
                payload: { trackId: 't1', expected: 't2', replacement: null },
            };

            expect(handleRestoreMidiOutput.canReapplyAfterDivergence?.(second)).toBe(true);
            expect(handleRestoreMidiOutput.validate?.(second, { actions: [first, second], actionIndex: 1 })).toBe(true);
            expect(
                handleRestoreMidiOutput.validationRefusalReason?.(second, { actions: [first, second], actionIndex: 1 })
            ).toBeNull();
            expect(handleRestoreMidiOutput.validate?.(second, { actions: [second], actionIndex: 0 })).toBe(false);
        });

        it('does not bleed a pre-removal MIDI output restore across removeTrack and restoreTrack', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [
                    { id: 't1', kind: 'midi', sends: [], midiOutputTrackId: 'a' },
                    { id: 'd', kind: 'midi', sends: [], midiOutputTrackId: null },
                ],
            });
            const preRemoval = {
                type: 'restoreMidiOutput' as const,
                payload: { trackId: 't1', expected: 'a', replacement: 'b' },
            };
            const remove = {
                type: 'removeTrack' as const,
                payload: { trackId: 't1' },
            };
            const restore = makeRestoreTrackAction('t1', { midiOutputTrackId: 'c' });
            const freshExpected = {
                type: 'restoreMidiOutput' as const,
                payload: { trackId: 't1', expected: 'c', replacement: 'd' },
            };
            const staleExpected = {
                type: 'restoreMidiOutput' as const,
                payload: { trackId: 't1', expected: 'b', replacement: 'd' },
            };

            expect(
                handleRestoreMidiOutput.validate?.(freshExpected, {
                    actions: [preRemoval, remove, restore, freshExpected],
                    actionIndex: 3,
                })
            ).toBe(true);
            expect(
                handleRestoreMidiOutput.validationRefusalReason?.(freshExpected, {
                    actions: [preRemoval, remove, restore, freshExpected],
                    actionIndex: 3,
                })
            ).toBeNull();
            expect(
                handleRestoreMidiOutput.validate?.(staleExpected, {
                    actions: [preRemoval, remove, restore, staleExpected],
                    actionIndex: 3,
                })
            ).toBe(false);
            expect(
                handleRestoreMidiOutput.validationRefusalReason?.(staleExpected, {
                    actions: [preRemoval, remove, restore, staleExpected],
                    actionIndex: 3,
                })
            ).toBe('MIDI output routing changed after the edit this restores');
        });

        it('is not itself undoable', () => {
            expect(handleRestoreMidiOutput.undoable).toBe(false);
        });
    });

    describe('restoreTrackInput', () => {
        it('writes the replacement input when the live input is the expected one', () => {
            withTrack({ id: 't1', inputId: 'in-1' });
            mocks.setTrackInput.mockReturnValue(true);

            expect(
                handleRestoreTrackInput.execute({
                    type: 'restoreTrackInput',
                    payload: { trackId: 't1', expected: 'in-1', replacement: 'in-2' },
                })
            ).toEqual({ status: 'written' });
            expect(mocks.setTrackInput).toHaveBeenCalledWith('t1', 'in-2');
        });

        it('refuses without writing when the input was changed after the entry was filed', () => {
            withTrack({ id: 't1', inputId: 'in-3' });

            expect(
                handleRestoreTrackInput.execute({
                    type: 'restoreTrackInput',
                    payload: { trackId: 't1', expected: 'in-1', replacement: 'in-2' },
                })
            ).toEqual({ status: 'conflict' });
            expect(mocks.setTrackInput).not.toHaveBeenCalled();
        });

        it('reports no-write when the track kind refuses the input rather than claiming a write', () => {
            // `setTrackInput` returns `false` for a track whose kind accepts no input. The
            // undo engine must not record that as a restored state it never restored.
            withTrack({ id: 't1', inputId: 'in-1' });
            mocks.setTrackInput.mockReturnValue(false);

            expect(
                handleRestoreTrackInput.execute({
                    type: 'restoreTrackInput',
                    payload: { trackId: 't1', expected: 'in-1', replacement: 'in-2' },
                })
            ).toEqual({ status: 'no-write' });
        });

        it('refuses when the track is gone rather than treating its absence as a match', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            expect(
                handleRestoreTrackInput.execute({
                    type: 'restoreTrackInput',
                    payload: { trackId: 't1', expected: 'in-1', replacement: 'in-2' },
                })
            ).toEqual({ status: 'conflict' });
            expect(mocks.setTrackInput).not.toHaveBeenCalled();
        });

        it('reports no-write, and is a noop, only when live input matches both expected and replacement', () => {
            withTrack({ id: 't1', inputId: 'in-2' });
            const noopAction = {
                type: 'restoreTrackInput',
                payload: { trackId: 't1', expected: 'in-2', replacement: 'in-2' },
            } as const;
            const divergedAction = {
                type: 'restoreTrackInput',
                payload: { trackId: 't1', expected: 'in-3', replacement: 'in-2' },
            } as const;

            expect(handleRestoreTrackInput.execute(noopAction)).toEqual({
                status: 'no-write',
            });
            expect(handleRestoreTrackInput.isNoop?.(noopAction)).toBe(true);
            expect(handleRestoreTrackInput.isNoop?.(divergedAction)).toBe(false);
            expect(mocks.setTrackInput).not.toHaveBeenCalled();
        });

        it('validates expected input across sequential batch actions', () => {
            withTrack({ id: 't1', inputId: 'in-1' });
            const first = {
                type: 'setTrackInput' as const,
                payload: { trackId: 't1', inputId: 'in-2' },
            };
            const second = {
                type: 'restoreTrackInput' as const,
                payload: { trackId: 't1', expected: 'in-2', replacement: 'in-1' },
            };

            expect(handleRestoreTrackInput.canReapplyAfterDivergence?.(second)).toBe(true);
            expect(handleRestoreTrackInput.validate?.(second, { actions: [first, second], actionIndex: 1 })).toBe(true);
            expect(handleRestoreTrackInput.validate?.(second, { actions: [second], actionIndex: 0 })).toBe(false);
        });

        it('does not bleed a pre-removal input restore across removeTrack and restoreTrack', () => {
            withTrack({ id: 't1', inputId: 'in-a' });
            const preRemoval = {
                type: 'restoreTrackInput' as const,
                payload: { trackId: 't1', expected: 'in-a', replacement: 'in-b' },
            };
            const remove = {
                type: 'removeTrack' as const,
                payload: { trackId: 't1' },
            };
            const restore = makeRestoreTrackAction('t1', { inputId: 'in-c' });
            const freshExpected = {
                type: 'restoreTrackInput' as const,
                payload: { trackId: 't1', expected: 'in-c', replacement: 'in-d' },
            };
            const staleExpected = {
                type: 'restoreTrackInput' as const,
                payload: { trackId: 't1', expected: 'in-b', replacement: 'in-d' },
            };

            expect(
                handleRestoreTrackInput.validate?.(freshExpected, {
                    actions: [preRemoval, remove, restore, freshExpected],
                    actionIndex: 3,
                })
            ).toBe(true);
            expect(
                handleRestoreTrackInput.validate?.(staleExpected, {
                    actions: [preRemoval, remove, restore, staleExpected],
                    actionIndex: 3,
                })
            ).toBe(false);
        });

        it('is not itself undoable', () => {
            expect(handleRestoreTrackInput.undoable).toBe(false);
        });
    });
});
