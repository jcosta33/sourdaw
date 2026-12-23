import { describe, expect, it } from 'vitest';

import { dbToGain, VCA_MAX_GAIN } from '#/utils/audioLevelLaw';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import {
    isAssignToVcaSessionEntry,
    isCreateVcaGroupSessionEntry,
    isRemoveFromVcaSessionEntry,
    isRestoreLegacyVcaStatePayload,
    isSetVcaGainSessionEntry,
} from '../isLegacyVcaSessionEntry';

function emptyPatch() {
    return { groupRows: [], groupGains: [], groupMemberships: [], trackMemberships: [] };
}

function invert(payload: Record<string, unknown>) {
    const groupRows = (payload.groupRows as Array<Record<string, unknown>>).map((row) => ({
        groupId: row.groupId,
        expected: row.replacement,
        replacement: row.expected,
    }));
    const groupGains = (payload.groupGains as Array<Record<string, unknown>>).map((gain) => ({
        groupId: gain.groupId,
        expectedGain: gain.replacementGain,
        replacementGain: gain.expectedGain,
    }));
    const groupMemberships = (payload.groupMemberships as Array<Record<string, unknown>>).map((patch) => ({
        groupId: patch.groupId,
        trackId: patch.trackId,
        expectedIndices: [...(patch.replacementIndices as number[])],
        replacementIndices: [...(patch.expectedIndices as number[])],
    }));
    const trackMemberships = (payload.trackMemberships as Array<Record<string, unknown>>).map((patch) => ({
        trackId: patch.trackId,
        expectedVcaGroupId: patch.replacementVcaGroupId,
        replacementVcaGroupId: patch.expectedVcaGroupId,
    }));
    return { groupRows, groupGains, groupMemberships, trackMemberships };
}

describe('isRestoreLegacyVcaStatePayload', () => {
    it('accepts well-formed row, gain, groupMembership, and trackMembership patches', () => {
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupGains: [{ groupId: 'vca-a', expectedGain: 0.5, replacementGain: 1 }],
            })
        ).toBe(true);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupRows: [
                    {
                        groupId: 'vca-new',
                        expected: {
                            group: { id: 'vca-new', name: 'Drums', gain: 1, muted: false, trackIds: ['t1'] },
                            index: 0,
                        },
                        replacement: null,
                    },
                ],
                groupMemberships: [{ groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [0] }],
                trackMemberships: [{ trackId: 't1', expectedVcaGroupId: 'vca-new', replacementVcaGroupId: 'vca-a' }],
            })
        ).toBe(true);
    });

    it('rejects empty, out-of-bounds, duplicate, unordered, no-op, and mismatched payloads', () => {
        expect(isRestoreLegacyVcaStatePayload(emptyPatch())).toBe(false);
        expect(isRestoreLegacyVcaStatePayload({ ...emptyPatch(), extra: 1 })).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupGains: [{ groupId: 'vca-a', expectedGain: VCA_MAX_GAIN + 0.1, replacementGain: 1 }],
            })
        ).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupGains: [{ groupId: 'vca-a', expectedGain: 1, replacementGain: 1 }],
            })
        ).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupMemberships: [
                    { groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [2, 1] },
                ],
            })
        ).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupMemberships: [
                    { groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [0] },
                    { groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [1] },
                ],
            })
        ).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                groupRows: [
                    {
                        groupId: 'vca-new',
                        expected: {
                            group: { id: 'wrong', name: 'Drums', gain: 1, muted: false, trackIds: [] },
                            index: 0,
                        },
                        replacement: null,
                    },
                ],
            })
        ).toBe(false);
        expect(
            isRestoreLegacyVcaStatePayload({
                ...emptyPatch(),
                trackMemberships: [{ trackId: 't1', expectedVcaGroupId: 'vca-a', replacementVcaGroupId: 'vca-a' }],
            })
        ).toBe(false);
    });
});

