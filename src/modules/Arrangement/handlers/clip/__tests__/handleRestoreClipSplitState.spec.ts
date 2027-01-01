import { describe, it, expect, vi, beforeEach } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { type MidiClipDataActionSnapshot } from '#/modules/MIDI/events';
import { midiClipSplitStateMatches, restoreMidiClipSplitState } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

vi.mock('#/modules/MIDI/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
    return {
        adaptGrooveTemplateForConsumer: actual.adaptGrooveTemplateForConsumer,
        getNotesForClip: vi.fn(() => []),
        isExactMidiClipDataActionSnapshot: actual.isExactMidiClipDataActionSnapshot,
        decodeMidiClipDataSnapshots: actual.decodeMidiClipDataSnapshots,
        getGrooveTemplate: actual.getGrooveTemplate,
        getMidiStoreState: actual.getMidiStoreState,
        getScopedGrooveAssignment: actual.getScopedGrooveAssignment,
        getScopedGrooveConsumerId: actual.getScopedGrooveConsumerId,
        getStraightGrooveTemplateId: actual.getStraightGrooveTemplateId,
        projectDrumPreviewCandidateNotes: actual.projectDrumPreviewCandidateNotes,
        restoreGrooveAssignment: actual.restoreGrooveAssignment,
        midiClipSplitStateMatches: vi.fn(),
        restoreMidiClipSplitState: vi.fn(),
    };
});

vi.mock('../../../stores/clipSatelliteState', () => ({
    clipSatelliteEntriesMatchSnapshot: vi.fn(),
    writeClipSatelliteEntry: vi.fn(),
}));

vi.mock('../../../useCases/clip/applyClipAutomationLaneTransition', () => ({
    applyClipAutomationLaneTransition: vi.fn(),
}));

vi.mock('../../../useCases/clip/clipAutomationLaneTransitionMatchesStore', () => ({
    clipAutomationLaneTransitionMatchesStore: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/clipSplitStateRestorable', () => ({
    clipSplitStateRestorable: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/replaceClipSplitTrackState', () => ({
    replaceClipSplitTrackState: vi.fn(),
}));

vi.mock('../../../useCases/comping/removeTakesForClips', () => ({
    removeTakesForClips: vi.fn(),
}));

vi.mock('../../../useCases/comping/planTakeRetirement', () => ({
    planTakeRetirement: vi.fn(),
}));

vi.mock('../../../useCases/comping/restoreTakeReKeyTransitions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../useCases/comping/restoreTakeReKeyTransitions')>();
    return { ...actual, restoreTakeReKeyTransitions: vi.fn(actual.restoreTakeReKeyTransitions) };
});

vi.mock('../../../useCases/comping/restoreTakesForClip', () => ({
    restoreTakesForClip: vi.fn(),
}));

import { TrackDummy } from '../../../__tests__/TrackDummy';
import {
    type ClipSplitActionSnapshot,
    type ClipStateSnapshot,
    type RetiredTakeLaneSnapshot,
} from '../../../events/arrangementClipStateSnapshots';
import { clipSatelliteEntriesMatchSnapshot, writeClipSatelliteEntry } from '../../../stores/clipSatelliteState';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { applyClipAutomationLaneTransition } from '../../../useCases/clip/applyClipAutomationLaneTransition';
import { clipAutomationLaneTransitionMatchesStore } from '../../../useCases/clip/clipAutomationLaneTransitionMatchesStore';
import { clipSplitStateRestorable } from '../../../useCases/clipEditing/clipSplitStateRestorable';
import { replaceClipSplitTrackState } from '../../../useCases/clipEditing/replaceClipSplitTrackState';
import { planTakeRetirement } from '../../../useCases/comping/planTakeRetirement';
import { removeTakesForClips } from '../../../useCases/comping/removeTakesForClips';
import { restoreTakeReKeyTransitions } from '../../../useCases/comping/restoreTakeReKeyTransitions';
import { restoreTakesForClip } from '../../../useCases/comping/restoreTakesForClip';
import { handleRestoreClipSplitState } from '../handleRestoreClipSplitState';

