import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';

import { triggerToasterPad } from '../triggerPad';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getAllTracks: vi.fn(() => []),
}));

const audio = vi.hoisted(() => ({ noteOn: vi.fn(), scheduleHit: vi.fn(), ready: true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ensureTrackStrip: vi.fn(() => ({ deviceNodes: [{ deviceId: 'toaster-dev', toasterControls: audio }] })),
}));

describe('triggerToasterPad', () => {
    beforeEach(() => {
        Container.clear();
        vi.mocked(ensureTrackStrip).mockClear();
        audio.noteOn.mockClear();
        audio.scheduleHit.mockClear();
        audio.ready = true;
        trackStore.set(defaultTrackState);
    });

    it('does not touch the strip when no toaster track exists', () => {
        vi.mocked(getAllTracks).mockReturnValue([]);

        triggerToasterPad('toaster-dev', 0, 100);

        expect(ensureTrackStrip).not.toHaveBeenCalled();
    });
    it('routes distinct immediate locks through the unique folder owner and leaves ordinary strikes unoverlaid', () => {
        const tracks = sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'folder',
                    name: 'Drums',
                    kind: 'folder',
                    devices: [
                        { id: 'toaster-dev', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
            selectedTrackId: null,
        }).tracks;
        trackStore.set({ ...defaultTrackState, tracks });
        triggerToasterPad('toaster-dev', 0, 127, { name: 'decay', value: 0.25 });
        triggerToasterPad('toaster-dev', 0, 127, { name: 'decay', value: 0.75 });
        expect(ensureTrackStrip).toHaveBeenCalledWith('folder');
        expect(audio.scheduleHit.mock.calls).toEqual([
            [{ pad: 0, velocity: 127, sampleFrame: 0, padParams: [{ name: 'decay', value: 0.25 }] }],
            [{ pad: 0, velocity: 127, sampleFrame: 0, padParams: [{ name: 'decay', value: 0.75 }] }],
        ]);
        vi.mocked(getAllTracks).mockReturnValue(tracks);
        triggerToasterPad('toaster-dev', 0, 100);
        expect(audio.noteOn).toHaveBeenCalledWith(0, 100);
    });

    it('does not trigger for missing, ambiguous, ineligible or not-ready owners', () => {
        const device = { id: 'toaster-dev', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} };
        const track = { id: 'track', name: 'Drums', kind: 'midi', devices: [device] };
        for (const tracks of [[], [track, { ...track, id: 'other' }], [{ ...track, kind: 'vca' }]]) {
            trackStore.set({
                ...defaultTrackState,
                tracks: sanitizeTrackSnapshot({ tracks, selectedTrackId: null }).tracks,
            });
            triggerToasterPad('toaster-dev', 0, 127, { name: 'tune', value: 3 });
        }
        expect(ensureTrackStrip).not.toHaveBeenCalled();
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({ tracks: [track], selectedTrackId: null }).tracks,
        });
        audio.ready = false;
        triggerToasterPad('toaster-dev', 0, 127, { name: 'tune', value: 3 });
        expect(audio.scheduleHit).not.toHaveBeenCalled();
    });
});
