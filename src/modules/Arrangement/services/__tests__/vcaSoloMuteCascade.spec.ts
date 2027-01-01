import { beforeEach, describe, expect, it, vi } from 'vitest';

const audioMocks = vi.hoisted(() => ({
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
    hostsPadOutputs: vi.fn(() => false),
    getTrackStrip: vi.fn(() => undefined),
    removeTrackStrip: vi.fn(),
    removeBusStrip: vi.fn(),
    setTrackOutput: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        setTrackGain: audioMocks.setTrackGain,
        setTrackVcaMultiplier: audioMocks.setTrackVcaMultiplier,
        setTrackMute: audioMocks.setTrackMute,
        setTrackSoloGate: audioMocks.setTrackSoloGate,
        hostsPadOutputs: audioMocks.hostsPadOutputs,
        getTrackStrip: audioMocks.getTrackStrip,
        removeTrackStrip: audioMocks.removeTrackStrip,
        removeBusStrip: audioMocks.removeBusStrip,
        setTrackOutput: audioMocks.setTrackOutput,
        stopTrackInputMonitoring: audioMocks.stopTrackInputMonitoring,
    };
});

import { createTrack } from '../../models/Track';
import { deriveEffectiveAudibility } from '../../stores/effectiveAudibility';
import { defaultTrackState, trackStore } from '../../stores/trackStore';
import { removeTrack } from '../../useCases/removeTrack';
import { setTrackGain } from '../../useCases/setTrackGainPan/setTrackGain';
import { muteTrack } from '../../useCases/toggleTrackState/muteTrack';
import { applySoloLogic } from '../applySoloLogic';

