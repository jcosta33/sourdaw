import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    setTrackPan: vi.fn(),
    updateDeviceParam: vi.fn(),
    applySoloLogic: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        setTrackPan: mocks.setTrackPan,
        updateDeviceParam: mocks.updateDeviceParam,
    };
});

vi.mock('../../../useCases/toggleTrackState/applySoloLogic', () => ({
    applySoloLogic: mocks.applySoloLogic,
}));

import { createTrack } from '../../../models/Track';
import { isExactTrackSnapshot } from '../../../stores/isExactTrackSnapshot';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { defaultVcaGroupState, vcaGroupStore } from '../../../stores/vcaGroupStore';
import { setTrackPan } from '../../../useCases/setTrackGainPan/setTrackPan';
import { setSoloSafe } from '../../../useCases/toggleTrackState/setSoloSafe';
import { toggleChordTrackFollow } from '../../../useCases/toggleTrackState/toggleChordTrackFollow';
import { toggleSoloSafe } from '../../../useCases/toggleTrackState/toggleSoloSafe';
import { assignToVca } from '../../../useCases/vca/assignToVca';
import { createVcaGroup } from '../../../useCases/vca/createVcaGroup';
import { isRestoreTrackSessionPayload } from '../../restore/isRestoreTrackSessionPayload';
import { handleAssignToVca } from '../../vca/handleAssignToVca';
import { handleCreateVcaGroup } from '../../vca/handleCreateVcaGroup';
import { handleRestoreLegacyVcaState } from '../../vca/handleRestoreLegacyVcaState';
import { handleRemoveTrack } from '../handleRemoveTrack';
import { handleSetMidiOutput } from '../handleSetMidiOutput';
import { handleSetTrackPan } from '../handleSetTrackPan';
import { handleRestoreMidiOutput } from '../restoreMidiOutput';
import { handleRestoreSoloSafe } from '../restoreSoloSafe';
import { handleSetSoloSafe } from '../setSoloSafe';
import { handleToggleSoloSafe } from '../toggleSoloSafe';

