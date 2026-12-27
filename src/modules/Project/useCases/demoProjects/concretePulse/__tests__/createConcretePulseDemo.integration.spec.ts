import { assert, beforeAll, describe, expect, it, vi } from 'vitest';

import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    isDeviceParameterAutomatable,
    quantiseDeviceParameterValue,
} from '#/modules/Arrangement/useCases';
import {
    getFactoryDrumKitByIndex,
    projectNoteExpressionCurves,
    projectStripAutomationWrites,
    resolveDrumKitBy,
    resolveStoredControllerHosting,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';
import { chordTrackStore, grooveTemplateStore, midiStore } from '#/modules/MIDI/stores';
import { projectChannelBend, projectClipControllerEvents } from '#/modules/MIDI/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { getDrumKitDefByIndex } from '#/modules/Synth/useCases';
import { createDefaultToasterDeviceState, hydrateToasterKitFromProject } from '#/modules/Toaster/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { arrangementStore } from '../../../../stores/arrangementStore';
import { projectStore } from '../../../../stores/projectStore';

import { loadConcretePulseDemo } from './loadConcretePulseDemo';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

function currentTracks() {
    return trackStore.value?.tracks ?? [];
}

type DemoTrack = ReturnType<typeof currentTracks>[number];

function absoluteNotes(track: DemoTrack) {
    return track.clips.flatMap((clip) => {
        const notes = midiStore.value?.notesByClipId[clip.id];
        assert.isDefined(notes, clip.name);
        return notes.map((note) => ({ ...note, absoluteStart: clip.startBeat + note.startBeat }));
    });
}

function requireTrack(tracks: DemoTrack[], name: string): DemoTrack {
    const track = tracks.find((candidate) => candidate.name === name);
    if (!track) {
        throw new Error(`Missing demo track: ${name}`);
    }
    return track;
}

describe('createConcretePulseDemo', () => {
    beforeAll(async () => {
        await loadConcretePulseDemo();
    });

    it('loads the Concrete Pulse project identity, track roster, Toaster kit, groove and VCA groups', () => {
        expect(projectStore.value).toMatchObject({ name: 'Concrete Pulse (Demo)', keyRoot: 5, scaleName: 'minor' });
        expect(transportStore.value).toMatchObject({ tempo: 132, loopEnd: 448, isLooping: true });

        const tracks = trackStore.value?.tracks ?? [];
        expect(tracks.map((track) => track.name)).toEqual([
            'Master',
            'Concrete Hall',
            'Dotted Delay',
            'Drum Pressure',
            'Proof Chamber',
            'Drums',
            'Kick',
            'Clap',
            'Closed Hat',
            'Open Hat',
            'Cowbell',
            'Rim & Shaker',
            'Toaster Kit',
            'Toaster Kick',
            'Toaster Snare',
            'Toaster Closed HH',
            'Toaster Open HH',
            'Toaster Clap',
            'Toaster Rim',
            'Toaster Low Tom',
            'Toaster Mid Tom',
            'Toaster Hi Tom',
            'Toaster Crash',
            'Toaster Ride',
            'Toaster Cowbell',
            'Toaster Clave',
            'Toaster Shaker',
            'Toaster FM Block',
            'Toaster FM Bell',
            'Rolling Bass',
            'Sequences & Chords',
            'Hypnotic Sequence',
            'Dub Chords',
            'Showcase Instruments',
            'Sub Harmonics',
            'Glass Bells',
            'Naan Sitar',
            'Pullman Organ',
            'Levain Strings',
            'Grand Boule Piano',
            'Atmosphere & Metal',
            'Warehouse Atmosphere',
            'Metal Dialogue',
            'Drums VCA',
            'Bass VCA',
            'Music VCA',
            'Texture VCA',
        ]);
        expect(new Set(tracks.map((track) => track.id)).size).toBe(47);

        const toasterFolder = tracks.find((track) => track.name === 'Toaster Kit');
        assert.isDefined(toasterFolder);
        const toasterDevice = toasterFolder.devices[0];
        assert.isDefined(toasterDevice);
        expect(toasterDevice.deviceState).toEqual(createDefaultToasterDeviceState());
        const hydratedToasterKit = hydrateToasterKitFromProject(toasterDevice.id);
        if (hydratedToasterKit === null) {
            throw new Error('The Toaster device did not hydrate from its seeded project state.');
        }
        expect(hydratedToasterKit.pads[9]?.engineParams.cymbal_articulation).toBe(2);
        expect(hydratedToasterKit.pads[10]?.engineParams.cymbal_articulation).toBe(1);
        expect(hydratedToasterKit.pads[13]?.engineParams.hand_percussion_articulation).toBe(4);
        expect(hydratedToasterKit.pads.slice(0, 6).map((pad) => pad.volume)).toEqual([
            0.475, 0.641, 0.514, 0.514, 0.589, 0.641,
        ]);
        expect(hydratedToasterKit.pads.slice(14).map((pad) => pad.name)).toEqual(['FM Block', 'FM Bell']);
        const toasterPadTracks = tracks.filter((track) => track.outputId === toasterFolder.id);
        expect(toasterPadTracks).toHaveLength(16);
        expect(toasterPadTracks.map((track) => track.name)).toEqual(
            hydratedToasterKit.pads.map((pad) => `Toaster ${pad.name}`)
        );

        const toasterKit = tracks.find((track) => track.name === 'Toaster Kit');
        assert.isDefined(toasterKit);
        expect(toasterKit.devices.map((device) => device.type)).toEqual(['toaster']);
        const toasterPads = tracks.filter((track) => track.parentId === toasterKit.id);
        expect(toasterPads).toHaveLength(16);
        for (const [padIndex, pad] of toasterPads.entries()) {
            expect(pad.parentId).toBe(toasterKit.id);
            expect(pad.outputId).toBe(toasterKit.id);
            expect(pad.devices).toEqual([]);
            expect(absoluteNotes(pad).every((note) => note.pitch === 36 + padIndex)).toBe(true);
        }

        const expectedShowcaseDevices = {
            'Sub Harmonics': 'fermenter',
            'Glass Bells': 'fermenter',
            'Naan Sitar': 'fermenter',
            'Pullman Organ': 'fermenter',
            'Levain Strings': 'levain',
            'Grand Boule Piano': 'grand-boule',
        } as const;
        for (const [trackName, deviceType] of Object.entries(expectedShowcaseDevices)) {
            const track = tracks.find((candidate) => candidate.name === trackName);
            assert.isDefined(track, trackName);
            expect(track.devices[0]?.type).toBe(deviceType);
        }
        expect(tracks.find((track) => track.name === 'Levain Strings')?.followChordTrack).toBe(true);
        expect(tracks.find((track) => track.name === 'Proof Chamber')?.devices[0]?.type).toBe('dutch-oven');
        expect(grooveTemplateStore.value?.assignments).toContainEqual({
            consumerType: 'sequencer',
            consumerId: 'project',
            templateId: 'concrete-pulse-push',
            amount: 0.32,
        });
        const concretePush = grooveTemplateStore.value?.templates.find(
            (template) => template.id === 'concrete-pulse-push'
        );
        assert.isDefined(concretePush);
        expect(concretePush.subdivision).toBe('1/16');
        expect(concretePush.slots).toEqual([
            { index: 1, timingOffset: 0.072, dynamicsOffset: 0 },
            { index: 2, timingOffset: -0.032, dynamicsOffset: 0 },
            { index: 3, timingOffset: 0.104, dynamicsOffset: 0 },
            { index: 5, timingOffset: 0.072, dynamicsOffset: 0 },
            { index: 6, timingOffset: -0.032, dynamicsOffset: 0 },
            { index: 7, timingOffset: 0.104, dynamicsOffset: 0 },
            { index: 9, timingOffset: 0.072, dynamicsOffset: 0 },
            { index: 10, timingOffset: -0.032, dynamicsOffset: 0 },
            { index: 11, timingOffset: 0.104, dynamicsOffset: 0 },
            { index: 13, timingOffset: 0.072, dynamicsOffset: 0 },
            { index: 14, timingOffset: -0.032, dynamicsOffset: 0 },
            { index: 15, timingOffset: 0.104, dynamicsOffset: 0 },
        ]);

        const playableTracks = tracks.filter((track) => track.kind === 'midi');

        const vcaTracks = tracks.filter((track) => track.kind === 'vca');
        expect(vcaTracks.map((track) => track.name)).toEqual(['Drums VCA', 'Bass VCA', 'Music VCA', 'Texture VCA']);
        const vcaIds = new Set(vcaTracks.map((track) => track.id));
        const vcaMembership = tracks
            .filter((track) => track.vcaGroupId !== null && vcaIds.has(track.vcaGroupId))
            .map((track) => track.id);
        expect(new Set(vcaMembership).size).toBe(33);
        expect([...vcaMembership].sort()).toEqual(playableTracks.map((track) => track.id).sort());
    });

    it('seeds the playable MIDI grooves, chord progression, markers and sections', () => {
        const tracks = currentTracks();

        const kick = tracks.find((track) => track.name === 'Kick');
        const bass = tracks.find((track) => track.name === 'Rolling Bass');
        const sequence = tracks.find((track) => track.name === 'Hypnotic Sequence');
        const dubChords = tracks.find((track) => track.name === 'Dub Chords');
        const metal = tracks.find((track) => track.name === 'Metal Dialogue');
        const subHarmonics = tracks.find((track) => track.name === 'Sub Harmonics');
        const levainStrings = tracks.find((track) => track.name === 'Levain Strings');
        assert.isDefined(kick);
        assert.isDefined(bass);
        assert.isDefined(sequence);
        assert.isDefined(dubChords);
        assert.isDefined(metal);
        assert.isDefined(subHarmonics);
        assert.isDefined(levainStrings);

        const expectedMidiParts = [
            {
                trackName: 'Kick',
                clipNames: ['Four on the Floor', 'Four on the Floor'],
                noteCount: 408,
                firstNote: { absoluteStart: 0, pitch: 36 },
            },
            {
                trackName: 'Clap',
                clipNames: ['Backbeat', 'Backbeat'],
                noteCount: 180,
                firstNote: { absoluteStart: 33, pitch: 40 },
            },
            {
                trackName: 'Closed Hat',
                clipNames: ['Closed Motion', 'Closed Motion'],
                noteCount: 832,
                firstNote: { absoluteStart: 0, pitch: 42 },
            },
            {
                trackName: 'Open Hat',
                clipNames: ['Offbeat Air', 'Offbeat Air'],
                noteCount: 360,
                firstNote: { absoluteStart: 32.5, pitch: 46 },
            },
            {
                trackName: 'Cowbell',
                clipNames: ['Cowbell Lift', 'Cowbell Lift'],
                noteCount: 416,
                firstNote: { absoluteStart: 96, pitch: 56 },
            },
            {
                trackName: 'Rim & Shaker',
                clipNames: ['Syncopated Machinery', 'Syncopated Machinery'],
                noteCount: 348,
                firstNote: { absoluteStart: 64.75, pitch: 37 },
            },
            {
                trackName: 'Rolling Bass',
                clipNames: ['Rolling Offbeats', 'Rolling Offbeats'],
                noteCount: 720,
                firstNote: { absoluteStart: 32.5, pitch: 41 },
            },
            {
                trackName: 'Hypnotic Sequence',
                clipNames: ['Hypnotic Cells', 'Hypnotic Cells', 'Weightless Sequence'],
                noteCount: 1574,
                firstNote: { absoluteStart: 0, pitch: 65 },
            },
            {
                trackName: 'Dub Chords',
                clipNames: ['Dub Stabs', 'Dub Stabs', 'Breakdown Chords'],
                noteCount: 760,
                firstNote: { absoluteStart: 33.5, pitch: 56 },
            },
            {
                trackName: 'Warehouse Atmosphere',
                clipNames: ['Warehouse Tone'],
                noteCount: 28,
                firstNote: { absoluteStart: 0, pitch: 41 },
            },
            {
                trackName: 'Metal Dialogue',
                clipNames: ['Metal Answers', 'Metal Answers', 'Breakdown Signals'],
                noteCount: 258,
                firstNote: { absoluteStart: 64.75, pitch: 77 },
            },
        ];
        for (const expectedPart of expectedMidiParts) {
            const track = tracks.find((candidate) => candidate.name === expectedPart.trackName);
            assert.isDefined(track, expectedPart.trackName);
            expect(
                track.clips.map((clip) => clip.name),
                expectedPart.trackName
            ).toEqual(expectedPart.clipNames);
            const notes = absoluteNotes(track);
            expect(notes, expectedPart.trackName).toHaveLength(expectedPart.noteCount);
            expect(notes[0], expectedPart.trackName).toMatchObject(expectedPart.firstNote);
        }

        const playableTracks = tracks.filter((track) => track.kind === 'midi');
        expect(playableTracks).toHaveLength(33);
        for (const track of playableTracks) {
            expect(absoluteNotes(track), `${track.name}: playable MIDI content`).not.toHaveLength(0);
        }

        for (const trackName of ['Kick', 'Clap', 'Closed Hat', 'Open Hat', 'Cowbell', 'Rim & Shaker']) {
            const track = tracks.find((candidate) => candidate.name === trackName);
            assert.isDefined(track, trackName);
            const drumKitDef = resolveDrumKitBy(track.devices, getDrumKitDefByIndex);
            const drumKit = drumKitDef ? null : resolveDrumKitBy(track.devices, getFactoryDrumKitByIndex);
            const unsupportedPitches = absoluteNotes(track)
                .filter(({ pitch }) => {
                    if (drumKitDef) {
                        return !drumKitDef.voices.some((voice) => voice.midiNote === pitch);
                    }
                    return !drumKit?.voices.some(
                        (voice) => pitch >= voice.pitchRange[0] && pitch <= voice.pitchRange[1]
                    );
                })
                .map(({ pitch }) => pitch);
            expect(unsupportedPitches, `${trackName}: pitches without a kit voice`).toEqual([]);
        }

        const kickNotes = absoluteNotes(kick);
        expect(kickNotes.slice(0, 8).map((note) => note.absoluteStart)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(kickNotes.filter((note) => note.absoluteStart >= 128 && note.absoluteStart < 160)).toEqual([]);
        expect(kickNotes.some((note) => note.absoluteStart === 176)).toBe(true);
        expect(kickNotes.some((note) => note.absoluteStart === 440)).toBe(false);

        const bassNotes = absoluteNotes(bass);
        expect(bassNotes.slice(0, 8).map((note) => note.absoluteStart)).toEqual([
            32.5, 32.75, 33.5, 33.75, 34.5, 34.75, 35.5, 35.75,
        ]);
        expect(bassNotes.every((note) => note.absoluteStart % 1 === 0.5 || note.absoluteStart % 1 === 0.75)).toBe(true);
        expect(bassNotes.some((note) => note.absoluteStart >= 176 && note.absoluteStart < 177)).toBe(true);

        const sequenceNotes = absoluteNotes(sequence);
        expect(sequenceNotes.slice(0, 6).map((note) => [note.absoluteStart, note.pitch])).toEqual([
            [0, 65],
            [0.25, 60],
            [0.5, 63],
            [0.75, 65],
            [1, 68],
            [1.25, 72],
        ]);

        const metalNotes = absoluteNotes(metal);
        expect(metalNotes.slice(0, 3).map((note) => [note.absoluteStart, note.pitch])).toEqual([
            [64.75, 77],
            [66.25, 72],
            [67.5, 75],
        ]);
        expect(
            metalNotes
                .filter((note) => note.absoluteStart >= 128 && note.absoluteStart < 160)
                .map((note) => [note.absoluteStart, note.pitch])
        ).toEqual([
            [130.5, 77],
            [138.5, 75],
            [146.5, 77],
            [154.5, 75],
        ]);

        expect(
            chordTrackStore.value?.events
                .slice(0, 4)
                .map((event) => [event.beat, event.root, event.quality, event.duration])
        ).toEqual([
            [0, 5, 'min7', 16],
            [16, 1, 'maj7', 16],
            [32, 8, 'major', 16],
            [48, 3, 'major', 16],
        ]);
        const dubChordNotes = absoluteNotes(dubChords);
        const chordPitchesAt = (beat: number) =>
            dubChordNotes.filter((note) => note.absoluteStart === beat).map((note) => note.pitch);
        expect(chordPitchesAt(33.5)).toEqual([56, 60, 63, 68]);
        expect(chordPitchesAt(65.5)).toEqual([53, 56, 60, 63]);
        expect(chordPitchesAt(144)).toEqual([49, 53, 56, 60]);
        expect(chordPitchesAt(160)).toEqual([56, 60, 63, 68]);
        expect(chordPitchesAt(177.5)).toEqual([51, 55, 58, 63]);

        for (const track of tracks) {
            for (const clip of track.clips) {
                const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
                for (const note of notes) {
                    expect(note.startBeat, `${track.name}: ${clip.name}`).toBeGreaterThanOrEqual(0);
                    expect(note.startBeat + note.duration, `${track.name}: ${clip.name}`).toBeLessThanOrEqual(
                        clip.endBeat - clip.startBeat
                    );
                }
            }
        }

        const arrangementState = arrangementStore.value;
        const arrangement = arrangementState?.arrangements.find(
            ({ id }) => id === arrangementState.activeArrangementId
        );
        assert.isDefined(arrangement);
        expect(arrangement.midi.notesByClipId).toEqual(midiStore.value?.notesByClipId);
        expect(arrangement.tracks.tracks.map((track) => track.id)).toEqual(tracks.map((track) => track.id));

        expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual([
            ['Bass In', 32],
            ['Cowbell Lift', 96],
            ['Beatless', 128],
            ['Last Bar', 444],
        ]);
        expect(
            markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])
        ).toEqual([
            ['Signal', 0, 32],
            ['Contact', 32, 96],
            ['Overdrive', 96, 128],
            ['Weightless', 128, 160],
            ['Ignition', 160, 176],
            ['Full Circuit', 176, 272],
            ['Redline', 272, 352],
            ['Decay', 352, 448],
        ]);
    });

    it('projects controller, expression, send and sidechain state from the demo tracks', () => {
        const tracks = currentTracks();
        const kick = requireTrack(tracks, 'Kick');
        const bass = requireTrack(tracks, 'Rolling Bass');
        const dubChords = requireTrack(tracks, 'Dub Chords');
        const subHarmonics = requireTrack(tracks, 'Sub Harmonics');
        const levainStrings = requireTrack(tracks, 'Levain Strings');

        const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
        expect(
            tracks.flatMap((track) =>
                track.sends.map((send) => [track.name, trackNameById.get(send.busId), send.level])
            )
        ).toEqual([
            ['Kick', 'Drum Pressure', 0.2],
            ['Clap', 'Drum Pressure', 0.2],
            ['Clap', 'Concrete Hall', 0.22],
            ['Closed Hat', 'Drum Pressure', 0.2],
            ['Open Hat', 'Drum Pressure', 0.2],
            ['Open Hat', 'Concrete Hall', 0.12],
            ['Cowbell', 'Drum Pressure', 0.2],
            ['Rim & Shaker', 'Drum Pressure', 0.2],
            ...[
                'Toaster Kick',
                'Toaster Snare',
                'Toaster Closed HH',
                'Toaster Open HH',
                'Toaster Clap',
                'Toaster Rim',
                'Toaster Low Tom',
                'Toaster Mid Tom',
                'Toaster Hi Tom',
                'Toaster Crash',
                'Toaster Ride',
                'Toaster Cowbell',
                'Toaster Clave',
                'Toaster Shaker',
                'Toaster FM Block',
                'Toaster FM Bell',
            ].map((trackName) => [trackName, 'Proof Chamber', 0.08]),
            ['Hypnotic Sequence', 'Dotted Delay', 0.34],
            ['Hypnotic Sequence', 'Concrete Hall', 0.14],
            ['Hypnotic Sequence', 'Proof Chamber', 0.12],
            ['Dub Chords', 'Dotted Delay', 0.28],
            ['Dub Chords', 'Concrete Hall', 0.38],
            ['Glass Bells', 'Proof Chamber', 0.42],
            ['Glass Bells', 'Dotted Delay', 0.24],
            ['Naan Sitar', 'Proof Chamber', 0.24],
            ['Naan Sitar', 'Dotted Delay', 0.2],
            ['Pullman Organ', 'Proof Chamber', 0.2],
            ['Levain Strings', 'Proof Chamber', 0.34],
            ['Grand Boule Piano', 'Proof Chamber', 0.3],
            ['Grand Boule Piano', 'Dotted Delay', 0.18],
            ['Warehouse Atmosphere', 'Concrete Hall', 0.45],
            ['Warehouse Atmosphere', 'Proof Chamber', 0.2],
            ['Metal Dialogue', 'Dotted Delay', 0.3],
            ['Metal Dialogue', 'Concrete Hall', 0.24],
        ]);

        const naanSitar = tracks.find((track) => track.name === 'Naan Sitar');
        assert.isDefined(naanSitar);
        const sitarClip = naanSitar.clips[0];
        assert.isDefined(sitarClip);
        const sitarClipId = sitarClip.id;
        const projectedControllers = tracks.flatMap((track) =>
            track.clips.flatMap((clip) =>
                projectClipControllerEvents({
                    controlChanges: midiStore.value?.ccByClipId[clip.id] ?? [],
                    clip,
                    fromBeat: 0,
                    toBeat: 448,
                }).map((event) => [track.name, clip.name, event.controller, event.value, event.beat])
            )
        );
        expect(projectedControllers).toEqual([
            ['Levain Strings', 'Levain String Arc', 11, 28, 0],
            ['Levain Strings', 'Levain String Arc', 1, 18, 64],
            ['Levain Strings', 'Levain String Arc', 11, 64, 96],
            ['Levain Strings', 'Levain String Arc', 1, 62, 128],
            ['Levain Strings', 'Levain String Arc', 11, 96, 144],
            ['Levain Strings', 'Levain String Arc', 1, 34, 176],
            ['Levain Strings', 'Levain String Arc', 11, 52, 192],
            ['Levain Strings', 'Levain String Arc', 1, 76, 272],
            ['Levain Strings', 'Levain String Arc', 11, 88, 288],
            ['Levain Strings', 'Levain String Arc', 1, 12, 440],
            ['Levain Strings', 'Levain String Arc', 11, 24, 444],
        ]);
        const levainReceiver = levainStrings.devices.find((device) => device.type === 'levain');
        assert.isDefined(levainReceiver);
        const levainHosting = resolveStoredControllerHosting(levainReceiver.type);
        assert.isDefined(levainHosting);
        expect(levainHosting?.moves).toBe('raw-controllers');
        expect(levainHosting?.controllerDefaults.has(1)).toBe(true);
        expect(levainHosting?.controllerDefaults.has(11)).toBe(true);
        expect(resolveStoredControllerHosting('fermenter')).toBeNull();
        expect(midiStore.value?.pitchBendByClipId[sitarClipId]?.map((event) => [event.value, event.beat])).toEqual([
            [0, 0],
            [1200, 128.5],
            [0, 129.5],
            [-900, 240.5],
            [0, 241.5],
            [1500, 384.5],
            [0, 385.5],
            [0, 440],
        ]);
        const sitarFrameAtBeat = (beat: number) => Math.round(beat * (60 / 132) * 48_000);
        const sitarChannelBend = projectChannelBend({
            clips: [
                {
                    clip: sitarClip,
                    controlChanges: midiStore.value?.ccByClipId[sitarClipId] ?? [],
                    pitchBends: midiStore.value?.pitchBendByClipId[sitarClipId] ?? [],
                },
            ],
            frameAtBeat: sitarFrameAtBeat,
        });
        const sitarBendNotes = absoluteNotes(naanSitar).filter((note) =>
            [128.5, 240.5, 384.5].includes(note.absoluteStart)
        );
        expect(sitarBendNotes).toHaveLength(3);
        expect(
            sitarBendNotes.map(
                (note) =>
                    projectNoteExpressionCurves({
                        note,
                        channelBend: sitarChannelBend,
                        startBeat: note.absoluteStart,
                        releaseFrame: sitarFrameAtBeat(note.absoluteStart + note.duration),
                        frameAtBeat: sitarFrameAtBeat,
                    }).atStart
            )
        ).toEqual([
            { pressure: 35, slide: 0, pitchBend: 1200, pitchBendRangeSemitones: 2 },
            { pressure: 35, slide: 0, pitchBend: -900, pitchBendRangeSemitones: 2 },
            { pressure: 35, slide: 0, pitchBend: 1500, pitchBendRangeSemitones: 2 },
        ]);
        const expectedSitarPressure = Array.from({ length: 8 }, () => [26, 35, 44, 53, 62, 71, 80, 89]).flat();
        const expectedLevainPressure = Array.from({ length: 25 }, () => [41, 56, 71]).flat();
        const sitarPressure = absoluteNotes(naanSitar).map((note) => note.pressure);
        const levainPressure = absoluteNotes(levainStrings).map((note) => note.pressure);
        expect(sitarPressure).toEqual(expectedSitarPressure);
        expect(levainPressure).toEqual(expectedLevainPressure);
        expect(sitarPressure.map((value) => (value ?? 0) / 127)).toEqual(
            expectedSitarPressure.map((value) => value / 127)
        );
        expect(levainPressure.map((value) => (value ?? 0) / 127)).toEqual(
            expectedLevainPressure.map((value) => value / 127)
        );

        const bassSidechain = bass.devices.find((device) => device.type === 'builtin-sidechain-compressor');
        const chordSidechain = dubChords.devices.find((device) => device.type === 'builtin-sidechain-compressor');
        const subSidechain = subHarmonics.devices.find((device) => device.type === 'builtin-sidechain-compressor');
        const stringsSidechain = levainStrings.devices.find((device) => device.type === 'builtin-sidechain-compressor');
        assert.isDefined(bassSidechain);
        assert.isDefined(chordSidechain);
        assert.isDefined(subSidechain);
        assert.isDefined(stringsSidechain);
        expect(
            sidechainStore.value?.routes.map((route) => ({
                sourceTrackId: route.sourceTrackId,
                targetTrackId: route.targetTrackId,
                targetDeviceId: route.targetDeviceId,
                targetParameterId: route.targetParameterId,
            }))
        ).toEqual([
            {
                sourceTrackId: kick.id,
                targetTrackId: bass.id,
                targetDeviceId: bassSidechain.id,
                targetParameterId: 'sc-comp-threshold',
            },
            {
                sourceTrackId: kick.id,
                targetTrackId: dubChords.id,
                targetDeviceId: chordSidechain.id,
                targetParameterId: 'sc-comp-threshold',
            },
            {
                sourceTrackId: kick.id,
                targetTrackId: subHarmonics.id,
                targetDeviceId: subSidechain.id,
                targetParameterId: 'sc-comp-threshold',
            },
            {
                sourceTrackId: kick.id,
                targetTrackId: levainStrings.id,
                targetDeviceId: stringsSidechain.id,
                targetParameterId: 'sc-comp-threshold',
            },
        ]);
    });

    it('programs the demo automation lanes and converts their timeline writes', () => {
        const tracks = currentTracks();
        const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
        const levainStrings = requireTrack(tracks, 'Levain Strings');

        const master = tracks.find((track) => track.name === 'Master');
        assert.isDefined(master);
        const masterWidener = master.devices.find((device) => device.type === 'builtin-stereo-widener');
        assert.isDefined(masterWidener);
        expect(masterWidener.parameterValues['width-amount']).toBe(1);
        expect(masterWidener.parameterValues['width-mono-bass-steep']).toBe(1);
        const masterWidthParameterId = `${masterWidener.id}:width-amount`;

        expect(automationStore.value?.lanes.map((lane) => [trackNameById.get(lane.trackId), lane.parameterId])).toEqual(
            [
                ['Hypnotic Sequence', 'filterCutoff'],
                ['Hypnotic Sequence', 'gain'],
                ['Rolling Bass', 'gain'],
                ['Dub Chords', 'gain'],
                ['Warehouse Atmosphere', 'filterCutoff'],
                ['Metal Dialogue', 'gain'],
                ['Dotted Delay', 'feedback'],
                ...[
                    'Toaster Kick',
                    'Toaster Snare',
                    'Toaster Closed HH',
                    'Toaster Open HH',
                    'Toaster Clap',
                    'Toaster Rim',
                    'Toaster Low Tom',
                    'Toaster Mid Tom',
                    'Toaster Hi Tom',
                    'Toaster Crash',
                    'Toaster Ride',
                    'Toaster Cowbell',
                    'Toaster Clave',
                    'Toaster Shaker',
                    'Toaster FM Block',
                    'Toaster FM Bell',
                ].map((trackName) => [trackName, 'gain']),
                ['Sub Harmonics', 'gain'],
                ['Sub Harmonics', 'filterCutoff'],
                ['Glass Bells', 'gain'],
                ['Naan Sitar', 'gain'],
                ['Pullman Organ', 'gain'],
                ['Levain Strings', 'gain'],
                ['Levain Strings', 'pan'],
                ['Grand Boule Piano', 'masterGain'],
                ['Proof Chamber', 'decay'],
                ['Master', masterWidthParameterId],
            ]
        );
        const expectAutomationPoints = (
            trackName: string,
            parameterId: string,
            expectedPoints: readonly (readonly [number, number])[]
        ) => {
            const lane = automationStore.value?.lanes.find(
                (candidate) =>
                    trackNameById.get(candidate.trackId) === trackName && candidate.parameterId === parameterId
            );
            assert.isDefined(lane, `${trackName}: ${parameterId}`);
            expect(
                lane.points.map((point) => [point.beat, point.value]),
                `${trackName}: ${parameterId}`
            ).toEqual(expectedPoints.map(([beat, value]) => [beat, expect.closeTo(value, 12)]));
        };
        expectAutomationPoints('Hypnotic Sequence', 'filterCutoff', [
            [0, 520],
            [32, 900],
            [96, 2800],
            [124, 7200],
            [128, 620],
            [160, 760],
            [172, 7800],
            [176, 3600],
            [240, 6200],
            [352, 2400],
            [440, 680],
            [448, 480],
        ]);
        expectAutomationPoints('Hypnotic Sequence', 'gain', [
            [0, 0.36],
            [96, 0.46],
            [128, 0.28],
            [176, 0.5],
            [352, 0.4],
            [448, 0.24],
        ]);
        expectAutomationPoints('Rolling Bass', 'gain', [
            [0, 0],
            [28, 0],
            [32, 0.72],
            [124, 0.78],
            [128, 0],
            [172, 0],
            [176, 0.82],
            [352, 0.72],
            [440, 0],
            [448, 0],
        ]);
        expectAutomationPoints('Dub Chords', 'gain', [
            [0, 0],
            [32, 0.42],
            [96, 0.5],
            [128, 0.46],
            [176, 0.56],
            [352, 0.4],
            [448, 0.2],
        ]);
        expectAutomationPoints('Warehouse Atmosphere', 'filterCutoff', [
            [0, 700],
            [96, 1500],
            [128, 2400],
            [160, 4200],
            [176, 1100],
            [352, 1600],
            [448, 600],
        ]);
        expectAutomationPoints('Metal Dialogue', 'gain', [
            [0, 0],
            [64, 0.34],
            [128, 0.26],
            [176, 0.42],
            [352, 0.3],
            [448, 0.12],
        ]);
        expectAutomationPoints('Dotted Delay', 'feedback', [
            [0, 0.36],
            [124, 0.58],
            [128, 0.64],
            [172, 0.72],
            [176, 0.4],
            [448, 0.32],
        ]);
        const expectedPadAutomation = {
            'Toaster Kick': [
                [0, 0.42],
                [32, 0.52],
                [128, 0.2],
                [176, 0.58],
                [272, 0.66],
                [352, 0.44],
                [448, 0.24],
            ],
            'Toaster Snare': [
                [0, 0.46],
                [32, 0.56],
                [128, 0.24],
                [176, 0.63],
                [272, 0.71],
                [352, 0.48],
                [448, 0.24],
            ],
            'Toaster Closed HH': [
                [0, 0.5],
                [32, 0.6],
                [128, 0.28],
                [176, 0.68],
                [272, 0.76],
                [352, 0.52],
                [448, 0.24],
            ],
            'Toaster Open HH': [
                [0, 0.54],
                [32, 0.52],
                [128, 0.2],
                [176, 0.73],
                [272, 0.81],
                [352, 0.44],
                [448, 0.24],
            ],
            'Toaster Clap': [
                [0, 0.42],
                [32, 0.56],
                [128, 0.24],
                [176, 0.58],
                [272, 0.66],
                [352, 0.48],
                [448, 0.24],
            ],
            'Toaster Rim': [
                [0, 0.46],
                [32, 0.6],
                [128, 0.28],
                [176, 0.63],
                [272, 0.71],
                [352, 0.52],
                [448, 0.24],
            ],
            'Toaster Low Tom': [
                [0, 0.5],
                [32, 0.52],
                [128, 0.2],
                [176, 0.68],
                [272, 0.76],
                [352, 0.44],
                [448, 0.24],
            ],
            'Toaster Mid Tom': [
                [0, 0.54],
                [32, 0.56],
                [128, 0.24],
                [176, 0.73],
                [272, 0.81],
                [352, 0.48],
                [448, 0.24],
            ],
            'Toaster Hi Tom': [
                [0, 0.42],
                [32, 0.6],
                [128, 0.28],
                [176, 0.58],
                [272, 0.66],
                [352, 0.52],
                [448, 0.24],
            ],
            'Toaster Crash': [
                [0, 0.46],
                [32, 0.52],
                [128, 0.2],
                [176, 0.63],
                [272, 0.71],
                [352, 0.44],
                [448, 0.24],
            ],
            'Toaster Ride': [
                [0, 0.5],
                [32, 0.56],
                [128, 0.24],
                [176, 0.68],
                [272, 0.76],
                [352, 0.48],
                [448, 0.24],
            ],
            'Toaster Cowbell': [
                [0, 0.54],
                [32, 0.6],
                [128, 0.28],
                [176, 0.73],
                [272, 0.81],
                [352, 0.52],
                [448, 0.24],
            ],
            'Toaster Clave': [
                [0, 0.42],
                [32, 0.52],
                [128, 0.2],
                [176, 0.58],
                [272, 0.66],
                [352, 0.44],
                [448, 0.24],
            ],
            'Toaster Shaker': [
                [0, 0.46],
                [32, 0.56],
                [128, 0.24],
                [176, 0.63],
                [272, 0.71],
                [352, 0.48],
                [448, 0.24],
            ],
            'Toaster FM Block': [
                [0, 0.5],
                [32, 0.6],
                [128, 0.28],
                [176, 0.68],
                [272, 0.76],
                [352, 0.52],
                [448, 0.24],
            ],
            'Toaster FM Bell': [
                [0, 0.54],
                [32, 0.52],
                [128, 0.2],
                [176, 0.73],
                [272, 0.81],
                [352, 0.44],
                [448, 0.24],
            ],
        } as const;
        for (const [trackName, expectedPoints] of Object.entries(expectedPadAutomation)) {
            expectAutomationPoints(trackName, 'gain', expectedPoints);
        }
        expectAutomationPoints('Sub Harmonics', 'gain', [
            [0, 0],
            [64, 0.48],
            [128, 0],
            [176, 0.68],
            [272, 0.76],
            [352, 0.48],
            [440, 0],
            [448, 0],
        ]);
        expectAutomationPoints('Sub Harmonics', 'filterCutoff', [
            [64, 500],
            [128, 1600],
            [176, 900],
            [272, 2400],
            [448, 400],
        ]);
        expectAutomationPoints('Glass Bells', 'gain', [
            [0, 0.18],
            [96, 0.38],
            [128, 0.55],
            [176, 0.32],
            [272, 0.48],
            [448, 0.16],
        ]);
        expectAutomationPoints('Naan Sitar', 'gain', [
            [0, 0],
            [124, 0],
            [128, 0.52],
            [160, 0.2],
            [240, 0.55],
            [272, 0.62],
            [352, 0.28],
            [448, 0],
        ]);
        expectAutomationPoints('Pullman Organ', 'gain', [
            [0, 0],
            [64, 0.28],
            [128, 0.42],
            [176, 0.32],
            [272, 0.45],
            [448, 0.12],
        ]);
        expectAutomationPoints('Levain Strings', 'gain', [
            [0, 0],
            [32, 0.18],
            [128, 0.5],
            [176, 0.32],
            [272, 0.48],
            [352, 0.35],
            [448, 0],
        ]);
        expectAutomationPoints('Levain Strings', 'pan', [
            [0, -0.2],
            [128, 0.65],
            [176, -0.35],
            [352, 0.55],
            [448, -0.2],
        ]);
        expectAutomationPoints('Grand Boule Piano', 'masterGain', [
            [0, 0],
            [96, 0.45],
            [128, 0.15],
            [176, 0.5],
            [272, 0.65],
            [448, 0],
        ]);
        expectAutomationPoints('Proof Chamber', 'decay', [
            [0, 0.58],
            [128, 0.9],
            [176, 0.68],
            [272, 0.76],
            [448, 0.52],
        ]);
        expectAutomationPoints('Master', masterWidthParameterId, [
            [0, 1],
            [128, 1.25],
            [176, 1.1],
            [272, 1.35],
            [448, 0.9],
        ]);

        const masterWidthLane = automationStore.value?.lanes.find(
            (lane) => lane.trackId === master.id && lane.parameterId === masterWidthParameterId
        );
        assert.isDefined(masterWidthLane);
        const secondsPerBeat = 60 / 132;
        const projectedMasterWidth = projectStripAutomationWrites({
            track: master,
            admittedSendBusIds: [],
            lanes: [masterWidthLane],
            regionStartSeconds: 0,
            durationSeconds: secondsPerBeat,
            changes: [{ beat: 0, tempo: 132 }],
            projectBeatToSeconds: (beat) => beat * secondsPerBeat,
            sampleRate: 48_000,
            compensationDelaySec: 0,
            vcaMultiplier: 1,
            slewTickSeconds: 0,
            resolveLaneCeiling: getAutomationLaneCeiling,
            deviceEntries: [{ deviceId: masterWidener.id, deviceType: masterWidener.type }],
            deviceParameterLaw: {
                acceptsAutomation: ({ deviceId, deviceType, parameterId }) =>
                    deviceId === masterWidener.id &&
                    masterWidener.parameterValues[parameterId] !== undefined &&
                    isDeviceParameterAutomatable({ deviceType, paramId: parameterId }),
                clampValue: clampDeviceParameterValue,
                quantiseValue: quantiseDeviceParameterValue,
            },
        });
        expect(projectedMasterWidth.outcome).toBe('converted');
        if (projectedMasterWidth.outcome !== 'converted') {
            throw new Error('Master Width automation was not converted');
        }
        const masterWidthWrite = projectedMasterWidth.entries.find(
            (entry) => entry.target.kind === 'device-parameter' && entry.target.deviceId === masterWidener.id
        );
        assert.isDefined(masterWidthWrite);
        expect(masterWidthWrite.target).toEqual({
            kind: 'device-parameter',
            trackId: master.id,
            deviceId: masterWidener.id,
            parameterId: 'width-amount',
        });
        expect(masterWidthWrite.writes[0]).toEqual({ shape: 'step', value: 1, time: 0 });

        const levainPanLane = automationStore.value?.lanes.find(
            (lane) => lane.trackId === levainStrings.id && lane.parameterId === 'pan'
        );
        assert.isDefined(levainPanLane);
        expect(levainPanLane.minValue).toBe(-1);
        expect(levainPanLane.maxValue).toBe(1);
        const projectedLevainPan = projectStripAutomationWrites({
            track: levainStrings,
            admittedSendBusIds: [],
            lanes: [levainPanLane],
            regionStartSeconds: 0,
            durationSeconds: secondsPerBeat,
            changes: [{ beat: 0, tempo: 132 }],
            projectBeatToSeconds: (beat) => beat * secondsPerBeat,
            sampleRate: 48_000,
            compensationDelaySec: 0,
            vcaMultiplier: 1,
            slewTickSeconds: 0,
            resolveLaneCeiling: getAutomationLaneCeiling,
            deviceEntries: [],
            deviceParameterLaw: {
                acceptsAutomation: () => false,
                clampValue: clampDeviceParameterValue,
                quantiseValue: quantiseDeviceParameterValue,
            },
        });
        expect(projectedLevainPan.outcome).toBe('converted');
        if (projectedLevainPan.outcome !== 'converted') {
            throw new Error('Levain pan automation was not converted');
        }
        const levainPanWrite = projectedLevainPan.entries.find((entry) => entry.target.kind === 'track-pan');
        assert.isDefined(levainPanWrite);
        expect(levainPanWrite.target).toEqual({ kind: 'track-pan', trackId: levainStrings.id });
        expect(levainPanWrite.writes[0]).toEqual({ shape: 'step', value: -10, time: 0 });
    });
});