describe('Canonical VCA gain, mute, solo cascade, and removal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set(defaultTrackState);
    });

    it('cascades VCA mute to member tracks and restores prior member mute state on unmute', () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1', muted: false };
        const snare = {
            ...createTrack({ id: 'snare', name: 'Snare', kind: 'audio' }),
            vcaGroupId: 'vca-1',
            muted: true,
        };
        const bass = createTrack({ id: 'bass', name: 'Bass', kind: 'audio' });
        const vca = { ...createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }), muted: true };
        const strips = new Set(['kick', 'snare', 'bass']);

        const mutedAudibility = deriveEffectiveAudibility({
            tracks: [kick, snare, bass, vca],
            soloMode: 'sip',
            stripTrackIds: strips,
        });
        expect(mutedAudibility.audibleByTrackId.get('kick')).toBe(false);
        expect(mutedAudibility.audibleByTrackId.get('snare')).toBe(false);
        expect(mutedAudibility.audibleByTrackId.get('bass')).toBe(true);

        const unmutedAudibility = deriveEffectiveAudibility({
            tracks: [kick, snare, bass, { ...vca, muted: false }],
            soloMode: 'sip',
            stripTrackIds: strips,
        });
        expect(unmutedAudibility.audibleByTrackId.get('kick')).toBe(true);
        expect(unmutedAudibility.audibleByTrackId.get('snare')).toBe(false);
        expect(unmutedAudibility.audibleByTrackId.get('bass')).toBe(true);
    });

    it('cascades VCA solo in SIP, PFL, and downstream bus routing and restores PFL gains on unsolo', () => {
        const kick = {
            ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio', gain: 0.5, outputId: 'bus-1' }),
            vcaGroupId: 'vca-1',
        };
        const bus = { ...createTrack({ id: 'bus-1', name: 'Drum Bus', kind: 'bus' }), vcaGroupId: 'vca-bus' };
        const pad = createTrack({ id: 'pad', name: 'Pad', kind: 'audio', gain: 0.7 });
        const vca = { ...createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }), soloed: true };
        const vcaBus = { ...createTrack({ id: 'vca-bus', name: 'Bus VCA', kind: 'vca' }), soloed: false };
        const strips = new Set(['kick', 'bus-1', 'pad']);

        // SIP: soloing vca-1 keeps kick audible and gates pad.
        const sip = deriveEffectiveAudibility({
            tracks: [kick, bus, pad, vca, vcaBus],
            soloMode: 'sip',
            stripTrackIds: strips,
        });
        expect(sip.anySoloed).toBe(true);
        expect(sip.audibleByTrackId.get('kick')).toBe(true);
        expect(sip.audibleByTrackId.get('bus-1')).toBe(true);
        expect(sip.soloGatedByTrackId.get('bus-1')).toBe(false);
        expect(sip.audibleByTrackId.get('pad')).toBe(false);
        expect(sip.soloGatedByTrackId.get('pad')).toBe(true);

        // Downstream bus: soloing vca-bus keeps kick (routed into bus-1) audible.
        const busSolo = deriveEffectiveAudibility({
            tracks: [kick, bus, pad, { ...vca, soloed: false }, { ...vcaBus, soloed: true }],
            soloMode: 'sip',
            stripTrackIds: strips,
        });
        expect(busSolo.audibleByTrackId.get('bus-1')).toBe(true);
        expect(busSolo.audibleByTrackId.get('kick')).toBe(true);
        expect(busSolo.audibleByTrackId.get('pad')).toBe(false);

        // PFL: soloing vca-1 sets kick gain to 1.0 and saves 0.5; unsoloing restores 0.5.
        const pflOn = applySoloLogic({
            tracks: [kick, pad, vca],
            soloMode: 'pfl',
            unityHeldTrackIds: new Set(),
            liveStripTrackIds: new Set(['kick', 'pad']),
        });
        expect(pflOn.unityHeldTrackIds.has('kick')).toBe(true);
        expect(pflOn.actions).toContainEqual({ type: 'setGain', trackId: 'kick', gain: 1.0 });

        const pflOff = applySoloLogic({
            tracks: [kick, pad, { ...vca, soloed: false }],
            soloMode: 'pfl',
            unityHeldTrackIds: pflOn.unityHeldTrackIds,
            liveStripTrackIds: new Set(['kick', 'pad']),
        });
        expect(pflOff.unityHeldTrackIds.has('kick')).toBe(false);
        expect(pflOff.actions).toContainEqual({ type: 'setGain', trackId: 'kick', gain: 0.5 });
    });

    it('never calls AudioEngine track strip gain/mute for the VCA track itself, while cascading member mute', () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const vca = createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' });
        trackStore.set({ ...defaultTrackState, tracks: [kick, vca] });

        setTrackGain('vca-1', 0.5);
        expect(audioMocks.setTrackGain).not.toHaveBeenCalledWith('vca-1', expect.anything());
        expect(trackStore.value?.tracks.find((t) => t.id === 'vca-1')?.gain).toBe(0.5);

        muteTrack('vca-1', true);
        expect(audioMocks.setTrackMute).not.toHaveBeenCalledWith('vca-1', expect.anything());
        expect(audioMocks.setTrackMute).toHaveBeenCalledWith('kick', true);
    });

    it('clears member vcaGroupId when removing a canonical VCA track', () => {
        const kick = { ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }), vcaGroupId: 'vca-1' };
        const vca = { ...createTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca' }), muted: true };
        trackStore.set({ ...defaultTrackState, tracks: [kick, vca] });

        const result = removeTrack('vca-1', { deferRuntimeEffects: true });
        expect(result.removed).toBe(true);
        expect(trackStore.value?.tracks).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.vcaGroupId).toBeNull();
    });

    it('does not silence the mix when soloing an empty VCA or a VCA whose only member is disabled', () => {
        const bass = createTrack({ id: 'bass', name: 'Bass', kind: 'audio' });
        const emptyVca = { ...createTrack({ id: 'vca-empty', name: 'Empty VCA', kind: 'vca' }), soloed: true };

        const emptySolo = deriveEffectiveAudibility({
            tracks: [bass, emptyVca],
            soloMode: 'sip',
            stripTrackIds: new Set(['bass']),
        });
        expect(emptySolo.anySoloed).toBe(false);
        expect(emptySolo.audibleByTrackId.get('bass')).toBe(true);
        expect(emptySolo.soloGatedByTrackId.get('bass')).toBe(false);

        const disabledKick = {
            ...createTrack({ id: 'kick', name: 'Kick', kind: 'audio' }),
            vcaGroupId: 'vca-empty',
            disabled: true,
        };
        const disabledMemberSolo = deriveEffectiveAudibility({
            tracks: [disabledKick, bass, emptyVca],
            soloMode: 'sip',
            stripTrackIds: new Set(['kick', 'bass']),
        });
        expect(disabledMemberSolo.anySoloed).toBe(false);
        expect(disabledMemberSolo.audibleByTrackId.get('bass')).toBe(true);
        expect(disabledMemberSolo.soloGatedByTrackId.get('bass')).toBe(false);

        const activeKick = { ...disabledKick, disabled: false };
        const activeMemberSolo = deriveEffectiveAudibility({
            tracks: [activeKick, bass, emptyVca],
            soloMode: 'sip',
            stripTrackIds: new Set(['kick', 'bass']),
        });
        expect(activeMemberSolo.anySoloed).toBe(true);
        expect(activeMemberSolo.audibleByTrackId.get('kick')).toBe(true);
        expect(activeMemberSolo.audibleByTrackId.get('bass')).toBe(false);
        expect(activeMemberSolo.soloGatedByTrackId.get('bass')).toBe(true);
    });
});