describe('VCA whole-entry validators', () => {
    it('validates setVcaGain for linear, gainDb, and deltaDb and rejects dual/mismatched fields', () => {
        const linearInv = {
            ...emptyPatch(),
            groupGains: [{ groupId: 'vca-a', expectedGain: 0.75, replacementGain: 1 }],
        };
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.75 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: linearInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(linearInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);

        const clampedInv = {
            ...emptyPatch(),
            groupGains: [{ groupId: 'vca-a', expectedGain: VCA_MAX_GAIN, replacementGain: 1 }],
        };
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 9 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: clampedInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(clampedInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);

        const dbTarget = dbToGain(-6);
        const dbInv = {
            ...emptyPatch(),
            groupGains: [{ groupId: 'vca-a', expectedGain: dbTarget, replacementGain: 1 }],
        };
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gainDb: -6 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: dbInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(dbInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);

        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.75, gainDb: -2.5 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: linearInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(linearInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.5 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: linearInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(linearInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const deltaInv = {
            ...emptyPatch(),
            groupGains: [{ groupId: 'vca-a', expectedGain: dbToGain(-3), replacementGain: 1 }],
        };
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', deltaDb: -3 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: deltaInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(deltaInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', deltaDb: -6 } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: deltaInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(deltaInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const halfInv = {
            ...emptyPatch(),
            groupGains: [{ groupId: 'vca-a', expectedGain: 0.5, replacementGain: 1 }],
        };
        expect(
            isSetVcaGainSessionEntry({
                action: {
                    type: 'setVcaGain',
                    payload: { vcaGroupId: 'vca-a', gain: 0.5, gainDb: undefined, deltaDb: undefined },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: halfInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(halfInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);
        expect(
            isSetVcaGainSessionEntry({
                action: { type: 'setVcaGain', payload: { vcaGroupId: 'vca-a', gain: 0.5, extra: undefined } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: halfInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(halfInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);
    });

    it('validates createVcaGroup and rejects wrong gain, name, or non-subsequence trackIds', () => {
        const inv = {
            ...emptyPatch(),
            groupRows: [
                {
                    groupId: 'vca-new',
                    expected: {
                        group: { id: 'vca-new', name: 'Drums', gain: 1, muted: false, trackIds: ['t1'] },
                        index: 1,
                    },
                    replacement: null,
                },
            ],
            groupMemberships: [{ groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [0] }],
            trackMemberships: [{ trackId: 't1', expectedVcaGroupId: 'vca-new', replacementVcaGroupId: 'vca-a' }],
        };
        expect(
            isCreateVcaGroupSessionEntry({
                action: {
                    type: 'createVcaGroup',
                    payload: { name: 'Drums', trackIds: ['t1', 'missing'], vcaGroupId: 'vca-new' },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: inv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(inv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);

        expect(
            isCreateVcaGroupSessionEntry({
                action: {
                    type: 'createVcaGroup',
                    payload: { name: 'Other', trackIds: ['t1'], vcaGroupId: 'vca-new' },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: inv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(inv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const firstRow = inv.groupRows[0];
        if (!firstRow) {
            throw new Error('Expected group row fixture');
        }
        const wrongGain = {
            ...inv,
            groupRows: [
                {
                    ...firstRow,
                    expected: {
                        ...firstRow.expected,
                        group: { ...firstRow.expected.group, gain: 0.5 },
                    },
                },
            ],
        };
        expect(
            isCreateVcaGroupSessionEntry({
                action: {
                    type: 'createVcaGroup',
                    payload: { name: 'Drums', trackIds: ['t1'], vcaGroupId: 'vca-new' },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: wrongGain },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(wrongGain) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const reversedInv = {
            ...emptyPatch(),
            groupRows: [
                {
                    groupId: 'vca-new',
                    expected: {
                        group: { id: 'vca-new', name: 'Drums', gain: 1, muted: false, trackIds: ['t2', 't1'] },
                        index: 1,
                    },
                    replacement: null,
                },
            ],
        };
        expect(
            isCreateVcaGroupSessionEntry({
                action: {
                    type: 'createVcaGroup',
                    payload: { name: 'Drums', trackIds: ['t1', 't2'], vcaGroupId: 'vca-new' },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: reversedInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(reversedInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const unknownTrackInv = {
            ...emptyPatch(),
            groupRows: [
                {
                    groupId: 'vca-new',
                    expected: {
                        group: { id: 'vca-new', name: 'Drums', gain: 1, muted: false, trackIds: ['t3'] },
                        index: 1,
                    },
                    replacement: null,
                },
            ],
        };
        expect(
            isCreateVcaGroupSessionEntry({
                action: {
                    type: 'createVcaGroup',
                    payload: { name: 'Drums', trackIds: ['t1', 't2'], vcaGroupId: 'vca-new' },
                },
                inverseAction: { type: 'restoreLegacyVcaState', payload: unknownTrackInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(unknownTrackInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);
    });

    it('validates assignToVca and removeFromVca ownership constraints', () => {
        const assignInv = {
            ...emptyPatch(),
            groupMemberships: [
                { groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [0] },
                { groupId: 'vca-b', trackId: 't1', expectedIndices: [0], replacementIndices: [] },
            ],
            trackMemberships: [{ trackId: 't1', expectedVcaGroupId: 'vca-b', replacementVcaGroupId: 'vca-a' }],
        };
        expect(
            isAssignToVcaSessionEntry({
                action: { type: 'assignToVca', payload: { trackId: 't1', vcaGroupId: 'vca-b' } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: assignInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(assignInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);
        expect(
            isAssignToVcaSessionEntry({
                action: { type: 'assignToVca', payload: { trackId: 't2', vcaGroupId: 'vca-b' } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: assignInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(assignInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);

        const removeInv = {
            ...emptyPatch(),
            groupMemberships: [{ groupId: 'vca-a', trackId: 't1', expectedIndices: [], replacementIndices: [0] }],
            trackMemberships: [{ trackId: 't1', expectedVcaGroupId: null, replacementVcaGroupId: 'vca-a' }],
        };
        expect(
            isRemoveFromVcaSessionEntry({
                action: { type: 'removeFromVca', payload: { trackId: 't1' } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: removeInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(removeInv) },
            } as HandlerSessionActionEntry)
        ).toBe(true);
        expect(
            isRemoveFromVcaSessionEntry({
                action: { type: 'removeFromVca', payload: { trackId: 't1' } },
                inverseAction: { type: 'restoreLegacyVcaState', payload: assignInv },
                redoAction: { type: 'restoreLegacyVcaState', payload: invert(assignInv) },
            } as HandlerSessionActionEntry)
        ).toBe(false);
    });
});
