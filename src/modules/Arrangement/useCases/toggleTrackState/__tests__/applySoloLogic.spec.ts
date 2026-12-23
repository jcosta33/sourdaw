import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { applySoloLogic } from '../applySoloLogic';

import type { ApplySoloLogicInput, ApplySoloLogicOutput } from '../../../services/applySoloLogic';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
    calculateSoloLogic: vi.fn(),
    soloModeStore: { value: null as { soloMode: 'sip' | 'pfl' } | null },
}));

vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    hostsPadOutputs: (await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()).hostsPadOutputs,
    setTrackGain: mocks.setTrackGain,
    setTrackMute: mocks.setTrackMute,
    setTrackSoloGate: mocks.setTrackSoloGate,
}));

vi.mock('../../../stores/soloModeStore', () => ({
    soloModeStore: mocks.soloModeStore,
}));

vi.mock('../../../services/applySoloLogic', () => ({
    applySoloLogic: mocks.calculateSoloLogic,
}));

describe('applySoloLogic use case', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.soloModeStore.value = { soloMode: 'pfl' };
    });

    it('reads track and solo mode state, applies the calculation, and persists unity holds', () => {
        const track = TrackDummy.create({ id: 't1', gain: 0.5, soloed: true });
        const state = { tracks: [track], selectedTrackId: null };
        const firstResult: ApplySoloLogicOutput = {
            actions: [
                { type: 'setGain', trackId: 't1', gain: 1 },
                { type: 'setMute', trackId: 't1', muted: false },
            ],
            unityHeldTrackIds: new Set(['t1']),
            soloGatedTrackIds: new Set(),
            withheldPadTrackIds: new Set(),
        };
        const secondResult: ApplySoloLogicOutput = {
            actions: [{ type: 'setGain', trackId: 't1', gain: 0.5 }],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(),
            withheldPadTrackIds: new Set(),
        };
        mocks.getTrackStoreState.mockReturnValue(state);
        mocks.calculateSoloLogic.mockReturnValueOnce(firstResult).mockReturnValueOnce(secondResult);

        applySoloLogic();
        applySoloLogic();

        expect(mocks.calculateSoloLogic).toHaveBeenNthCalledWith(1, {
            tracks: state.tracks,
            soloMode: 'pfl',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['t1']),
        } satisfies ApplySoloLogicInput);
        expect(mocks.calculateSoloLogic).toHaveBeenNthCalledWith(2, {
            tracks: state.tracks,
            soloMode: 'pfl',
            unityHeldTrackIds: new Set(['t1']),
            liveStripTrackIds: new Set(['t1']),
        } satisfies ApplySoloLogicInput);
        expect(mocks.setTrackGain).toHaveBeenNthCalledWith(1, 't1', 1);
        expect(mocks.setTrackMute).toHaveBeenNthCalledWith(1, 't1', false);
        expect(mocks.setTrackGain).toHaveBeenNthCalledWith(2, 't1', 0.5);
    });

    it('keeps a strip owed when it was not asked to give the gain back', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 't1' }), TrackDummy.create({ id: 't2' })],
            selectedTrackId: null,
        });
        const plan = (actions: ApplySoloLogicOutput['actions'], unityHeldTrackIds: string[]) => ({
            actions,
            unityHeldTrackIds: new Set(unityHeldTrackIds),
            soloGatedTrackIds: new Set<string>(),
            withheldPadTrackIds: new Set<string>(),
        });
        mocks.calculateSoloLogic
            .mockReturnValueOnce(plan([{ type: 'setGain', trackId: 't1', gain: 1 }], ['t1']))
            .mockReturnValueOnce(plan([{ type: 'setGain', trackId: 't1', gain: 0.5 }], []))
            .mockReturnValueOnce(plan([], []));

        applySoloLogic({ resetSavedGains: true });
        applySoloLogic({ trackId: 't2' });
        applySoloLogic();

        expect(mocks.calculateSoloLogic).toHaveBeenLastCalledWith(
            expect.objectContaining({ unityHeldTrackIds: new Set(['t1']) })
        );
    });

    it('does not calculate or write when Arrangement state is unavailable', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        applySoloLogic();

        expect(mocks.calculateSoloLogic).not.toHaveBeenCalled();
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.setTrackMute).not.toHaveBeenCalled();
        expect(mocks.setTrackSoloGate).not.toHaveBeenCalled();
    });

    it('passes only live-strip track ids into the solo calculation', () => {
        const audio = TrackDummy.create({ id: 'audio-1' });
        const ordinaryFolder = TrackDummy.create({ id: 'folder-1', kind: 'folder' });
        const toasterFolder = TrackDummy.create({
            id: 'toaster-1',
            kind: 'folder',
            devices: [{ id: 'toaster-device', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [audio, ordinaryFolder, toasterFolder],
            selectedTrackId: null,
        });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(),
        });

        applySoloLogic();

        expect(mocks.calculateSoloLogic).toHaveBeenCalledWith(
            expect.objectContaining({ liveStripTrackIds: new Set(['audio-1', 'toaster-1']) })
        );
    });

    // FX-8 — the planner's gate has to reach the engine, and it has to reach
    // *every* strip track: applying it only to the gated ones would leave a tap
    // closed after the solo is released.
    it('gates the non-soloed strips at the engine and reopens the ones solo no longer silences', () => {
        const lead = TrackDummy.create({ id: 'lead', soloed: true });
        const strings = TrackDummy.create({ id: 'strings' });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [lead, strings], selectedTrackId: null });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(['strings']),
        });

        applySoloLogic();

        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('strings', true);
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('lead', false);
    });

    it('writes no gate when the caller only wants the calculation', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [TrackDummy.create({ id: 'lead' })],
            selectedTrackId: null,
        });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(['lead']),
        });

        applySoloLogic({ applyActions: false });

        expect(mocks.setTrackSoloGate).not.toHaveBeenCalled();
    });

    it('restricts the gate write to the requested track when one is named', () => {
        const lead = TrackDummy.create({ id: 'lead', soloed: true });
        const strings = TrackDummy.create({ id: 'strings' });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [lead, strings], selectedTrackId: null });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(['strings']),
        });

        applySoloLogic({ trackId: 'strings' });

        expect(mocks.setTrackSoloGate).toHaveBeenCalledTimes(1);
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('strings', true);
    });
});
