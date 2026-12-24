import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    applySoloLogic: vi.fn(),
    getTrackStrip: vi.fn(() => undefined),
    rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
    projectTrackToLiveStrip: vi.fn(),
    refreshToasterPadBindings: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    setTrackOutput: vi.fn(),
    removeTrackStrip: vi.fn(),
    removeBusStrip: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    hostsPadOutputs: vi.fn(() => false),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        getTrackStrip: mocks.getTrackStrip,
        rearmCommittedTrackInputMonitoring: mocks.rearmCommittedTrackInputMonitoring,
        setTrackMute: mocks.setTrackMute,
        setTrackSoloGate: mocks.setTrackSoloGate,
        setTrackGain: mocks.setTrackGain,
        setTrackVcaMultiplier: mocks.setTrackVcaMultiplier,
        setTrackOutput: mocks.setTrackOutput,
        removeTrackStrip: mocks.removeTrackStrip,
        removeBusStrip: mocks.removeBusStrip,
        stopTrackInputMonitoring: mocks.stopTrackInputMonitoring,
        hostsPadOutputs: mocks.hostsPadOutputs,
    };
});

vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
}));

vi.mock('../../../useCases/refreshToasterPadBindings', () => ({
    refreshToasterPadBindings: mocks.refreshToasterPadBindings,
}));

vi.mock('../../../useCases/toggleTrackState/applySoloLogic', () => ({
    applySoloLogic: mocks.applySoloLogic,
}));

import { createTrack } from '../../../models/Track';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { handleRemoveTrack } from '../../track/handleRemoveTrack';
import { handleRestoreTrack } from '../handleRestoreTrack';
import { isRestoreTrackSessionPayload } from '../isRestoreTrackSessionPayload';

describe('Canonical VCA track removeTrack -> restoreTrack (Undo)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set(defaultTrackState);
    });

    it('restores member vcaGroupId assignments and re-applies solo/mute cascade on undo', async () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const snare = { ...createTrack({ id: 'snare', name: 'Snare', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const bass = createTrack({ id: 'bass', name: 'Bass', kind: 'audio' });
        const vca = { ...createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }), gain: 0.6, muted: true };
        trackStore.set({ ...defaultTrackState, tracks: [kick, snare, bass, vca] });

        const removeAction = { type: 'removeTrack', payload: { trackId: 'vca-1' } } as const;
        const described = handleRemoveTrack.describe(removeAction);
        const inverse = described.inverseAction;
        expect(inverse?.type).toBe('restoreTrack');
        if (!inverse || inverse.type !== 'restoreTrack') {
            throw new Error('expected restoreTrack inverse');
        }
        expect(inverse.payload.vcaMemberPatches).toEqual([
            { trackId: 'kick', expectedVcaGroupId: null, replacementVcaGroupId: 'vca-1' },
            { trackId: 'snare', expectedVcaGroupId: null, replacementVcaGroupId: 'vca-1' },
        ]);
        expect(isRestoreTrackSessionPayload(inverse.payload)).toBe(true);

        const removeResult = handleRemoveTrack.execute(removeAction);
        expect(removeResult && !(removeResult instanceof Promise) ? removeResult.status : null).toBe('written');
        expect(trackStore.value?.tracks.find((t) => t.id === 'kick')?.vcaGroupId).toBeNull();
        expect(trackStore.value?.tracks.find((t) => t.id === 'snare')?.vcaGroupId).toBeNull();

        mocks.applySoloLogic.mockClear();
        const restoreResult = handleRestoreTrack.execute(inverse);
        expect(restoreResult && !(restoreResult instanceof Promise) ? restoreResult.status : null).toBe('written');
        expect(trackStore.value?.tracks.find((t) => t.id === 'vca-1')?.kind).toBe('vca');
        expect(trackStore.value?.tracks.find((t) => t.id === 'kick')?.vcaGroupId).toBe('vca-1');
        expect(trackStore.value?.tracks.find((t) => t.id === 'snare')?.vcaGroupId).toBe('vca-1');
        expect(trackStore.value?.tracks.find((t) => t.id === 'bass')?.vcaGroupId).toBeNull();

        if (restoreResult && !(restoreResult instanceof Promise)) {
            await restoreResult.afterCommit?.();
        }
        expect(mocks.setTrackVcaMultiplier).toHaveBeenCalledWith('kick', 0.6);
        expect(mocks.setTrackVcaMultiplier).toHaveBeenCalledWith('snare', 0.6);
        expect(mocks.applySoloLogic).toHaveBeenCalledTimes(1);
    });

    it('conflicts on undo if a former member was reassigned to another VCA before restore', async () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const vca1 = createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });
        const vca2 = createTrack({ id: 'vca-2', name: 'Other VCA', kind: 'vca' });
        trackStore.set({ ...defaultTrackState, tracks: [kick, vca1, vca2] });

        const removeAction = { type: 'removeTrack', payload: { trackId: 'vca-1' } } as const;
        const inverse = handleRemoveTrack.describe(removeAction).inverseAction;
        if (!inverse || inverse.type !== 'restoreTrack') {
            throw new Error('expected restoreTrack inverse');
        }
        await handleRemoveTrack.execute(removeAction);

        // Collaborator reassigns kick to vca-2 before undo runs.
        const afterRemove = trackStore.value!;
        trackStore.set({
            ...afterRemove,
            tracks: afterRemove.tracks.map((track) =>
                track.id === 'kick' ? { ...track, vcaGroupId: 'vca-2' } : track
            ),
        });

        expect(handleRestoreTrack.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(false);
        expect(await handleRestoreTrack.execute(inverse)).toEqual({ status: 'conflict' });
        expect(trackStore.value?.tracks.find((t) => t.id === 'kick')?.vcaGroupId).toBe('vca-2');
    });

    it('rejects tampered vcaMemberPatches that target another VCA id or non-null expectedVcaGroupId', () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const vca = createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });
        trackStore.set({ ...defaultTrackState, tracks: [kick, vca] });

        const inverse = handleRemoveTrack.describe({
            type: 'removeTrack',
            payload: { trackId: 'vca-1' },
        }).inverseAction;
        if (!inverse || inverse.type !== 'restoreTrack') {
            throw new Error('expected restoreTrack inverse');
        }
        expect(
            isRestoreTrackSessionPayload({
                ...inverse.payload,
                vcaMemberPatches: [{ trackId: 'kick', expectedVcaGroupId: null, replacementVcaGroupId: 'vca-other' }],
            })
        ).toBe(false);
        expect(
            isRestoreTrackSessionPayload({
                ...inverse.payload,
                vcaMemberPatches: [
                    { trackId: 'kick', expectedVcaGroupId: 'vca-other', replacementVcaGroupId: 'vca-1' },
                ],
            })
        ).toBe(false);
    });
});
