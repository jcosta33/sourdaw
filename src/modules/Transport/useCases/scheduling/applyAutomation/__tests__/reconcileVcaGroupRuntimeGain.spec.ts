import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    deriveVcaMultiplier: vi.fn(({ vcaGroupId }: { vcaGroupId?: string | null }) =>
        vcaGroupId === null || vcaGroupId === undefined ? 1 : 0.5
    ),
    getVcaGroupsState: vi.fn(() => [
        { id: 'vca-drums', name: 'Drums', gain: 0.5, muted: false, trackIds: ['muted', 'automated', 'static'] },
    ]),
    scheduleTrackGain: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    trackStoreValue: {
        value: {
            tracks: [
                {
                    id: 'muted',
                    kind: 'audio',
                    vcaGroupId: 'vca-drums',
                    muted: true,
                    gain: 0.4,
                    automationMode: 'read',
                    clips: [],
                },
                {
                    id: 'automated',
                    kind: 'audio',
                    vcaGroupId: 'vca-drums',
                    muted: false,
                    gain: 0.8,
                    automationMode: 'read',
                    clips: [],
                },
                {
                    id: 'static',
                    kind: 'audio',
                    vcaGroupId: 'vca-drums',
                    muted: false,
                    gain: 0.6,
                    automationMode: 'read',
                    clips: [],
                },
                {
                    id: 'other',
                    kind: 'audio',
                    vcaGroupId: 'vca-backing',
                    muted: false,
                    gain: 0.5,
                    automationMode: 'read',
                    clips: [],
                },
                {
                    id: 'removed-static',
                    kind: 'audio',
                    vcaGroupId: null,
                    muted: true,
                    gain: 0.5,
                    automationMode: 'read',
                    clips: [],
                },
                {
                    id: 'removed-automated',
                    kind: 'audio',
                    vcaGroupId: null,
                    muted: false,
                    gain: 0.9,
                    automationMode: 'read',
                    clips: [],
                },
            ],
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    deriveVcaMultiplier: mocks.deriveVcaMultiplier,
    getVcaGroupsState: mocks.getVcaGroupsState,
    trackStore: mocks.trackStoreValue,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    scheduleTrackGain: mocks.scheduleTrackGain,
    setTrackGain: mocks.setTrackGain,
    setTrackVcaMultiplier: mocks.setTrackVcaMultiplier,
}));

import { reconcileVcaGroupRuntimeGain } from '../reconcileVcaGroupRuntimeGain';
import { reconcileVcaRuntimeGain } from '../reconcileVcaRuntimeGain';

describe('reconcileVcaGroupRuntimeGain', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('reconciles vcaGainNode multiplier for every member without rewriting member faderNode', () => {
        reconcileVcaGroupRuntimeGain('vca-drums');

        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['muted', 0.5],
            ['automated', 0.5],
            ['static', 0.5],
        ]);
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.scheduleTrackGain).not.toHaveBeenCalled();
    });

    it('restores unity vcaGainNode multiplier for removed tracks without touching faderNode', () => {
        reconcileVcaRuntimeGain({
            groupIds: [],
            trackIds: ['removed-static', 'removed-automated', 'removed-static'],
        });

        expect(mocks.setTrackVcaMultiplier.mock.calls).toEqual([
            ['removed-static', 1],
            ['removed-automated', 1],
        ]);
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.scheduleTrackGain).not.toHaveBeenCalled();
    });

    it('does not touch runtime state when no tracks or groups are affected', () => {
        reconcileVcaRuntimeGain({ groupIds: [], trackIds: [] });

        expect(mocks.setTrackVcaMultiplier).not.toHaveBeenCalled();
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.scheduleTrackGain).not.toHaveBeenCalled();
    });
});