const mockedRestorable = vi.mocked(clipSplitStateRestorable);
const mockedReplaceTrackState = vi.mocked(replaceClipSplitTrackState);
const mockedMidiMatches = vi.mocked(midiClipSplitStateMatches);
const mockedRestoreMidi = vi.mocked(restoreMidiClipSplitState);
const mockedSatellitesMatch = vi.mocked(clipSatelliteEntriesMatchSnapshot);
const mockedWriteSatellite = vi.mocked(writeClipSatelliteEntry);
const mockedLaneTransitionMatches = vi.mocked(clipAutomationLaneTransitionMatchesStore);
const mockedApplyLaneTransition = vi.mocked(applyClipAutomationLaneTransition);
const mockedRemoveTakes = vi.mocked(removeTakesForClips);
const mockedPlanRetirement = vi.mocked(planTakeRetirement);
const mockedRestoreReKey = vi.mocked(restoreTakeReKeyTransitions);
const mockedRestoreTakes = vi.mocked(restoreTakesForClip);

function makeClipSnapshot(id: string): ClipStateSnapshot {
    return {
        id,
        trackId: 't1',
        name: id,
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
}

const emptyMidi: MidiClipDataActionSnapshot = {
    notes: { present: false, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

function makeSnapshot(overrides: Partial<ClipSplitActionSnapshot> = {}): ClipSplitActionSnapshot {
    return {
        trackId: 't1',
        leftClip: makeClipSnapshot('c1'),
        rightClip: makeClipSnapshot('c2'),
        rightClipIndex: 1,
        sourceMidi: emptyMidi,
        rightMidi: emptyMidi,
        ...overrides,
    };
}

function makeAction(expected: ClipSplitActionSnapshot, replacement: ClipSplitActionSnapshot) {
    return {
        type: 'restoreClipSplitState' as const,
        payload: { clipId: 'c1', rightClipId: 'c2', expected, replacement },
    };
}

function makeAsymmetricAction(field: 'clipSatellites' | 'clipAutomationLanes', side: 'expected' | 'replacement') {
    let asymmetricSnapshot: ClipSplitActionSnapshot;
    if (field === 'clipSatellites') {
        asymmetricSnapshot = makeSnapshot({ clipSatellites: [] });
    } else {
        asymmetricSnapshot = makeSnapshot({ clipAutomationLanes: [] });
    }

    if (side === 'expected') {
        return makeAction(asymmetricSnapshot, makeSnapshot());
    }
    return makeAction(makeSnapshot(), asymmetricSnapshot);
}

function makeTakeLaneAction(
    expected: ClipSplitActionSnapshot,
    replacement: ClipSplitActionSnapshot,
    retiredTakeLanes: RetiredTakeLaneSnapshot[]
) {
    return {
        type: 'restoreClipSplitState' as const,
        payload: { clipId: 'c1', rightClipId: 'c2', expected, replacement, retiredTakeLanes },
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    takeLaneStore.set({ lanes: [] });
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    flushAutomergeStorageWrites();
    mockedRestorable.mockReturnValue(true);
    mockedReplaceTrackState.mockReturnValue(true);
    mockedMidiMatches.mockReturnValue(true);
    mockedRestoreMidi.mockReturnValue(true);
    mockedSatellitesMatch.mockReturnValue(true);
    mockedLaneTransitionMatches.mockReturnValue(true);
    mockedApplyLaneTransition.mockReturnValue(true);
    mockedRemoveTakes.mockReturnValue([]);
    mockedPlanRetirement.mockReturnValue(null);
});

describe('handleRestoreClipSplitState — surviving left source', () => {
    it.each([
        { audioOffsetSeconds: 0 },
        { audioLoopStartSeconds: 0 },
        { audioLoopPassEntrySeconds: 0 },
        { audioLoopPassOriginBeat: 1 },
        { loopOriginBeat: 1 },
        { loopLength: 2 },
    ])('rejects a changed source facet under an audio-promotion capture %j', (change) => {
        const source = { ...makeClipSnapshot('c1'), audioOffsetBeats: 1, loopEnabled: true };
        const promoted = {
            ...source,
            endBeat: 2,
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetSeconds: 0.5,
            audioUnwrappedOffsetSeconds: 0.5,
            audioLoopStartSeconds: 0.5,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 0,
        };
        const original = makeSnapshot({ leftClip: source, rightClip: null, audioSourceTempoAtStart: 120 });
        const captured = makeSnapshot({
            leftClip: promoted,
            rightClip: { ...makeClipSnapshot('c2'), startBeat: 2 },
            audioSourceTempoAtStart: 120,
        });
        const valid = makeAction(captured, original);
        expect(handleRestoreClipSplitState.validateSessionActionArguments?.(valid.payload)).toBe(true);
        const changed = makeAction({ ...captured, leftClip: { ...promoted, ...change } }, original);
        expect(handleRestoreClipSplitState.validateSessionActionArguments?.(changed.payload)).toBe(false);
        expect(handleRestoreClipSplitState.execute(changed)).toEqual({ status: 'conflict' });
        expect(mockedReplaceTrackState).not.toHaveBeenCalled();
    });

    it.each([
        ['loop anchor', { loopOriginBeat: 4 }, { loopOriginBeat: 3 }],
        ['absent loop anchor', {}, { loopOriginBeat: 0 }],
        ['present loop anchor', { loopOriginBeat: 0 }, {}],
        ['loop length', { loopLength: 4 }, { loopLength: 2 }],
        ['loop enable', { loopEnabled: true }, { loopEnabled: false }],
        ['audio offset', { audioOffsetBeats: 0.25 }, { audioOffsetBeats: 0.5 }],
        ['MIDI offset', { midiOffsetBeats: 0.25 }, { midiOffsetBeats: 0.5 }],
        ['stretch mode', { stretchMode: 'repitch' }, { stretchMode: 'timestretch' }],
        ['stretch ratio', { stretchRatio: 1.25 }, { stretchRatio: 1.5 }],
        ['audio buffer', { audioBufferId: 'source-buffer' }, { audioBufferId: 'other-buffer' }],
        ['file', { fileId: 'source-file' }, { fileId: 'other-file' }],
        ['asset', { assetHash: 'source-asset' }, { assetHash: 'other-asset' }],
    ] satisfies [string, Partial<ClipStateSnapshot>, Partial<ClipStateSnapshot>][])(
        'refuses a changed %s through session admission, preflight and execution before writes',
        (_field, before, after) => {
            const action = makeAction(
                makeSnapshot({ leftClip: { ...makeClipSnapshot('c1'), ...before } }),
                makeSnapshot({ leftClip: { ...makeClipSnapshot('c1'), ...after }, rightClip: null })
            );
            expect(handleRestoreClipSplitState.validateSessionActionArguments?.(action.payload)).toBe(false);
            expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
            expect(handleRestoreClipSplitState.execute(action)).toEqual({ status: 'conflict' });
            expect(mockedReplaceTrackState).not.toHaveBeenCalled();
            expect(mockedRestoreMidi).not.toHaveBeenCalled();
            expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
            expect(mockedWriteSatellite).not.toHaveBeenCalled();
            expect(mockedRestoreTakes).not.toHaveBeenCalled();
            expect(mockedRemoveTakes).not.toHaveBeenCalled();
        }
    );
});

describe('handleRestoreClipSplitState — derived loop length on the split left', () => {
    /** A loop-enabled source over [0,16) with no stored loop length: it loops its own 16 beats. */
    function unsizedLoopSource(type: 'midi' | 'audio', loopEnabled: boolean): ClipStateSnapshot {
        return { ...makeClipSnapshot('c1'), type, endBeat: 16, loopEnabled, loopOriginBeat: 0 };
    }

    function splitAt6(source: ClipStateSnapshot, leftChange: Partial<ClipStateSnapshot>) {
        return makeAction(
            makeSnapshot({
                leftClip: { ...source, endBeat: 6, ...leftChange },
                rightClip: { ...makeClipSnapshot('c2'), type: source.type, startBeat: 6, endBeat: 16 },
            }),
            makeSnapshot({ leftClip: source, rightClip: null })
        );
    }

    it('admits a looping MIDI left carrying the loop length the split derives from the whole source', () => {
        const action = splitAt6(unsizedLoopSource('midi', true), { loopLength: 16 });
        expect(handleRestoreClipSplitState.validateSessionActionArguments?.(action.payload)).toBe(true);
    });

    it.each([
        ['a looping MIDI left whose loop length differs from the derived one', 'midi', true, { loopLength: 8 }],
        ['a non-looping MIDI left that gains a loop length', 'midi', false, { loopLength: 16 }],
        ['an audio left whose loop length changes', 'audio', true, { loopLength: 16 }],
    ] satisfies [string, 'midi' | 'audio', boolean, Partial<ClipStateSnapshot>][])(
        'refuses %s before writes',
        (_case, type, loopEnabled, leftChange) => {
            const action = splitAt6(unsizedLoopSource(type, loopEnabled), leftChange);
            expect(handleRestoreClipSplitState.validateSessionActionArguments?.(action.payload)).toBe(false);
            expect(handleRestoreClipSplitState.execute(action)).toEqual({ status: 'conflict' });
            expect(mockedReplaceTrackState).not.toHaveBeenCalled();
        }
    );
});

describe('handleRestoreClipSplitState — satellites', () => {
    it.each(['clipSatellites', 'clipAutomationLanes'] as const)(
        'refuses asymmetric %s presence during session admission, preflight and execution',
        (field) => {
            for (const side of ['expected', 'replacement'] as const) {
                const action = makeAsymmetricAction(field, side);
                expect(handleRestoreClipSplitState.validateSessionActionArguments?.(action.payload)).toBe(false);
                expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(
                    false
                );
                expect(handleRestoreClipSplitState.execute(action)).toEqual({ status: 'conflict' });
                expect(mockedReplaceTrackState).not.toHaveBeenCalled();
                expect(mockedRestoreMidi).not.toHaveBeenCalled();
                expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
                expect(mockedWriteSatellite).not.toHaveBeenCalled();
                expect(mockedRestoreTakes).not.toHaveBeenCalled();
                expect(mockedRemoveTakes).not.toHaveBeenCalled();
            }
        }
    );

    it('writes every replacement satellite entry on execute', () => {
        const satellites = [
            {
                clipId: 'c1',
                gainEnvelope: {
                    clipId: 'c1',
                    enabled: true,
                    points: [{ id: 'p0', beatOffset: 0, gainDb: -3 }],
                },
                warpState: null,
            },
            { clipId: 'c2', gainEnvelope: null, warpState: null },
        ];
        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipSatellites: satellites }), makeSnapshot({ clipSatellites: satellites }))
        );

        expect(result).toEqual({ status: 'written' });
        expect(mockedWriteSatellite).toHaveBeenCalledTimes(2);
        expect(mockedWriteSatellite).toHaveBeenNthCalledWith(1, satellites[0]);
        expect(mockedWriteSatellite).toHaveBeenNthCalledWith(2, satellites[1]);
    });

    it('writes no satellites for a legacy payload that predates the field', () => {
        const result = handleRestoreClipSplitState.execute(makeAction(makeSnapshot(), makeSnapshot()));

        expect(result).toEqual({ status: 'written' });
        expect(mockedWriteSatellite).not.toHaveBeenCalled();
    });

    it('execute refuses before any write when the expected satellites no longer match the stores', () => {
        mockedSatellitesMatch.mockReturnValue(false);
        const satellites = [{ clipId: 'c2', gainEnvelope: null, warpState: null }];

        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipSatellites: satellites }), makeSnapshot({ clipSatellites: satellites }))
        );

        expect(result).toEqual({ status: 'conflict' });
        expect(mockedSatellitesMatch).toHaveBeenCalledWith(satellites, []);
        expect(mockedReplaceTrackState).not.toHaveBeenCalled();
        expect(mockedRestoreMidi).not.toHaveBeenCalled();
        expect(mockedWriteSatellite).not.toHaveBeenCalled();
    });

    it('execute keeps the satellite precondition permissive for a legacy payload', () => {
        mockedSatellitesMatch.mockReturnValue(false);

        const result = handleRestoreClipSplitState.execute(makeAction(makeSnapshot(), makeSnapshot()));

        expect(result).toEqual({ status: 'written' });
        expect(mockedSatellitesMatch).not.toHaveBeenCalled();
    });

    it('does not write satellites when the MIDI restore conflicts', () => {
        mockedRestoreMidi.mockReturnValue(false);
        const satellites = [{ clipId: 'c2', gainEnvelope: null, warpState: null }];
        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipSatellites: satellites }), makeSnapshot({ clipSatellites: satellites }))
        );

        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRestoreMidi).toHaveBeenCalledTimes(1);
        expect(mockedWriteSatellite).not.toHaveBeenCalled();
    });

    it('validate refuses when the expected satellites no longer match the stores', () => {
        mockedSatellitesMatch.mockReturnValue(false);
        const satellites = [{ clipId: 'c1', gainEnvelope: null, warpState: null }];

        const action = makeAction(
            makeSnapshot({ clipSatellites: satellites }),
            makeSnapshot({ clipSatellites: satellites })
        );

        expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(mockedSatellitesMatch).toHaveBeenCalledWith(satellites, []);
    });

    it('validate refuses a split restore after an editTempoMap prefix when a restored take lane owns the minted id', () => {
        const mintedTake = {
            id: 'minted-take',
            clipId: 'c2',
            name: 'Minted',
            startBeat: 2,
            endBeat: 4,
            selected: false,
        };
        const colliding = { ...mintedTake, clipId: 'cr', name: 'Restored owner' };
        // The restore prefix puts `minted-take` under another clip in a replayed take lane. editTempoMap keeps
        // clip state, so the replay still sees that lane and the re-key collides, as without the tempo prefix.
        const restorePrefix: AppAction = {
            type: 'restoreClip',
            payload: {
                clipId: 'cr',
                trackId: 't9',
                clipSnapshot: { ...makeClipSnapshot('cr'), trackId: 't9' },
                ripplePlan: null,
                midiNotesSnapshot: null,
                midiCcSnapshot: null,
                midiPitchBendSnapshot: null,
                retiredTakeLanes: [
                    {
                        laneIndex: 0,
                        lane: { id: 'lane-r', trackId: 't9', takes: [colliding], activeCompRegions: [] },
                        retiredTakeIds: [colliding.id],
                    },
                ],
            },
        };
        const tempoPrefix: AppAction = {
            type: 'editTempoMap',
            payload: { edit: { type: 'add', beat: 0, tempo: 90 } },
        };
        trackStore.set({ tracks: [TrackDummy.create({ id: 't9' })], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        const base = makeAction(makeSnapshot(), makeSnapshot());
        const action = {
            ...base,
            payload: {
                ...base.payload,
                reKeyedTakeLanes: [
                    {
                        laneId: 'lane-x',
                        trackId: 't1',
                        takesBefore: [],
                        takesAfter: [mintedTake],
                        regionsBefore: [],
                        regionsAfter: [],
                    },
                ],
            },
        };

        expect(
            handleRestoreClipSplitState.validate?.(action, {
                actions: [restorePrefix, tempoPrefix, action],
                actionIndex: 2,
            })
        ).toBe(false);
        expect(
            handleRestoreClipSplitState.validate?.(action, { actions: [restorePrefix, action], actionIndex: 1 })
        ).toBe(false);
    });

    it('validate skips the satellite check for a legacy payload', () => {
        const action = makeAction(makeSnapshot(), makeSnapshot());

        expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(mockedSatellitesMatch).not.toHaveBeenCalled();
    });
});

