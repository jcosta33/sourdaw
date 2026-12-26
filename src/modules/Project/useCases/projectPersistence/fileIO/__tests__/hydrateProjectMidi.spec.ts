import { describe, it, expect } from 'vitest';

import { type MidiStoreState } from '#/modules/MIDI/stores';
import { shouldPlayMidiEvent } from '#/modules/MIDI/useCases';

import { hydrateProjectMidi } from '../hydrateProjectMidi';
import { serializeProjectMidi } from '../serializeProjectMidi';

const midi: MidiStoreState = {
    probabilitySeed: 3_735_928_559,
    notesByClipId: {
        'clip-1': [{ id: 'note-1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
    },
    ccByClipId: {
        'clip-1': [{ id: 'cc-x', controller: 1, value: 64, beat: 0, channel: 0 }],
    },
    pitchBendByClipId: {
        'clip-1': [{ id: 'pb-x', value: 8191, beat: 0, channel: 0 }],
    },
};

describe('hydrateProjectMidi', () => {
    it('preserves absent slide and explicit minimum as distinct saved note states', () => {
        const saved = serializeProjectMidi({
            notesByClipId: {
                'clip-1': [
                    {
                        id: 'absent',
                        pitch: 60,
                        startBeat: 0,
                        duration: 1,
                        velocity: 100,
                        expression: { slide: [{ offsetBeats: 0.5, value: 100 }] },
                    },
                    { id: 'minimum', pitch: 60, startBeat: 1, duration: 1, velocity: 100, slide: 0 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const hydrated = hydrateProjectMidi(saved).notesByClipId['clip-1'];
        expect(hydrated?.[0]).not.toHaveProperty('slide');
        expect(hydrated?.[0]?.expression?.slide).toEqual([{ offsetBeats: 0.5, value: 100 }]);
        expect(hydrated?.[1]?.slide).toBe(0);
    });
    it('owns expression points from the imported MIDI block', () => {
        const source = {
            notesByClipId: {
                'clip-1': [
                    {
                        ...midi.notesByClipId['clip-1']![0]!,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const loaded = hydrateProjectMidi(source);
        const sourceNote = source.notesByClipId['clip-1'][0];
        if (!sourceNote) {
            throw new Error('Expected source MIDI note');
        }
        sourceNote.expression.pressure[0]!.value = 10;
        sourceNote.expression.pressure.push({ offsetBeats: 0.75, value: 20 });
        expect(loaded.notesByClipId['clip-1']?.[0]?.expression?.pressure).toEqual([{ offsetBeats: 0.5, value: 90 }]);
    });
    it('preserves the unsigned u32 probability seed across serialization and hydration', () => {
        const roundTripped = hydrateProjectMidi(serializeProjectMidi(midi));

        expect(roundTripped.probabilitySeed).toBe(3_735_928_559);
    });

    it('preserves the fixed probability tuple corpus across save and hydration', () => {
        const corpusMidi: MidiStoreState = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                    { id: 'event-beta', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        const hydrated = hydrateProjectMidi(serializeProjectMidi(corpusMidi));
        const acceptedIds = hydrated.notesByClipId['clip-1']
            ?.filter((note) =>
                shouldPlayMidiEvent({
                    projectProbabilitySeed: hydrated.probabilitySeed ?? 0,
                    clipId: 'clip-1',
                    eventId: note.id,
                    absoluteOccurrenceIndex: 0,
                    probabilityPercent: note.probability ?? 100,
                })
            )
            .map((note) => note.id);

        expect(acceptedIds).toEqual(['event-alpha']);
    });

    it('serializes and re-hydrates notes with their data intact', () => {
        const roundTripped = hydrateProjectMidi(serializeProjectMidi(midi));
        const note = roundTripped.notesByClipId['clip-1']?.[0];

        expect(note?.id).toBe('note-1');
        expect(note?.pitch).toBe(60);
        expect(note?.velocity).toBe(100);
    });

    it('preserves CC controller/value/beat/channel across the round-trip', () => {
        const roundTripped = hydrateProjectMidi(serializeProjectMidi(midi));
        const cc = roundTripped.ccByClipId['clip-1']?.[0];

        expect(cc?.controller).toBe(1);
        expect(cc?.value).toBe(64);
        expect(cc?.beat).toBe(0);
        expect(cc?.channel).toBe(0);
    });

    it('preserves pitch-bend value/beat/channel across the round-trip', () => {
        const roundTripped = hydrateProjectMidi(serializeProjectMidi(midi));
        const pb = roundTripped.pitchBendByClipId['clip-1']?.[0];

        expect(pb?.value).toBe(8191);
        expect(pb?.beat).toBe(0);
        expect(pb?.channel).toBe(0);
    });

    it('keeps a recorded bend scoped to its channel across save and reopen, and an unscoped bend unscoped', () => {
        const scoped: MidiStoreState = {
            ...midi,
            pitchBendByClipId: {
                'clip-1': [
                    { id: 'wheel', value: 4096, beat: 1, channel: 2, channelScoped: true },
                    { id: 'drawn', value: -100, beat: 2, channel: 0 },
                ],
            },
        };

        const saved = serializeProjectMidi(scoped);
        const reopened = hydrateProjectMidi(saved);

        expect(saved.pitchBendByClipId['clip-1']).toStrictEqual([
            { beat: 1, value: 4096, channel: 2, channelScoped: true },
            { beat: 2, value: -100, channel: 0 },
        ]);
        expect(reopened.pitchBendByClipId['clip-1']).toStrictEqual([
            { id: 'pb-clip-1-0', value: 4096, beat: 1, channel: 2, channelScoped: true },
            { id: 'pb-clip-1-1', value: -100, beat: 2, channel: 0 },
        ]);
    });

    it('preserves noteStartOnly across save and reopen and omits it when absent or false', () => {
        const withSwitchRows: MidiStoreState = {
            ...midi,
            pitchBendByClipId: {
                'clip-1': [
                    { id: 'sw-master', value: 0, beat: 2, channel: 0, noteStartOnly: true },
                    { id: 'sw-ch2', value: -1024, beat: 2, channel: 2, channelScoped: true, noteStartOnly: true },
                    { id: 'ordinary', value: 512, beat: 3, channel: 0, noteStartOnly: false },
                ],
            },
        };

        const saved = serializeProjectMidi(withSwitchRows);
        const reopened = hydrateProjectMidi(saved);

        expect(saved.pitchBendByClipId['clip-1']).toStrictEqual([
            { beat: 2, value: 0, channel: 0, noteStartOnly: true },
            { beat: 2, value: -1024, channel: 2, channelScoped: true, noteStartOnly: true },
            { beat: 3, value: 512, channel: 0 },
        ]);
        expect(reopened.pitchBendByClipId['clip-1']).toStrictEqual([
            { id: 'pb-clip-1-0', value: 0, beat: 2, channel: 0, noteStartOnly: true },
            { id: 'pb-clip-1-1', value: -1024, beat: 2, channel: 2, channelScoped: true, noteStartOnly: true },
            { id: 'pb-clip-1-2', value: 512, beat: 3, channel: 0 },
        ]);
    });

    it('opens a bend saved before bends were scoped as unscoped, bending the whole track as it did', () => {
        const reopened = hydrateProjectMidi({
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: { 'clip-1': [{ beat: 1, value: 4096, channel: 2 }] },
        });

        expect(reopened.pitchBendByClipId['clip-1']).toStrictEqual([
            { id: 'pb-clip-1-0', value: 4096, beat: 1, channel: 2 },
        ]);
    });

    it('mints deterministic CC/pitch-bend ids so re-imports are stable', () => {
        const first = hydrateProjectMidi(serializeProjectMidi(midi));
        const second = hydrateProjectMidi(serializeProjectMidi(midi));

        expect(first.ccByClipId['clip-1']?.[0]?.id).toBe(second.ccByClipId['clip-1']?.[0]?.id);
        expect(first.ccByClipId['clip-1']?.[0]?.id).toBe('cc-clip-1-0');
        expect(first.pitchBendByClipId['clip-1']?.[0]?.id).toBe('pb-clip-1-0');
    });

    it('returns empty maps for empty input without throwing', () => {
        const empty = hydrateProjectMidi({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });

        expect(empty.notesByClipId).toEqual({});
        expect(empty.ccByClipId).toEqual({});
        expect(empty.pitchBendByClipId).toEqual({});
    });
});
