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

const emptySendAudition = {
    ungatedFeederTrackIds: new Set<string>(),
    feederMutedByTrackId: new Map<string, boolean>(),
    directOutputMutedTrackIds: new Set<string>(),
    allowedSendBusIdsByTrackId: new Map<string, ReadonlySet<string>>(),
};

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
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
        };
        const secondResult: ApplySoloLogicOutput = {
            actions: [{ type: 'setGain', trackId: 't1', gain: 0.5 }],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(),
            withheldPadTrackIds: new Set(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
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
            sidechainRoutes: [],
        } satisfies ApplySoloLogicInput);
        expect(mocks.calculateSoloLogic).toHaveBeenNthCalledWith(2, {
            tracks: state.tracks,
            soloMode: 'pfl',
            unityHeldTrackIds: new Set(['t1']),
            liveStripTrackIds: new Set(['t1']),
            sidechainRoutes: [],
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
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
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

    it('projects a recalled gain through adjustment layers when a PFL hold ends', () => {
        const recalled = TrackDummy.create({ id: 'recalled', gain: 0.25 });
        const held = TrackDummy.create({ id: 'held', gain: 0.9 });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [recalled, held], selectedTrackId: null });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [
                { type: 'setGain', trackId: 'recalled', gain: 0.25 },
                { type: 'setGain', trackId: 'held', gain: 1 },
            ],
            unityHeldTrackIds: new Set(['held']),
            soloGatedTrackIds: new Set<string>(),
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
        });

        applySoloLogic({ refreshSavedGainsFor: new Set(['recalled']) });

        expect(mocks.setTrackGain).toHaveBeenNthCalledWith(1, 'recalled', 0.25, 'with-adjustment-layers');
        expect(mocks.setTrackGain).toHaveBeenNthCalledWith(2, 'held', 1);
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
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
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
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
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
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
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
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
            sendAudition: emptySendAudition,
        });

        applySoloLogic({ trackId: 'strings' });

        expect(mocks.setTrackSoloGate).toHaveBeenCalledTimes(1);
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('strings', true);
    });

    it('applies feeder mute state and send-audition gate options for ungated send feeders', () => {
        const source = TrackDummy.create({ id: 'source' });
        const room = TrackDummy.create({ id: 'room', kind: 'bus', soloSafe: false, soloed: true });
        const allowed = new Set(['room', 'source']);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [source, room], selectedTrackId: null });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [
                { type: 'setMute', trackId: 'source', muted: true },
                { type: 'setMute', trackId: 'room', muted: false },
            ],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(['source']),
            sendAudition: {
                ungatedFeederTrackIds: new Set(['source']),
                feederMutedByTrackId: new Map([['source', false]]),
                directOutputMutedTrackIds: new Set(['source']),
                allowedSendBusIdsByTrackId: new Map([['source', allowed]]),
            },
        });

        applySoloLogic();

        expect(mocks.setTrackMute).toHaveBeenCalledWith('source', false);
        expect(mocks.setTrackMute).toHaveBeenCalledWith('room', false);
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('source', false, {
            directOutputMuted: true,
            allowedSendBusIds: allowed,
        });
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('room', false);
    });

    it('preserves manual mute on an ungated send feeder while passing send-audition gate options', () => {
        const source = TrackDummy.create({ id: 'source', muted: true });
        const room = TrackDummy.create({ id: 'room', kind: 'bus', soloSafe: true, soloed: true });
        const allowed = new Set(['room', 'source']);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [source, room], selectedTrackId: null });
        mocks.calculateSoloLogic.mockReturnValue({
            actions: [
                { type: 'setMute', trackId: 'source', muted: true },
                { type: 'setMute', trackId: 'room', muted: false },
            ],
            unityHeldTrackIds: new Set(),
            soloGatedTrackIds: new Set(['source']),
            sendAudition: {
                ungatedFeederTrackIds: new Set(['source']),
                feederMutedByTrackId: new Map([['source', true]]),
                directOutputMutedTrackIds: new Set(['source']),
                allowedSendBusIdsByTrackId: new Map([['source', allowed]]),
            },
        });

        applySoloLogic();

        expect(mocks.setTrackMute).toHaveBeenCalledWith('source', true);
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('source', false, {
            directOutputMuted: true,
            allowedSendBusIds: allowed,
        });
    });
});
