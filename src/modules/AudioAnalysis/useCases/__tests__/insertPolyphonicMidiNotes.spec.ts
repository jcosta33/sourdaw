import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { insertPolyphonicMidiNotes } from '../insertPolyphonicMidiNotes';

const mocks = vi.hoisted(() => ({
    getAllTracks: vi.fn(),
    executeAppActionBatch: vi.fn(async (_actions: AppAction[], _options?: unknown) => ({ status: 'committed' })),
    tempoBaseBpm: 120,
    tempoChanges: [] as Array<{ beat: number; tempo: number }>,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({ getAllTracks: mocks.getAllTracks }));
vi.mock('#/modules/Command/useCases', () => ({ executeAppActionBatch: mocks.executeAppActionBatch }));
vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const secondsAtBeat = (beat: number): number => {
        let seconds = 0;
        let cursorBeat = 0;
        let tempo = mocks.tempoBaseBpm;
        for (const change of mocks.tempoChanges) {
            if (change.beat >= beat) {
                break;
            }
            seconds += ((change.beat - cursorBeat) * 60) / tempo;
            cursorBeat = change.beat;
            tempo = change.tempo;
        }
        return seconds + ((beat - cursorBeat) * 60) / tempo;
    };
    const beatAtSeconds = (seconds: number): number => {
        let cursorBeat = 0;
        let cursorSeconds = 0;
        let tempo = mocks.tempoBaseBpm;
        for (const change of mocks.tempoChanges) {
            const changeSeconds = cursorSeconds + ((change.beat - cursorBeat) * 60) / tempo;
            if (seconds < changeSeconds) {
                break;
            }
            cursorBeat = change.beat;
            cursorSeconds = changeSeconds;
            tempo = change.tempo;
        }
        return cursorBeat + ((seconds - cursorSeconds) * tempo) / 60;
    };
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        readSecondsAtBeat: ({ beat }: { beat: number }) => secondsAtBeat(beat),
        readBeatAtSamples: ({ samples, sampleRate }: { samples: number; sampleRate: number }) =>
            beatAtSeconds(samples / sampleRate),
    };
});
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    projectRevisionMatchesLiveIgnoringSaveWrites: (revision: string) => revision === 'source-revision',
}));
const sourceClip = { startBeat: 4, endBeat: 8, name: 'Vocal', projectRevision: 'source-revision' };

