import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
    removeTrackStrip: vi.fn(),
    removeBusStrip: vi.fn(),
    setTrackOutput: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    getTrackStrip: vi.fn(() => undefined),
    hostsPadOutputs: vi.fn(() => false),
    recordAutomationValue: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    setTrackGain: mocks.setTrackGain,
    setTrackVcaMultiplier: mocks.setTrackVcaMultiplier,
    setTrackMute: mocks.setTrackMute,
    setTrackSoloGate: mocks.setTrackSoloGate,
    removeTrackStrip: mocks.removeTrackStrip,
    removeBusStrip: mocks.removeBusStrip,
    setTrackOutput: mocks.setTrackOutput,
    stopTrackInputMonitoring: mocks.stopTrackInputMonitoring,
    getTrackStrip: mocks.getTrackStrip,
    hostsPadOutputs: mocks.hostsPadOutputs,
    hasPadOutputHost: vi.fn(() => false),
    resolveToasterPadBinding: vi.fn(() => null),
    clearReportedLatency: vi.fn(),
}));

vi.mock('#/modules/Automation/useCases', () => ({
    recordAutomationValue: mocks.recordAutomationValue,
    removeAutomationLanesForTrack: vi.fn(),
    getAutomationLanes: vi.fn(() => []),
    removeAutomationLane: vi.fn(),
}));

vi.mock('#/modules/MIDI/useCases', () => ({
    removeMidiClipData: vi.fn(),
}));

vi.mock('#/modules/Routing/useCases', () => ({
    getAllSidechainRoutes: vi.fn(() => []),
    removeSidechainRoute: vi.fn(),
}));

import { trackStore } from '../../../stores/trackStore';
import { deriveVcaMultiplier, findActiveVcaTrack, vcaGroupStore } from '../../../stores/vcaGroupStore';
import { normalizeTrack } from '../../normalizeTrack';
import { removeTrack } from '../../removeTrack';
import { setTrackGain } from '../../setTrackGainPan/setTrackGain';
import { disableTrack } from '../../toggleTrackState/disableTrack';
import { setTrackVca } from '../setTrackVca';

describe('canonical VCA track runtime sync', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vcaGroupStore.set({ groups: [] });
        trackStore.set({
            tracks: [
                normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.5 }),
                normalizeTrack({ id: 't1', name: 'Kick', kind: 'audio', gain: 0.8, vcaGroupId: 'vca-1' }),
                normalizeTrack({ id: 't2', name: 'Snare', kind: 'audio', gain: 0.7, vcaGroupId: 'vca-1' }),
                normalizeTrack({ id: 't3', name: 'Bass', kind: 'audio', gain: 0.9, vcaGroupId: null }),
            ],
            selectedTrackId: null,
        });
    });

    it('ignores retired vcaGroupStore when a canonical VCA track is disabled or missing', () => {
        const disabledVca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.5, disabled: true });
        vcaGroupStore.set({
            groups: [{ id: 'vca-1', name: 'Legacy', gain: 0.25, muted: false, trackIds: ['t1'] }],
        });

        expect(findActiveVcaTrack('vca-1', [disabledVca])).toBeUndefined();
        expect(deriveVcaMultiplier({ vcaGroupId: 'vca-1', tracks: [disabledVca] })).toBe(1);
        expect(deriveVcaMultiplier({ vcaGroupId: 'vca-1', tracks: [] })).toBe(1);
    });

    it('drives setTrackVcaMultiplier on all members when adjusting a VCA track gain (transient and committed)', () => {
        setTrackGain('vca-1', 0.4, true);

        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['t1', 0.4],
            ['t2', 0.4],
        ]);

        mocks.setTrackVcaMultiplier.mockClear();
        setTrackGain('vca-1', 0.65, false);

        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['t1', 0.65],
            ['t2', 0.65],
        ]);
        expect(trackStore.value?.tracks.find((t) => t.id === 'vca-1')?.gain).toBeCloseTo(0.65, 6);
    });

    it('updates setTrackVcaMultiplier immediately when assigning and unassigning a track without mutating member mute/solo', () => {
        const mutedVca = normalizeTrack({ id: 'vca-1', name: 'Drums VCA', kind: 'vca', gain: 0.5, muted: true });
        const member = normalizeTrack({ id: 't1', name: 'Kick', kind: 'audio', gain: 0.8, vcaGroupId: 'vca-1' });
        trackStore.set({ tracks: [mutedVca, member], selectedTrackId: null });

        const unassigned = setTrackVca('t1', null);
        expect(unassigned).toEqual({ ok: true, changed: true });
        expect(mocks.setTrackVcaMultiplier).toHaveBeenCalledWith('t1', 1);
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.muted).toBe(false);
        expect(trackStore.value?.tracks.find((t) => t.id === 't1')?.soloed).toBe(false);

        mocks.setTrackVcaMultiplier.mockClear();
        const assigned = setTrackVca('t1', 'vca-1');
        expect(assigned).toEqual({ ok: true, changed: true });
        expect(mocks.setTrackVcaMultiplier).toHaveBeenCalledWith('t1', 0.5);
    });

    it('restores member vcaGainNode to unity when disabling a VCA track and re-applies gain when re-enabled', () => {
        disableTrack('vca-1', true);
        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['t1', 1],
            ['t2', 1],
        ]);

        mocks.setTrackVcaMultiplier.mockClear();
        disableTrack('vca-1', false);
        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['t1', 0.5],
            ['t2', 0.5],
        ]);
    });

    it('resets former members vcaGainNode to unity when removing a VCA track', async () => {
        const result = removeTrack('vca-1', { deferRuntimeEffects: true, suppressRemovedEvent: true });
        expect(result.removed).toBe(true);
        if (result.removed) {
            await result.finalizeRuntimeRemoval();
        }
        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['t1', 1],
            ['t2', 1],
        ]);
    });
});
