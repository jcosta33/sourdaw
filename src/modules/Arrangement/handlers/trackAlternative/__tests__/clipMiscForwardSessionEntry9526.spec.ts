import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type WarpState } from '../../../models/WarpMarker';
import { gainEnvelopeStore } from '../../../stores/gainEnvelopeStore';
import { groupCompingStore } from '../../../stores/groupComping';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { warpStateStore } from '../../../stores/warpStates';
import { handleCreateCompGroup } from '../../batchFeature/handleCreateCompGroup';
import { handleToggleClipGainEnvelope } from '../../clipGainEnvelope/handleToggleClipGainEnvelope';
import { handleSetClipWarpState } from '../../clipStretch/handleSetClipWarpState';
import { handleCreateTrackAlternative } from '../handleCreateTrackAlternative';
import { handleRenameTrackAlternative } from '../handleRenameTrackAlternative';
import { handleSwitchTrackAlternative } from '../handleSwitchTrackAlternative';

type PayloadOf<T extends AppAction['type']> = Extract<AppAction, { type: T }>['payload'];
type ActionOf<T extends AppAction['type']> = Extract<AppAction, { type: T }>;

const CLIP_ID = 'clip-warp-a';
const TRACK_ID = 'track-alt-a';
const ALT_A = 'alt-a';
const ALT_B = 'alt-b';
const ALT_NEW = 'alt-new';

const PREV_WARP: WarpState = {
    enabled: false,
    markers: [{ id: 'wm-1', originalBeat: 0, warpedBeat: 0 }],
    stretchMode: 'repitch',
    originalTempo: 120,
};
const NEXT_WARP: WarpState = {
    enabled: true,
    markers: [{ id: 'wm-1', originalBeat: 0, warpedBeat: 1 }],
    stretchMode: 'phase-vocoder',
    originalTempo: 120,
};

function toEntry(action: AppAction, described: HandlerDescribeResult): HandlerSessionActionEntry {
    const entry: HandlerSessionActionEntry = {
        action,
        inverseAction: described.inverseAction ?? null,
        redoAction: described.redoAction,
    };
    return entry;
}

function sessionEntry(
    action: AppAction,
    inverseAction: AppAction | null | undefined,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    const entry: HandlerSessionActionEntry = { action, inverseAction: inverseAction ?? null, redoAction };
    return entry;
}

function seedEnvelope(enabled: boolean): void {
    gainEnvelopeStore.set({
        envelopes: {
            [CLIP_ID]: { clipId: CLIP_ID, enabled, points: [{ id: 'gp-1', beatOffset: 0, gainDb: -3 }] },
        },
    });
}

beforeEach(() => {
    trackStore.set({
        ...defaultTrackState,
        tracks: [
            TrackDummy.create({
                id: TRACK_ID,
                activeAlternativeId: ALT_A,
                clips: [ClipDummy.create({ id: CLIP_ID, trackId: TRACK_ID, type: 'audio' })],
                alternatives: [
                    { id: ALT_A, name: 'Alt A', clips: [] },
                    { id: ALT_B, name: 'Alt B', clips: [] },
                ],
            }),
        ],
    });
    warpStateStore.set({ states: { [CLIP_ID]: PREV_WARP } });
    gainEnvelopeStore.set({ envelopes: {} });
    groupCompingStore.set({ groups: [], activeGroupId: 'grp-before', defaultCrossfade: 0.125 });
});

afterEach(() => {
    trackStore.set(defaultTrackState);
    warpStateStore.set({ states: {} });
    gainEnvelopeStore.set({ envelopes: {} });
    groupCompingStore.set({ groups: [], activeGroupId: null, defaultCrossfade: 0.125 });
});