describe('Canonical VCA guards on audio/MIDI-only track writers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vcaGroupStore.set(defaultVcaGroupState);
        trackStore.set({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 't1', name: 'Synth', kind: 'midi' }),
                createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }),
            ],
        });
    });

    it('blocks pan, soloSafe, MIDI output, and chord-track follow mutations on VCA tracks', async () => {
        setTrackPan('vca-1', 25);
        expect(mocks.setTrackPan).not.toHaveBeenCalled();

        const panAction = { type: 'setTrackPan', payload: { trackId: 'vca-1', pan: 25, expectedPan: 0 } } as const;
        expect(handleSetTrackPan.validate?.(panAction, { actions: [panAction], actionIndex: 0 })).toBe(false);
        expect(handleSetTrackPan.isNoop?.(panAction)).toBe(true);
        expect(handleSetTrackPan.describe(panAction).inverseAction).toBeNull();
        expect(await handleSetTrackPan.execute(panAction)).toEqual({ status: 'no-write' });

        expect(setSoloSafe({ trackId: 'vca-1', soloSafe: true })).toBe(false);
        toggleSoloSafe('vca-1');
        expect(mocks.applySoloLogic).not.toHaveBeenCalled();

        const setSoloSafeAction = { type: 'setSoloSafe', payload: { trackId: 'vca-1', soloSafe: true } } as const;
        expect(handleSetSoloSafe.isNoop?.(setSoloSafeAction)).toBe(true);
        expect(handleSetSoloSafe.describe(setSoloSafeAction).inverseAction).toBeNull();
        expect(await handleSetSoloSafe.execute(setSoloSafeAction)).toEqual({ status: 'no-write' });

        const toggleSoloSafeAction = { type: 'toggleSoloSafe', payload: { trackId: 'vca-1' } } as const;
        expect(handleToggleSoloSafe.describe(toggleSoloSafeAction).inverseAction).toBeNull();
        expect(await handleToggleSoloSafe.execute(toggleSoloSafeAction)).toEqual({ status: 'no-write' });
        expect(
            await handleRestoreSoloSafe.execute({
                type: 'restoreSoloSafe',
                payload: { trackId: 'vca-1', expected: false, replacement: true },
            })
        ).toEqual({ status: 'conflict' });

        const midiOutFromVca = {
            type: 'setMidiOutput',
            payload: { trackId: 'vca-1', destinationTrackId: 't1' },
        } as const;
        expect(handleSetMidiOutput.isNoop?.(midiOutFromVca)).toBe(true);
        expect(handleSetMidiOutput.describe(midiOutFromVca).inverseAction).toBeNull();
        expect(await handleSetMidiOutput.execute(midiOutFromVca)).toEqual({ status: 'no-write' });

        const midiOutToVca = {
            type: 'setMidiOutput',
            payload: { trackId: 't1', destinationTrackId: 'vca-1' },
        } as const;
        expect(handleSetMidiOutput.isNoop?.(midiOutToVca)).toBe(true);
        expect(handleSetMidiOutput.describe(midiOutToVca).inverseAction).toBeNull();
        expect(await handleSetMidiOutput.execute(midiOutToVca)).toEqual({ status: 'no-write' });
        expect(
            await handleSetMidiOutput.execute({
                type: 'setMidiOutput',
                payload: { trackId: 'missing-track', destinationTrackId: 't1' },
            })
        ).toEqual({ status: 'no-write' });
        expect(
            await handleRestoreMidiOutput.execute({
                type: 'restoreMidiOutput',
                payload: { trackId: 'vca-1', expected: null, replacement: 't1' },
            })
        ).toEqual({ status: 'conflict' });

        toggleChordTrackFollow('vca-1');

        const vca = trackStore.value?.tracks.find((track) => track.id === 'vca-1');
        expect(vca?.pan).toBe(0);
        expect(vca?.soloSafe).toBe(false);
        expect(vca?.midiOutputTrackId).toBeNull();
        expect(vca?.followChordTrack).toBe(false);
        expect(isExactTrackSnapshot(vca, 'vca-1')).toBe(true);

        const removeInverse = handleRemoveTrack.describe({
            type: 'removeTrack',
            payload: { trackId: 'vca-1' },
        }).inverseAction;
        expect(removeInverse?.type).toBe('restoreTrack');
        if (removeInverse?.type !== 'restoreTrack') {
            throw new Error('expected restoreTrack inverse');
        }
        expect(isRestoreTrackSessionPayload(removeInverse.payload)).toBe(true);
    });

    it('refuses canonical vca tracks in legacy createVcaGroup, assignToVca, and restoreLegacyVcaState', async () => {
        const group = createVcaGroup('Legacy Drums', ['t1', 'vca-1'], 'legacy-vca-1');
        expect(group.trackIds).toEqual(['t1']);
        expect(trackStore.value?.tracks.find((track) => track.id === 't1')?.vcaGroupId).toBe('legacy-vca-1');
        expect(trackStore.value?.tracks.find((track) => track.id === 'vca-1')?.vcaGroupId).toBeNull();

        expect(assignToVca('vca-1', 'legacy-vca-1')).toBe(false);
        expect(trackStore.value?.tracks.find((track) => track.id === 'vca-1')?.vcaGroupId).toBeNull();

        const assignAction = {
            type: 'assignToVca',
            payload: { trackId: 'vca-1', vcaGroupId: 'legacy-vca-1' },
        } as const;
        expect(handleAssignToVca.isNoop?.(assignAction)).toBe(true);
        expect(handleAssignToVca.describe(assignAction).inverseAction).toBeNull();
        expect(await handleAssignToVca.execute(assignAction)).toEqual({ status: 'no-write' });

        const createAction = {
            type: 'createVcaGroup' as const,
            payload: { name: 'Legacy Second', trackIds: ['t1', 'vca-1'], vcaGroupId: 'legacy-vca-2' },
        };
        const describedCreate = handleCreateVcaGroup.describe(createAction);
        expect(describedCreate.inverseAction?.type).toBe('restoreLegacyVcaState');
        await handleCreateVcaGroup.execute(createAction);
        expect(vcaGroupStore.value?.groups.find((g) => g.id === 'legacy-vca-2')?.trackIds).toEqual(['t1']);
        expect(trackStore.value?.tracks.find((track) => track.id === 'vca-1')?.vcaGroupId).toBeNull();

        expect(
            await handleRestoreLegacyVcaState.execute({
                type: 'restoreLegacyVcaState',
                payload: {
                    groupRows: [],
                    groupGains: [],
                    groupMemberships: [],
                    trackMemberships: [
                        { trackId: 'vca-1', expectedVcaGroupId: null, replacementVcaGroupId: 'legacy-vca-1' },
                    ],
                },
            })
        ).toEqual({ status: 'conflict' });

        const vca = trackStore.value?.tracks.find((track) => track.id === 'vca-1');
        expect(vca?.vcaGroupId).toBeNull();
        expect(isExactTrackSnapshot(vca, 'vca-1')).toBe(true);
    });
});
