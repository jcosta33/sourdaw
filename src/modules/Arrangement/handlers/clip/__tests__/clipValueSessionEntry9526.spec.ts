import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type ClipAutomationLaneActionSnapshot } from '../../../events/arrangementClipSnapshots';
import { handleNudgeClip } from '../handleNudgeClip';
import { handleSetClipGain } from '../handleSetClipGain';
import { handleTrimClipEnd } from '../handleTrimClipEnd';

type FixtureClip = {
    id: string;
    trackId?: string;
    startBeat: number;
    endBeat: number;
    gain?: number;
    locked?: boolean;
    loopOriginBeat?: number;
    audioLoopPassOriginBeat?: number;
};

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => { tracks: Array<{ id: string; clips: FixtureClip[] }> } | null>(),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

type Validator = ((entry: HandlerSessionActionEntry) => boolean) | undefined;
type NudgeClipAction = Extract<AppAction, { type: 'nudgeClip' }>;
type SetClipGainAction = Extract<AppAction, { type: 'setClipGain' }>;
type TrimClipEndAction = Extract<AppAction, { type: 'trimClipEnd' }>;

function fromDescribe(action: AppAction, described: HandlerDescribeResult): HandlerSessionActionEntry {
    return {
        action,
        inverseAction: described.inverseAction ?? null,
        redoAction: described.redoAction,
    };
}

function expectAllRejected(validate: Validator, candidates: readonly HandlerSessionActionEntry[]): void {
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
        expect(validate?.(candidate)).toBe(false);
    }
}

function makeLaneSnapshot(id: string, beat: number): ClipAutomationLaneActionSnapshot {
    return {
        id,
        trackId: 't1',
        points: [{ id: `pt-${id}`, beat, value: 0.5, curve: 'linear', tension: 0 }],
    };
}

function seedClipState(clips?: readonly FixtureClip[]): void {
    let trackClips: FixtureClip[] = [
        { id: 'c1', trackId: 't1', startBeat: 4, endBeat: 12, gain: 0.8, locked: false },
        { id: 'c-locked', trackId: 't1', startBeat: 2, endBeat: 6, gain: 1, locked: true },
        {
            id: 'c-loop',
            trackId: 't1',
            startBeat: 4,
            endBeat: 8,
            gain: 1,
            locked: false,
            loopOriginBeat: 4,
            audioLoopPassOriginBeat: 1,
        },
    ];
    if (clips !== undefined) {
        trackClips = [...clips];
    }
    mocks.getTrackStoreState.mockReturnValue({
        tracks: [
            {
                id: 't1',
                clips: trackClips,
            },
        ],
    });
}