describe('setClipWarpState validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleSetClipWarpState.validateSessionEntry?.(entry);
    const forward = warpAction();
    const main = sessionEntry(
        forward,
        { type: 'setClipWarpState', payload: { clipId: CLIP_ID, warpState: PREV_WARP, expectedWarpState: NEXT_WARP } },
        { type: 'setClipWarpState', payload: { clipId: CLIP_ID, warpState: NEXT_WARP, expectedWarpState: PREV_WARP } }
    );

    function warpAction(overrides: Partial<PayloadOf<'setClipWarpState'>> = {}): ActionOf<'setClipWarpState'> {
        return { type: 'setClipWarpState', payload: { clipId: CLIP_ID, warpState: NEXT_WARP, ...overrides } };
    }

    it('is defined and accepts genuine main, normalized-legacy, guarded-forward, and null branches', () => {
        expect(handleSetClipWarpState.validateSessionEntry).toBeDefined();
        const mainAction = warpAction();
        const legacyAction = warpAction({ warpState: { ...NEXT_WARP, stretchMode: 'complex' } });
        const missingTarget: ActionOf<'setClipWarpState'> = {
            type: 'setClipWarpState',
            payload: { clipId: 'clip-missing', warpState: NEXT_WARP },
        };
        expect(validate(toEntry(mainAction, handleSetClipWarpState.describe(mainAction)))).toBe(true);
        expect(validate(toEntry(legacyAction, handleSetClipWarpState.describe(legacyAction)))).toBe(true);
        expect(validate(toEntry(missingTarget, handleSetClipWarpState.describe(missingTarget)))).toBe(true);
        expect(validate(sessionEntry(legacyAction, main.inverseAction, main.redoAction))).toBe(true);
        expect(
            validate(sessionEntry(warpAction({ expectedWarpState: PREV_WARP }), main.inverseAction, main.redoAction))
        ).toBe(true);
    });

    function warpPairEntry(
        inverseOverrides: Partial<PayloadOf<'setClipWarpState'>> = {},
        redoOverrides: Partial<PayloadOf<'setClipWarpState'>> = {}
    ): HandlerSessionActionEntry {
        return {
            action: forward,
            inverseAction: {
                type: 'setClipWarpState',
                payload: { clipId: CLIP_ID, warpState: PREV_WARP, expectedWarpState: NEXT_WARP, ...inverseOverrides },
            },
            redoAction: {
                type: 'setClipWarpState',
                payload: { clipId: CLIP_ID, warpState: NEXT_WARP, expectedWarpState: PREV_WARP, ...redoOverrides },
            },
        };
    }

    it('rejects forged leg types, cross-clip ids, missing or mismatched guards, and bad redo pairing', () => {
        const missingInverseGuard: HandlerSessionActionEntry = {
            action: forward,
            inverseAction: { type: 'setClipWarpState', payload: { clipId: CLIP_ID, warpState: PREV_WARP } },
            redoAction: main.redoAction,
        };
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(
                main.action,
                { type: 'setClipGainEnvelope', payload: { clipId: CLIP_ID, envelope: null } },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'toggleClipGainEnvelope',
                payload: { clipId: CLIP_ID },
            }),
            missingInverseGuard,
            warpPairEntry({ clipId: 'clip-other' }),
            warpPairEntry({ expectedWarpState: PREV_WARP }),
            warpPairEntry({}, { warpState: PREV_WARP, expectedWarpState: PREV_WARP }),
            warpPairEntry({}, { expectedWarpState: NEXT_WARP }),
            sessionEntry(
                { type: 'muteTrack', payload: { trackId: TRACK_ID, muted: true, expectedMuted: false } },
                main.inverseAction,
                main.redoAction
            ),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

describe('toggleClipGainEnvelope validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleToggleClipGainEnvelope.validateSessionEntry?.(entry);
    const forward: ActionOf<'toggleClipGainEnvelope'> = {
        type: 'toggleClipGainEnvelope',
        payload: { clipId: CLIP_ID },
    };

    function branchBEntry(enabled: boolean): HandlerSessionActionEntry {
        seedEnvelope(enabled);
        const action: ActionOf<'toggleClipGainEnvelope'> = {
            type: 'toggleClipGainEnvelope',
            payload: { clipId: CLIP_ID, expectedEnabled: enabled },
        };
        return toEntry(action, handleToggleClipGainEnvelope.describe(action));
    }

    it('is defined and accepts genuine Branch A and Branch B describe entries with guarded redo legs', () => {
        expect(handleToggleClipGainEnvelope.validateSessionEntry).toBeDefined();
        const branchA = toEntry(forward, handleToggleClipGainEnvelope.describe(forward));
        expect(branchA.inverseAction?.type).toBe('setClipGainEnvelope');
        expect(branchA.redoAction?.type).toBe('setClipGainEnvelope');
        expect(validate(branchA)).toBe(true);
        const guardedForward: ActionOf<'toggleClipGainEnvelope'> = {
            type: 'toggleClipGainEnvelope',
            payload: { clipId: CLIP_ID, expectedEnabled: false },
        };
        expect(validate({ ...branchA, action: guardedForward })).toBe(true);
        expect(validate(branchBEntry(false))).toBe(true);
        expect(validate(branchBEntry(true))).toBe(true);
    });

    it('rejects omitted redo, null inverse, unpaired guards, cross-clip legs, and wrong leg types', () => {
        const branchA = toEntry(forward, handleToggleClipGainEnvelope.describe(forward));
        const branchB = branchBEntry(false);
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(forward, null, branchA.redoAction),
            sessionEntry(branchA.action, branchA.inverseAction),
            sessionEntry(branchA.action, branchA.inverseAction, branchA.inverseAction ?? undefined),
            sessionEntry(
                branchA.action,
                { type: 'setClipGainEnvelope', payload: { clipId: CLIP_ID, envelope: null } },
                branchA.redoAction
            ),
            sessionEntry(
                branchA.action,
                {
                    type: 'setClipGainEnvelope',
                    payload: { clipId: 'clip-other', envelope: null, expectedEnvelope: null },
                },
                branchA.redoAction
            ),
            sessionEntry(branchA.action, branchB.inverseAction, branchA.redoAction),
            sessionEntry(branchB.action, branchB.inverseAction),
            sessionEntry(
                branchB.action,
                { type: 'toggleClipGainEnvelope', payload: { clipId: CLIP_ID, expectedEnabled: true } },
                { type: 'toggleClipGainEnvelope', payload: { clipId: CLIP_ID, expectedEnabled: true } }
            ),
            sessionEntry(
                branchB.action,
                { type: 'toggleClipGainEnvelope', payload: { clipId: CLIP_ID, expectedEnabled: false } },
                { type: 'toggleClipGainEnvelope', payload: { clipId: 'clip-other', expectedEnabled: true } }
            ),
            sessionEntry(
                { type: 'setAutomationLaneEnabled', payload: { laneId: 'lane-x', enabled: true } },
                branchB.inverseAction,
                branchB.redoAction
            ),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

function createCompAction(overrides: Partial<PayloadOf<'createCompGroup'>> = {}): ActionOf<'createCompGroup'> {
    return {
        type: 'createCompGroup',
        payload: { name: 'Lead Comp', trackIds: ['t-1', 't-2'], groupId: 'grp-new', ...overrides },
    };
}

describe('createCompGroup validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleCreateCompGroup.validateSessionEntry?.(entry);
    const forward = createCompAction();
    const main = sessionEntry(
        forward,
        {
            type: 'discardCreatedCompGroup',
            payload: { groupId: 'grp-new', expectedActiveGroupId: 'grp-new', replacementActiveGroupId: 'grp-before' },
        },
        { type: 'createCompGroup', payload: { ...forward.payload, expectedActiveGroupId: 'grp-before' } }
    );

    it('is defined and accepts genuine string/null replacement, null-branch, and guarded-forward shapes', () => {
        expect(handleCreateCompGroup.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleCreateCompGroup.describe(forward)))).toBe(true);
        groupCompingStore.set({ groups: [], activeGroupId: null, defaultCrossfade: 0.125 });
        const noPrevAction = createCompAction({ groupId: 'grp-null-prev' });
        const nullPrevDesc = handleCreateCompGroup.describe(noPrevAction);
        expect(validate(toEntry(noPrevAction, nullPrevDesc))).toBe(true);
        const noGroupId: ActionOf<'createCompGroup'> = {
            type: 'createCompGroup',
            payload: { name: 'No Id', trackIds: ['t-1'] },
        };
        expect(validate(toEntry(noGroupId, handleCreateCompGroup.describe(noGroupId)))).toBe(true);
        const guardedForward: HandlerSessionActionEntry = sessionEntry(
            createCompAction({ expectedActiveGroupId: 'grp-guard' }),
            main.inverseAction,
            main.redoAction
        );
        expect(validate(guardedForward)).toBe(true);
        expect(validate(main)).toBe(true);
    });

    it('rejects cross-type id/guard mismatches, spread mismatches, and missing guards or redo', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, forward, main.redoAction),
            sessionEntry(
                main.action,
                {
                    type: 'discardCreatedCompGroup',
                    payload: {
                        groupId: 'grp-other',
                        expectedActiveGroupId: 'grp-new',
                        replacementActiveGroupId: 'grp-before',
                    },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'discardCreatedCompGroup',
                    payload: {
                        groupId: 'grp-new',
                        expectedActiveGroupId: 'grp-before',
                        replacementActiveGroupId: 'grp-before',
                    },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'discardCreatedCompGroup',
                    payload: {
                        groupId: 'grp-new',
                        expectedActiveGroupId: 'grp-new',
                        replacementActiveGroupId: 'grp-other',
                    },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'createCompGroup',
                payload: { ...forward.payload, groupId: 'grp-other', expectedActiveGroupId: 'grp-before' },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'createCompGroup',
                payload: { ...forward.payload, name: 'Other', expectedActiveGroupId: 'grp-before' },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'createCompGroup',
                payload: { ...forward.payload, trackIds: ['t-1'], expectedActiveGroupId: 'grp-before' },
            }),
            sessionEntry(createCompAction({ groupId: undefined }), main.inverseAction, main.redoAction),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

function createAltAction(
    overrides: Partial<PayloadOf<'createTrackAlternative'>> = {}
): ActionOf<'createTrackAlternative'> {
    return {
        type: 'createTrackAlternative',
        payload: { trackId: TRACK_ID, name: 'Alt C', duplicateActive: true, ...overrides },
    };
}

describe('createTrackAlternative validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleCreateTrackAlternative.validateSessionEntry?.(entry);
    const forward = createAltAction({ alternativeId: ALT_NEW });
    const main = sessionEntry(
        forward,
        {
            type: 'deleteTrackAlternative',
            payload: {
                trackId: TRACK_ID,
                alternativeId: ALT_NEW,
                fallbackAlternativeId: ALT_A,
                expectedActiveAlternativeId: ALT_NEW,
            },
        },
        { type: 'createTrackAlternative', payload: { ...forward.payload, expectedActiveAlternativeId: ALT_A } }
    );

    it('is defined and accepts genuine minted-id, preassigned-id, and null branches', () => {
        expect(handleCreateTrackAlternative.validateSessionEntry).toBeDefined();
        const mintedAction = createAltAction();
        const mintedDesc = handleCreateTrackAlternative.describe(mintedAction);
        expect(validate(toEntry(mintedAction, mintedDesc))).toBe(true);
        expect(validate(toEntry(forward, handleCreateTrackAlternative.describe(forward)))).toBe(true);
        const missingTrack = createAltAction({ trackId: 'track-missing' });
        expect(validate(toEntry(missingTrack, handleCreateTrackAlternative.describe(missingTrack)))).toBe(true);
        expect(validate(main)).toBe(true);
    });

    it('rejects cross-target legs, mismatched new/fallback ids, missing guards, and redo mistakes', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, main.redoAction, main.redoAction),
            sessionEntry(
                main.action,
                { type: 'deleteTrackAlternative', payload: { ...payloadOfDelete(main), trackId: 'track-other' } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: TRACK_ID,
                        alternativeId: ALT_A,
                        fallbackAlternativeId: ALT_A,
                        expectedActiveAlternativeId: ALT_NEW,
                    },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'deleteTrackAlternative',
                    payload: { trackId: TRACK_ID, alternativeId: ALT_NEW, fallbackAlternativeId: ALT_A },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'deleteTrackAlternative',
                    payload: {
                        trackId: TRACK_ID,
                        alternativeId: ALT_NEW,
                        fallbackAlternativeId: ALT_B,
                        expectedActiveAlternativeId: ALT_NEW,
                    },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'createTrackAlternative',
                payload: { ...forward.payload, duplicateActive: false, expectedActiveAlternativeId: ALT_A },
            }),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

function payloadOfDelete(entry: HandlerSessionActionEntry): PayloadOf<'deleteTrackAlternative'> {
    if (entry.inverseAction?.type !== 'deleteTrackAlternative') {
        throw new Error('Expected deleteTrackAlternative inverse');
    }
    return entry.inverseAction.payload;
}

describe('renameTrackAlternative validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleRenameTrackAlternative.validateSessionEntry?.(entry);
    const forward: ActionOf<'renameTrackAlternative'> = {
        type: 'renameTrackAlternative',
        payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'New Name' },
    };
    const main = sessionEntry(
        forward,
        {
            type: 'renameTrackAlternative',
            payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'Alt A', expectedName: 'New Name' },
        },
        {
            type: 'renameTrackAlternative',
            payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'New Name', expectedName: 'Alt A' },
        }
    );

    it('is defined and accepts genuine main and null branches', () => {
        expect(handleRenameTrackAlternative.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleRenameTrackAlternative.describe(forward)))).toBe(true);
        const missing = { ...forward, payload: { ...forward.payload, alternativeId: 'alt-missing' } };
        expect(validate(toEntry(missing, handleRenameTrackAlternative.describe(missing)))).toBe(true);
        expect(validate(main)).toBe(true);
    });

    it('rejects wrong targets, unpaired names/guards, wrong types, and missing redo', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, main.redoAction, main.redoAction),
            sessionEntry(
                main.action,
                {
                    type: 'renameTrackAlternative',
                    payload: { trackId: 'track-x', alternativeId: ALT_A, name: 'Alt A', expectedName: 'New Name' },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'renameTrackAlternative',
                    payload: { trackId: TRACK_ID, alternativeId: ALT_B, name: 'Alt A', expectedName: 'New Name' },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'renameTrackAlternative',
                    payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'Alt A', expectedName: 'Alt A' },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'renameTrackAlternative',
                payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'Alt A', expectedName: 'Alt A' },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'renameTrackAlternative',
                payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'New Name', expectedName: 'Other' },
            }),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

