import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

const getCrdtDoc = vi.hoisted(() => vi.fn());
vi.mock('#/modules/CrdtDocument/useCases', () => ({ DOC_PREFIX_ROOT: 'root', getCrdtDoc }));

const committed: CommittedLoopSlot = {
    id: 'recorded-pad',
    trackId: 'recorded-track',
    row: 0,
    column: 0,
    lengthBeats: 4,
    audioBufferId: 'recorded-pcm',
    layers: [{ id: 'recorded-pcm', layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z', muted: false, volume: 1 }],
    volume: 1,
    quantize: true,
    fadeBeats: 0,
};

describe('Arrangement track loop ownership port', () => {
    beforeEach(() => {
        vi.resetModules();
        getCrdtDoc.mockReturnValue({ loopStation: { slots: [committed] } });
    });

    it('permits unrelated track removal while refusing an unregistered committed owner', async () => {
        const { trackLoopOwnership } = await import('../trackLoopOwnership');

        expect(trackLoopOwnership.readForTrack('other-track')).toBeUndefined();
        expect(() => trackLoopOwnership.readForTrack(committed.trackId)).toThrow(
            'The track has committed loops and their ownership port is not configured'
        );
        expect(() => trackLoopOwnership.read('restoreTrack')).toThrow(
            'restoreTrack: track loop ownership is not configured'
        );
    });

    it('retains the composed owner so later track removal and restore cannot switch providers', async () => {
        const { trackLoopOwnership } = await import('../trackLoopOwnership');
        const provider = {
            snapshot: vi.fn(() => [committed]),
            stageRemove: vi.fn(() => vi.fn()),
            stageRestore: vi.fn(() => vi.fn()),
        };
        trackLoopOwnership.configure(provider);
        trackLoopOwnership.configure(provider);

        expect(() => trackLoopOwnership.configure({ ...provider, snapshot: vi.fn(() => []) })).toThrow(
            'Track loop ownership is already configured'
        );
        expect(trackLoopOwnership.readForTrack(committed.trackId)).toBe(provider);
        expect(trackLoopOwnership.read('restoreTrack')).toBe(provider);
        expect(trackLoopOwnership.read('restoreTrack').snapshot(committed.trackId)).toEqual([committed]);
    });
});
