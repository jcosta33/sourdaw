import { beforeEach, describe, expect, it, vi } from 'vitest';

const arrangementMocks = vi.hoisted(() => ({
    normalizeTrack: vi.fn((input: Record<string, unknown>) => ({
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#7C3AED',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'off',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: '',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...input,
    })),
    setTrackState: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    normalizeTrack: arrangementMocks.normalizeTrack,
    setTrackState: arrangementMocks.setTrackState,
}));

import { type Track } from '#/modules/Arrangement/stores';

import { commitVcaGroups } from '../commitVcaGroups';

describe('commitVcaGroups', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('creates canonical kind: "vca" tracks, stamps vcaGroupId on eligible members, and commits via setTrackState', () => {
        const tracks = [
            { id: 'track-1', name: 'Kick', kind: 'audio', vcaGroupId: null },
            { id: 'master', name: 'Master', kind: 'master', vcaGroupId: null },
        ] as unknown as Track[];
        const handles = [
            {
                id: 'vca-1',
                name: 'Drums',
                memberTrackIds: ['track-1', 'master'],
                color: '#123456',
                gain: 0.75,
                muted: true,
                soloed: false,
            },
        ];

        const committed = commitVcaGroups({ handles, tracks, selectedTrackId: 'track-1' });

        expect(committed).toHaveLength(3);
        expect(committed[0]?.vcaGroupId).toBe('vca-1');
        expect(committed[1]?.vcaGroupId).toBeNull();
        expect(committed[2]).toMatchObject({
            id: 'vca-1',
            name: 'Drums',
            kind: 'vca',
            color: '#123456',
            gain: 0.75,
            muted: true,
            soloed: false,
        });
        expect(arrangementMocks.setTrackState).toHaveBeenCalledWith({
            tracks: committed,
            selectedTrackId: 'track-1',
        });
    });
});