describe('switchTrackAlternative validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleSwitchTrackAlternative.validateSessionEntry?.(entry);
    const forward: ActionOf<'switchTrackAlternative'> = {
        type: 'switchTrackAlternative',
        payload: { trackId: TRACK_ID, alternativeId: ALT_B },
    };
    const main = sessionEntry(
        forward,
        {
            type: 'switchTrackAlternative',
            payload: { trackId: TRACK_ID, alternativeId: ALT_A, expectedActiveAlternativeId: ALT_B },
        },
        {
            type: 'switchTrackAlternative',
            payload: { trackId: TRACK_ID, alternativeId: ALT_B, expectedActiveAlternativeId: ALT_A },
        }
    );

    it('is defined and accepts genuine main, null, and equal-target describe branches', () => {
        expect(handleSwitchTrackAlternative.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleSwitchTrackAlternative.describe(forward)))).toBe(true);
        const missing = { ...forward, payload: { ...forward.payload, trackId: 'track-missing' } };
        expect(validate(toEntry(missing, handleSwitchTrackAlternative.describe(missing)))).toBe(true);
        const sameTarget: ActionOf<'switchTrackAlternative'> = {
            type: 'switchTrackAlternative',
            payload: { trackId: TRACK_ID, alternativeId: ALT_A },
        };
        expect(validate(toEntry(sameTarget, handleSwitchTrackAlternative.describe(sameTarget)))).toBe(true);
    });

    it('rejects wrong targets, broken active-alternative swap, wrong types, and redo mistakes', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(
                main.action,
                { type: 'renameTrackAlternative', payload: { trackId: TRACK_ID, alternativeId: ALT_A, name: 'Alt A' } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'switchTrackAlternative',
                    payload: { trackId: TRACK_ID, alternativeId: ALT_A, expectedActiveAlternativeId: ALT_A },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'switchTrackAlternative',
                payload: { trackId: TRACK_ID, alternativeId: ALT_A, expectedActiveAlternativeId: ALT_A },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'switchTrackAlternative',
                payload: { trackId: TRACK_ID, alternativeId: ALT_B, expectedActiveAlternativeId: ALT_B },
            }),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});