describe('clip value session-entry validators (#9526)', () => {
    beforeEach(() => {
        automationStore.set({ lanes: [] });
        seedClipState();
    });

    afterEach(() => {
        automationStore.set({ lanes: [] });
        mocks.getTrackStoreState.mockReset();
    });

    it('exposes validateSessionEntry on all three handlers and rejects foreign forward types', () => {
        const forward: TrimClipEndAction = { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 14 } };
        const trimSample = fromDescribe(forward, handleTrimClipEnd.describe(forward));
        const nudgeForward: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c1', beats: 1 } };
        const nudgeSample = fromDescribe(nudgeForward, handleNudgeClip.describe(nudgeForward));
        expect(handleNudgeClip.validateSessionEntry).toBeDefined();
        expect(handleSetClipGain.validateSessionEntry).toBeDefined();
        expect(handleTrimClipEnd.validateSessionEntry).toBeDefined();
        expect(handleNudgeClip.validateSessionEntry?.(trimSample)).toBe(false);
        expect(handleSetClipGain.validateSessionEntry?.(nudgeSample)).toBe(false);
        expect(handleTrimClipEnd.validateSessionEntry?.(nudgeSample)).toBe(false);
    });

    describe('nudgeClip', () => {
        it('accepts genuine describe round trips including clamped, locked, placement and lane variants', () => {
            const plain: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c1', beats: 2.5 } };
            const clamped: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c1', beats: -10 } };
            const locked: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c-locked', beats: 3 } };
            const looped: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c-loop', beats: 1.5 } };
            const forwardLanes = [makeLaneSnapshot('lane-b', 2), makeLaneSnapshot('lane-a', 1)];
            const withLanesAndPlacement: NudgeClipAction = {
                type: 'nudgeClip',
                payload: {
                    clipId: 'c1',
                    beats: 2,
                    expectedStartBeat: 4,
                    placement: { startBeat: 10, endBeat: 18, loopOriginBeat: 10 },
                    expectedPlacement: { startBeat: 4, endBeat: 12 },
                    automationLanes: forwardLanes,
                },
            };
            const lanesWithoutPlacement: NudgeClipAction = {
                type: 'nudgeClip',
                payload: { clipId: 'c1', beats: 1, automationLanes: forwardLanes },
            };
            const actions: readonly NudgeClipAction[] = [
                plain,
                clamped,
                locked,
                looped,
                withLanesAndPlacement,
                lanesWithoutPlacement,
            ];
            for (const action of actions) {
                const described = handleNudgeClip.describe(action);
                const entry = fromDescribe(action, described);
                expect(entry.inverseAction).not.toBeNull();
                expect(handleNudgeClip.validateSessionEntry?.(entry)).toBe(true);
                expect(handleNudgeClip.validateSessionEntry?.(structuredClone(entry))).toBe(true);
            }
            const plainDescribed = handleNudgeClip.describe(plain);
            expect(plainDescribed.inverseAction).toMatchObject({
                type: 'nudgeClip',
                payload: { expectedAutomationLanes: [] },
            });
        });

        it('accepts genuine null branch and rejects forged mixtures of null and non-null legs', () => {
            const missing: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'missing', beats: 1 } };
            const missingEntry = fromDescribe(missing, handleNudgeClip.describe(missing));
            expect(missingEntry.inverseAction).toBeNull();
            expect(handleNudgeClip.validateSessionEntry?.(missingEntry)).toBe(true);

            const plain: NudgeClipAction = { type: 'nudgeClip', payload: { clipId: 'c1', beats: 2 } };
            const base = fromDescribe(plain, handleNudgeClip.describe(plain));
            expectAllRejected(handleNudgeClip.validateSessionEntry, [
                { ...base, inverseAction: null },
                { ...base, inverseAction: null, redoAction: base.redoAction },
                { ...base, redoAction: undefined },
            ]);
        });

        it('rejects forged placements, deltas, target ids, lane swaps and leg types', () => {
            const laneA = makeLaneSnapshot('lane-a', 1);
            const forward: NudgeClipAction = {
                type: 'nudgeClip',
                payload: {
                    clipId: 'c1',
                    beats: 2,
                    automationLanes: [laneA],
                    placement: { startBeat: 10, endBeat: 18 },
                },
            };
            const base = fromDescribe(forward, handleNudgeClip.describe(forward));
            const inv = nudgeLegOf(base.inverseAction);
            const red = nudgeLegOf(base.redoAction);
            const extraKeyPlacement = { ...red.placement, unexpected: true };
            const unsortedLane: ClipAutomationLaneActionSnapshot = {
                ...laneA,
                points: [{ id: 'pt-late', beat: 2, value: 1, curve: 'linear', tension: 0 }, ...laneA.points],
            };

            expect(handleNudgeClip.validateSessionEntry).toBeDefined();
            expectAllRejected(handleNudgeClip.validateSessionEntry, [
                { ...base, inverseAction: { type: 'nudgeClip', payload: { ...inv, clipId: 'c2' } } },
                { ...base, redoAction: { type: 'nudgeClip', payload: { ...red, clipId: 'c2' } } },
                { ...base, inverseAction: { type: 'nudgeClip', payload: { ...inv, beats: inv.beats + 1 } } },
                { ...base, redoAction: { type: 'nudgeClip', payload: { ...red, beats: red.beats + 1 } } },
                {
                    ...base,
                    inverseAction: {
                        type: 'nudgeClip',
                        payload: {
                            ...inv,
                            placement: { startBeat: 4, endBeat: 12, loopOriginBeat: 99 },
                        },
                    },
                },
                {
                    ...base,
                    inverseAction: {
                        type: 'nudgeClip',
                        payload: { clipId: 'c1', beats: -6, placement: inv.placement },
                    },
                },
                {
                    ...base,
                    redoAction: {
                        type: 'nudgeClip',
                        payload: { clipId: 'c1', beats: red.beats, expectedPlacement: red.expectedPlacement },
                    },
                },
                {
                    ...base,
                    inverseAction: {
                        type: 'nudgeClip',
                        payload: { ...inv, automationLanes: [laneA], expectedAutomationLanes: [laneA] },
                    },
                },
                {
                    ...base,
                    redoAction: { type: 'nudgeClip', payload: { ...red, automationLanes: [unsortedLane] } },
                },
                {
                    ...base,
                    redoAction: { type: 'nudgeClip', payload: { ...red, placement: extraKeyPlacement } },
                },
                {
                    ...base,
                    inverseAction: {
                        type: 'nudgeClip',
                        payload: { ...inv, placement: { startBeat: Number.NaN, endBeat: 18 } },
                    },
                },
                { ...base, inverseAction: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 12 } } },
            ]);
        });
    });

    describe('setClipGain', () => {
        it('accepts genuine describe round trips for linear, gainDb, deltaDb and clamped variants', () => {
            const linear: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } };
            const linearClamped: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gain: 5 } };
            const absoluteDb: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gainDb: -6 } };
            const deltaDb: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', deltaDb: -3 } };
            const guarded: SetClipGainAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, expectedGain: 0.8 },
            };
            const actions: readonly SetClipGainAction[] = [linear, linearClamped, absoluteDb, deltaDb, guarded];
            for (const action of actions) {
                const entry = fromDescribe(action, handleSetClipGain.describe(action));
                expect(entry.inverseAction).not.toBeNull();
                expect(handleSetClipGain.validateSessionEntry?.(entry)).toBe(true);
                expect(handleSetClipGain.validateSessionEntry?.(structuredClone(entry))).toBe(true);
            }
        });

        it('accepts out-of-range prior gain clamping and genuine null branches', () => {
            seedClipState([{ id: 'hot', trackId: 't1', startBeat: 0, endBeat: 4, gain: 3 }]);
            const guarded: SetClipGainAction = {
                type: 'setClipGain',
                payload: { clipId: 'hot', gain: 0.5, expectedGain: 3 },
            };
            expect(
                handleSetClipGain.validateSessionEntry?.(fromDescribe(guarded, handleSetClipGain.describe(guarded)))
            ).toBe(true);

            const missing: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'missing', gain: 0.5 } };
            const zeroForms: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1' } };
            const twoForms: SetClipGainAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gain: 0.5, gainDb: -3 },
            };
            const nullActions: readonly SetClipGainAction[] = [missing, zeroForms, twoForms];
            for (const action of nullActions) {
                const entry = fromDescribe(action, handleSetClipGain.describe(action));
                expect(entry.inverseAction).toBeNull();
                expect(handleSetClipGain.validateSessionEntry?.(entry)).toBe(true);
            }

            seedClipState();
            const linear: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } };
            const base = fromDescribe(linear, handleSetClipGain.describe(linear));
            expectAllRejected(handleSetClipGain.validateSessionEntry, [
                { ...base, inverseAction: null },
                { ...base, inverseAction: null, redoAction: base.redoAction },
            ]);
        });

        it('rejects non-linear leg forms, missing or mismatched expectedGain and id/type forgeries', () => {
            const forward: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gainDb: -3 } };
            const base = fromDescribe(forward, handleSetClipGain.describe(forward));
            const decibelLeg: SetClipGainAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', gainDb: -3, expectedGain: 0.5 },
            };
            const deltaLeg: SetClipGainAction = {
                type: 'setClipGain',
                payload: { clipId: 'c1', deltaDb: -3, expectedGain: 0.5 },
            };
            expect(handleSetClipGain.validateSessionEntry).toBeDefined();
            expectAllRejected(handleSetClipGain.validateSessionEntry, [
                { ...base, inverseAction: decibelLeg },
                { ...base, redoAction: deltaLeg },
                { ...base, inverseAction: { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } } },
                { ...base, redoAction: { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } } },
                {
                    ...base,
                    inverseAction: { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.6, expectedGain: 1 } },
                },
                { ...base, redoAction: { type: 'setClipGain', payload: { clipId: 'c2', gain: 0.4, expectedGain: 1 } } },
                { ...base, inverseAction: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 8 } } },
            ]);

            const linear: SetClipGainAction = { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5 } };
            const linearBase = fromDescribe(linear, handleSetClipGain.describe(linear));
            expectAllRejected(handleSetClipGain.validateSessionEntry, [
                {
                    ...linearBase,
                    redoAction: {
                        type: 'setClipGain',
                        payload: { ...setClipGainLeg(linearBase.redoAction), gain: 0.75 },
                    },
                },
                {
                    ...linearBase,
                    action: { type: 'setClipGain', payload: { clipId: 'c1', gain: 0.5, gainDb: -3 } },
                },
                { ...linearBase, action: { type: 'setClipGain', payload: { clipId: 'c1', gain: Number.NaN } } },
            ]);
        });
    });

    describe('trimClipEnd', () => {
        it('accepts genuine describe round trips including shorter, guarded and degenerate end beats', () => {
            const extend: TrimClipEndAction = { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 16 } };
            const shorten: TrimClipEndAction = { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 6 } };
            const guarded: TrimClipEndAction = {
                type: 'trimClipEnd',
                payload: { clipId: 'c1', newEndBeat: 16, expectedEndBeat: 12 },
            };
            const degenerate: TrimClipEndAction = { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 2 } };
            const missing: TrimClipEndAction = { type: 'trimClipEnd', payload: { clipId: 'missing', newEndBeat: 16 } };
            const actions: readonly TrimClipEndAction[] = [extend, shorten, guarded, degenerate, missing];
            for (const action of actions) {
                const entry = fromDescribe(action, handleTrimClipEnd.describe(action));
                expect(handleTrimClipEnd.validateSessionEntry?.(entry)).toBe(true);
                expect(handleTrimClipEnd.validateSessionEntry?.(structuredClone(entry))).toBe(true);
            }
            expect(handleTrimClipEnd.describe(missing).inverseAction).toBeNull();
        });

        it('rejects forged end beats, missing guards, cross-id legs and wrong leg types', () => {
            const forward: TrimClipEndAction = {
                type: 'trimClipEnd',
                payload: { clipId: 'c1', newEndBeat: 16, expectedEndBeat: 12 },
            };
            const base = fromDescribe(forward, handleTrimClipEnd.describe(forward));
            expect(handleTrimClipEnd.validateSessionEntry).toBeDefined();
            expectAllRejected(handleTrimClipEnd.validateSessionEntry, [
                { ...base, inverseAction: null },
                { ...base, inverseAction: null, redoAction: base.redoAction },
                { ...base, inverseAction: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 12 } } },
                { ...base, redoAction: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 16 } } },
                {
                    ...base,
                    inverseAction: {
                        type: 'trimClipEnd',
                        payload: { clipId: 'c1', newEndBeat: 12, expectedEndBeat: 15 },
                    },
                },
                {
                    ...base,
                    redoAction: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 15, expectedEndBeat: 12 } },
                },
                {
                    ...base,
                    redoAction: { type: 'trimClipEnd', payload: { clipId: 'c2', newEndBeat: 16, expectedEndBeat: 12 } },
                },
                {
                    ...base,
                    action: { type: 'trimClipEnd', payload: { clipId: 'c1', newEndBeat: 16, expectedEndBeat: 11 } },
                },
                { ...base, inverseAction: { type: 'setClipGain', payload: { clipId: 'c1', gain: 1 } } },
            ]);
        });
    });
});

