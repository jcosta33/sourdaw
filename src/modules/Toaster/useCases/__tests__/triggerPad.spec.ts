import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getAllTracks } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';

import { startNoteRepeat } from '../startNoteRepeat';
import { stopNoteRepeat } from '../stopNoteRepeat';
import { triggerToasterPad } from '../triggerPad';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    getAllTracks: vi.fn(() => []),
}));

const audio = vi.hoisted(() => ({ noteOn: vi.fn(), scheduleHit: vi.fn(), ready: true }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ensureTrackStrip: vi.fn(() => ({ deviceNodes: [{ deviceId: 'toaster-dev', toasterControls: audio }] })),
    getAudioTime: vi.fn(() => 0),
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

describe('pads played by hand under solo', () => {
    const noteOn = vi.fn<(pad: number, velocity: number) => void>();

    function publish({ soloed = [], soloSafe = [] }: { soloed?: string[]; soloSafe?: string[] }): void {
        const track = (id: string, kind: Track['kind'], over: Partial<Track>): Track => ({
            ...createTrack({ id, name: id, kind, withoutDefaultDevice: true }),
            ...over,
            soloed: soloed.includes(id),
            soloSafe: soloSafe.includes(id),
        });
        const pad = { parentId: 'kit', outputId: 'kit' };
        const tracks = [
            track('kit', 'folder', {
                devices: [
                    { id: 'toaster-dev', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                ],
            }),
            track('pad-0', 'midi', pad),
            track('pad-1', 'midi', pad),
        ];
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        vi.mocked(getAllTracks).mockReturnValue(tracks);
    }

    beforeEach(() => {
        Container.clear();
        vi.useFakeTimers();
        noteOn.mockClear();
        vi.mocked(ensureTrackStrip).mockReturnValue({
            deviceNodes: [{ deviceId: 'toaster-dev', type: 'toaster', toasterControls: { noteOn } }],
        } as unknown as ReturnType<typeof ensureTrackStrip>);
    });

    afterEach(() => {
        stopNoteRepeat('toaster-dev');
        vi.useRealTimers();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each([
        { name: 'pad 1 is soloed', soloed: ['pad-1'], soloSafe: [], pads: [1] },
        { name: 'nothing is soloed', soloed: [], soloSafe: [], pads: [0, 1] },
        { name: 'the kit is Solo Safe', soloed: ['pad-1'], soloSafe: ['kit'], pads: [0, 1] },
    ])('starts pads $pads when $name', ({ soloed, soloSafe, pads }) => {
        publish({ soloed, soloSafe });

        triggerToasterPad('toaster-dev', 0, 100);
        triggerToasterPad('toaster-dev', 1, 100);

        expect(noteOn.mock.calls.map(([pad]) => pad)).toEqual(pads);
    });

    it.each([
        { padIndex: 0, hits: 0 },
        { padIndex: 1, hits: 2 },
    ])('starts $hits hits repeating pad $padIndex while pad 1 is soloed', ({ padIndex, hits }) => {
        publish({ soloed: ['pad-1'] });

        startNoteRepeat('toaster-dev', padIndex, 100, 120, '1/4');
        vi.advanceTimersByTime(500);

        expect(noteOn).toHaveBeenCalledTimes(hits);
    });

    it('stops a running repeat while another pad is soloed and resumes it when the solo clears', () => {
        publish({});
        startNoteRepeat('toaster-dev', 0, 100, 120, '1/4');
        expect(noteOn).toHaveBeenCalledTimes(1);

        publish({ soloed: ['pad-1'] });
        noteOn.mockClear();
        vi.advanceTimersToNextTimer();
        vi.advanceTimersToNextTimer();
        expect(noteOn).not.toHaveBeenCalled();

        publish({});
        vi.advanceTimersToNextTimer();
        expect(noteOn).toHaveBeenCalledExactlyOnceWith(0, 100);
    });

    it('withholds a pad that has no track while a tracked pad of the same kit is soloed', () => {
        publish({ soloed: ['pad-1'] });

        triggerToasterPad('toaster-dev', 0, 100);
        triggerToasterPad('toaster-dev', 1, 100);
        triggerToasterPad('toaster-dev', 2, 100);

        expect(noteOn.mock.calls.map(([pad]) => pad)).toEqual([1]);
    });
});