describe('insertPolyphonicMidiNotes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getAllTracks.mockReturnValue([]);
        mocks.tempoBaseBpm = 120;
        mocks.tempoChanges = [];
    });

    it('keeps empty-note blank-clip creation in one compensated batch', async () => {
        const result = await insertPolyphonicMidiNotes([], sourceClip, 'audio');
        expect(result).not.toBeNull();
        const [actions, options] = mocks.executeAppActionBatch.mock.calls[0]!;
        expect(actions).toEqual([
            { type: 'addTrack', payload: { id: result!.trackId, kind: 'midi', name: 'Vocal (MIDI)' } },
            {
                type: 'addClip',
                payload: {
                    id: result!.clipId,
                    trackId: result!.trackId,
                    startBeat: 4,
                    endBeat: 8,
                    name: 'Vocal → MIDI (poly)',
                    type: 'midi',
                },
            },
        ]);
        expect(options).toMatchObject({ requireCompensation: true, groupId: expect.any(String) });
    });

    it('reuses MIDI destinations and preserves note conversion laws across 128-note chunks', async () => {
        mocks.getAllTracks.mockReturnValue([{ id: 'midi', kind: 'midi' }]);
        const notes = Array.from({ length: 129 }, (_, index) => ({
            pitchMidi: 60 + (index % 12),
            startTimeSeconds: index * 0.1,
            durationSeconds: 0.01,
            amplitude: 0.5,
        }));
        const result = await insertPolyphonicMidiNotes(notes, sourceClip, 'midi');
        expect(result?.trackId).toBe('midi');
        const actions = mocks.executeAppActionBatch.mock.calls[0]![0];
        expect(actions.map((action) => action.type)).toEqual(['addClip', 'addNotes', 'addNotes']);
        const chunks = actions.flatMap((action) => (action.type === 'addNotes' ? [action.payload.notes] : []));
        expect(chunks.map((chunk) => chunk.length)).toEqual([128, 1]);
        expect(chunks.flat()).toEqual(
            notes.map((note) => ({
                pitch: note.pitchMidi,
                startBeat: expect.closeTo(note.startTimeSeconds * 2, 12),
                duration: 0.0625,
                velocity: 64,
            }))
        );
    });

    it('waits for actual commit before returning the prepared output', async () => {
        let release!: (value: { status: string }) => void;
        mocks.executeAppActionBatch.mockReturnValueOnce(
            new Promise((resolve) => {
                release = resolve;
            })
        );
        let settled = false;
        const insertion = insertPolyphonicMidiNotes([], sourceClip, 'audio').then((result) => {
            settled = true;
            return result;
        });
        expect(settled).toBe(false);
        release({ status: 'committed' });
        expect(await insertion).not.toBeNull();
    });

    it.each(['rejected', 'failed', 'conflicted', 'ambiguous'])('returns null for %s', async (status) => {
        mocks.executeAppActionBatch.mockResolvedValueOnce({ status });
        expect(await insertPolyphonicMidiNotes([], sourceClip, 'audio')).toBeNull();
    });

    it('refuses output from another source revision without dispatch', async () => {
        expect(
            await insertPolyphonicMidiNotes([], { ...sourceClip, projectRevision: 'old-revision' }, 'audio')
        ).toBeNull();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('keeps cancellation and the original revision live through batch admission', async () => {
        const controller = new AbortController();
        await insertPolyphonicMidiNotes([], { ...sourceClip, signal: controller.signal }, 'audio');
        const options = mocks.executeAppActionBatch.mock.calls[0]![1] as {
            shouldExecute: () => boolean;
            signal: AbortSignal;
        };
        expect(options.signal).toBe(controller.signal);
        expect(options.shouldExecute()).toBe(true);
        controller.abort();
        expect(options.shouldExecute()).toBe(false);
    });

    function placedNotes(): Array<{ pitch: number; startBeat: number; duration: number; velocity: number }> {
        return mocks.executeAppActionBatch.mock.calls.flatMap(([actions]) =>
            actions.flatMap((action) => (action.type === 'addNotes' ? action.payload.notes : []))
        );
    }

    it('places a note through the tempo at the clip start', async () => {
        mocks.tempoChanges = [{ beat: 8, tempo: 60 }];

        const result = await insertPolyphonicMidiNotes(
            [{ pitchMidi: 60, startTimeSeconds: 1, durationSeconds: 0.5, amplitude: 0.5 }],
            { startBeat: 8, endBeat: 16, name: 'Vocal', projectRevision: 'source-revision' },
            'audio'
        );

        expect(result).not.toBeNull();
        expect(placedNotes()).toEqual([{ pitch: 60, startBeat: 1, duration: 0.5, velocity: 64 }]);
    });

    it('maps a duration that crosses later tempo changes', async () => {
        mocks.tempoChanges = [
            { beat: 8, tempo: 60 },
            { beat: 12, tempo: 240 },
        ];

        await insertPolyphonicMidiNotes(
            [{ pitchMidi: 64, startTimeSeconds: 1, durationSeconds: 3.5, amplitude: 0.8 }],
            { startBeat: 8, endBeat: 16, name: 'Vocal', projectRevision: 'source-revision' },
            'audio'
        );

        expect(placedNotes()).toEqual([{ pitch: 64, startBeat: 1, duration: 5, velocity: 102 }]);
    });

    it('maps a note that starts before a later tempo change', async () => {
        mocks.tempoChanges = [{ beat: 8, tempo: 60 }];

        await insertPolyphonicMidiNotes(
            [{ pitchMidi: 60, startTimeSeconds: 0, durationSeconds: 3, amplitude: 0.8 }],
            { startBeat: 4, endBeat: 12, name: 'Vocal', projectRevision: 'source-revision' },
            'audio'
        );

        expect(placedNotes()).toEqual([{ pitch: 60, startBeat: 0, duration: 5, velocity: 102 }]);
    });
});