type NudgeLeg = {
    clipId: string;
    beats: number;
    placement: NonNullable<NudgeClipAction['payload']['placement']>;
    expectedPlacement: NonNullable<NudgeClipAction['payload']['expectedPlacement']>;
    automationLanes?: ClipAutomationLaneActionSnapshot[];
    expectedAutomationLanes?: ClipAutomationLaneActionSnapshot[];
};

function nudgeLegOf(action: AppAction | null | undefined): NudgeLeg {
    if (
        action?.type !== 'nudgeClip' ||
        action.payload.placement === undefined ||
        action.payload.expectedPlacement === undefined
    ) {
        throw new Error('Expected a full nudgeClip leg');
    }
    return {
        clipId: action.payload.clipId,
        beats: action.payload.beats,
        placement: action.payload.placement,
        expectedPlacement: action.payload.expectedPlacement,
        automationLanes: action.payload.automationLanes,
        expectedAutomationLanes: action.payload.expectedAutomationLanes,
    };
}

function setClipGainLeg(action: AppAction | null | undefined): { clipId: string; gain: number; expectedGain: number } {
    if (
        action?.type !== 'setClipGain' ||
        action.payload.gain === undefined ||
        action.payload.expectedGain === undefined
    ) {
        throw new Error('Expected a linear setClipGain leg');
    }
    return { clipId: action.payload.clipId, gain: action.payload.gain, expectedGain: action.payload.expectedGain };
}