describe('handleRestoreClipSplitState — clip automation lanes', () => {
    const fragmentLane = {
        id: 'auto-split-c2-0',
        trackId: 't1',
        clipId: 'c2',
        parameterId: 'gain',
        parameterName: 'Gain',
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };

    it('applies the lane transition scoped to the right clip id on execute', () => {
        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipAutomationLanes: [] }), makeSnapshot({ clipAutomationLanes: [fragmentLane] }))
        );

        expect(result).toEqual({ status: 'written' });
        expect(mockedApplyLaneTransition).toHaveBeenCalledWith(['c2'], [], [fragmentLane]);
    });

    it('removes the fragment lanes on the undo leg', () => {
        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipAutomationLanes: [fragmentLane] }), makeSnapshot({ clipAutomationLanes: [] }))
        );

        expect(result).toEqual({ status: 'written' });
        expect(mockedApplyLaneTransition).toHaveBeenCalledWith(['c2'], [fragmentLane], []);
    });

    it('execute refuses before any write when the fragment lanes drifted from the snapshot', () => {
        mockedLaneTransitionMatches.mockReturnValue(false);

        const result = handleRestoreClipSplitState.execute(
            makeAction(makeSnapshot({ clipAutomationLanes: [fragmentLane] }), makeSnapshot({ clipAutomationLanes: [] }))
        );

        expect(result).toEqual({ status: 'conflict' });
        expect(mockedLaneTransitionMatches).toHaveBeenCalledWith(['c2'], [fragmentLane], [], []);
        expect(mockedReplaceTrackState).not.toHaveBeenCalled();
        expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
        expect(mockedWriteSatellite).not.toHaveBeenCalled();
    });

    it('keeps the lane precondition permissive for a legacy payload', () => {
        const result = handleRestoreClipSplitState.execute(makeAction(makeSnapshot(), makeSnapshot()));

        expect(result).toEqual({ status: 'written' });
        expect(mockedLaneTransitionMatches).not.toHaveBeenCalled();
        expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
    });

    it('validate refuses when the fragment lanes drifted from the snapshot', () => {
        mockedLaneTransitionMatches.mockReturnValue(false);

        const action = makeAction(
            makeSnapshot({ clipAutomationLanes: [fragmentLane] }),
            makeSnapshot({ clipAutomationLanes: [] })
        );

        expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
    });

    it('validate stays permissive for a legacy payload', () => {
        const action = makeAction(makeSnapshot(), makeSnapshot());

        expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(mockedLaneTransitionMatches).not.toHaveBeenCalled();
    });

    it.each(['expected', 'replacement'] as const)(
        'refuses %s automation with a foreign clip or track before writes',
        (side) => {
            for (const foreignLane of [
                { ...fragmentLane, clipId: 'unrelated-clip' },
                { ...fragmentLane, trackId: 'unrelated-track' },
            ]) {
                const action = makeAction(
                    makeSnapshot({ clipAutomationLanes: [] }),
                    makeSnapshot({ clipAutomationLanes: [] })
                );
                action.payload[side] = makeSnapshot({ clipAutomationLanes: [foreignLane] });
                expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(
                    false
                );
                expect(handleRestoreClipSplitState.execute(action)).toEqual({ status: 'conflict' });
                expect(mockedReplaceTrackState).not.toHaveBeenCalled();
                expect(mockedRestoreMidi).not.toHaveBeenCalled();
                expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
                expect(mockedWriteSatellite).not.toHaveBeenCalled();
                expect(mockedRestoreTakes).not.toHaveBeenCalled();
                expect(mockedRemoveTakes).not.toHaveBeenCalled();
            }
        }
    );
});

describe('handleRestoreClipSplitState — take lanes (#4521)', () => {
    const retiredLane: RetiredTakeLaneSnapshot = {
        lane: {
            id: 'lane-1',
            trackId: 't1',
            takes: [],
            activeCompRegions: [],
        },
        laneIndex: 0,
        retiredTakeIds: ['take-1'],
    };

    it('undo leg stages right half takes without mutating shared history before commit', () => {
        mockedPlanRetirement.mockReturnValue({ lanes: [], retiredLanes: [retiredLane] });
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [];
        const action = makeTakeLaneAction(makeSnapshot(), makeSnapshot({ rightClip: null }), retiredTakeLanes);

        const result = handleRestoreClipSplitState.execute(action);

        expect(result).toMatchObject({
            status: 'written',
            afterCommit: expect.any(Function),
            afterAmbiguousCommit: expect.any(Function),
        });
        expect(mockedRemoveTakes).toHaveBeenCalledWith(['c2']);
        expect(mockedPlanRetirement).toHaveBeenCalledWith(['c2'], new Set(), { preservedBaseGapAudioSources: [] });
        expect(mockedPlanRetirement.mock.invocationCallOrder[0]).toBeLessThan(
            mockedRestoreReKey.mock.invocationCallOrder[0]!
        );
        expect(mockedRestoreReKey.mock.invocationCallOrder[0]).toBeLessThan(
            mockedRemoveTakes.mock.invocationCallOrder[0]!
        );
        expect(retiredTakeLanes).toEqual([]);
        expect(mockedRestoreTakes).not.toHaveBeenCalled();
    });

    it('undo leg still retires takes for a legacy payload without the field', () => {
        const action = makeAction(makeSnapshot(), makeSnapshot({ rightClip: null }));

        const result = handleRestoreClipSplitState.execute(action);

        expect(result).toEqual({ status: 'written' });
        expect(mockedRemoveTakes).toHaveBeenCalledWith(['c2']);
    });

    it('leaves a sole transition-owned take out of the retirement capture', () => {
        const ownedTake = { id: 'owned-take', clipId: 'c1', name: 'Owned', startBeat: 0, endBeat: 4, selected: false };
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [];
        const base = makeTakeLaneAction(makeSnapshot(), makeSnapshot({ rightClip: null }), retiredTakeLanes);
        const action = {
            ...base,
            payload: {
                ...base.payload,
                reKeyedTakeLanes: [
                    {
                        laneId: 'owned-lane',
                        trackId: 't1',
                        takesBefore: [ownedTake],
                        takesAfter: [{ ...ownedTake, clipId: 'c2', startBeat: 2 }],
                        regionsBefore: [],
                        regionsAfter: [],
                    },
                ],
            },
        };
        expect(handleRestoreClipSplitState.execute(action)).toMatchObject({ status: 'written' });
        expect(mockedPlanRetirement).toHaveBeenCalledWith(['c2'], new Set([ownedTake.id]), {
            preservedBaseGapAudioSources: [],
        });
        expect(retiredTakeLanes).toEqual([]);
    });

    it('undo leg retires nothing when the track restore conflicts', () => {
        mockedReplaceTrackState.mockReturnValue(false);
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [];
        const action = makeTakeLaneAction(makeSnapshot(), makeSnapshot({ rightClip: null }), retiredTakeLanes);

        const result = handleRestoreClipSplitState.execute(action);

        expect(result).toEqual({ status: 'conflict' });
        expect(mockedRemoveTakes).not.toHaveBeenCalled();
        expect(retiredTakeLanes).toEqual([]);
    });

    it('redo leg restores the takes the paired undo captured', () => {
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [retiredLane];
        const action = makeTakeLaneAction(makeSnapshot(), makeSnapshot(), retiredTakeLanes);

        const result = handleRestoreClipSplitState.execute(action);

        expect(result).toEqual({ status: 'written' });
        expect(mockedRestoreTakes).toHaveBeenCalledWith(retiredTakeLanes);
        expect(mockedRemoveTakes).not.toHaveBeenCalled();
    });

    it('redo leg of a legacy payload restores nothing', () => {
        const action = makeAction(makeSnapshot(), makeSnapshot());

        const result = handleRestoreClipSplitState.execute(action);

        expect(result).toEqual({ status: 'written' });
        expect(mockedRestoreTakes).not.toHaveBeenCalled();
        expect(mockedRemoveTakes).not.toHaveBeenCalled();
    });

    it('refuses a retired lane id reused by a foreign track before every restore route', () => {
        takeLaneStore.set({
            lanes: [{ id: retiredLane.lane.id, trackId: 'foreign-track', takes: [], activeCompRegions: [] }],
        });
        const action = makeTakeLaneAction(makeSnapshot({ rightClip: null }), makeSnapshot(), [retiredLane]);
        expect(handleRestoreClipSplitState.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleRestoreClipSplitState.execute(action)).toEqual({ status: 'conflict' });
        expect(mockedReplaceTrackState).not.toHaveBeenCalled();
        expect(mockedRestoreMidi).not.toHaveBeenCalled();
        expect(mockedApplyLaneTransition).not.toHaveBeenCalled();
        expect(mockedWriteSatellite).not.toHaveBeenCalled();
        expect(mockedRestoreTakes).not.toHaveBeenCalled();
        expect(mockedRemoveTakes).not.toHaveBeenCalled();
    });
});
