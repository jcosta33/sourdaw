import { assert, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import { getFactoryDrumKitByIndex, resolveDrumKitBy } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { chordTrackStore, midiStore } from '#/modules/MIDI/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { getDrumKitDefByIndex } from '#/modules/Synth/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { handleCreateProjectFromTemplate } from '../../../../handlers/projectTemplate/handleCreateProjectFromTemplate';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { projectStore } from '../../../../stores/projectStore';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

it('loads Concrete Pulse as an editable techno arrangement with its intended groove and automation', async () => {
    fillActionDispatchRegisteredPorts();
    registerDeviceEnginePorts();
    registerProjectLifecycle();
    registerHandlerMap({ createProjectFromTemplate: handleCreateProjectFromTemplate });

    await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId: 'demo-concrete-pulse' } });

    expect(projectStore.value).toMatchObject({ name: 'Concrete Pulse (Demo)', keyRoot: 5, scaleName: 'minor' });
    expect(transportStore.value).toMatchObject({ tempo: 132, loopEnd: 320, isLooping: true });

    const tracks = trackStore.value?.tracks ?? [];
    expect(tracks.map((track) => track.name)).toEqual([
        'Master',
        'Concrete Hall',
        'Dotted Delay',
        'Drum Pressure',
        'Drums',
        'Kick',
        'Clap',
        'Closed Hat',
        'Open Hat',
        'Cowbell',
        'Rim & Shaker',
        'Rolling Bass',
        'Sequences & Chords',
        'Hypnotic Sequence',
        'Dub Chords',
        'Atmosphere & Metal',
        'Warehouse Atmosphere',
        'Metal Dialogue',
    ]);

    const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
    expect(
        tracks.flatMap((track) => track.sends.map((send) => [track.name, trackNameById.get(send.busId), send.level]))
    ).toEqual([
        ['Kick', 'Drum Pressure', 0.2],
        ['Clap', 'Drum Pressure', 0.2],
        ['Clap', 'Concrete Hall', 0.22],
        ['Closed Hat', 'Drum Pressure', 0.2],
        ['Open Hat', 'Drum Pressure', 0.2],
        ['Open Hat', 'Concrete Hall', 0.12],
        ['Cowbell', 'Drum Pressure', 0.2],
        ['Rim & Shaker', 'Drum Pressure', 0.2],
        ['Hypnotic Sequence', 'Dotted Delay', 0.34],
        ['Hypnotic Sequence', 'Concrete Hall', 0.14],
        ['Dub Chords', 'Dotted Delay', 0.28],
        ['Dub Chords', 'Concrete Hall', 0.38],
        ['Warehouse Atmosphere', 'Concrete Hall', 0.45],
        ['Metal Dialogue', 'Dotted Delay', 0.3],
        ['Metal Dialogue', 'Concrete Hall', 0.24],
    ]);

    const kick = tracks.find((track) => track.name === 'Kick');
    const bass = tracks.find((track) => track.name === 'Rolling Bass');
    const sequence = tracks.find((track) => track.name === 'Hypnotic Sequence');
    const dubChords = tracks.find((track) => track.name === 'Dub Chords');
    const metal = tracks.find((track) => track.name === 'Metal Dialogue');
    assert.isDefined(kick);
    assert.isDefined(bass);
    assert.isDefined(sequence);
    assert.isDefined(dubChords);
    assert.isDefined(metal);

    const absoluteNotes = (track: NonNullable<typeof kick>) =>
        track.clips.flatMap((clip) => {
            const notes = midiStore.value?.notesByClipId[clip.id];
            assert.isDefined(notes, clip.name);
            return notes.map((note) => ({ ...note, absoluteStart: clip.startBeat + note.startBeat }));
        });

    const expectedMidiParts = [
        {
            trackName: 'Kick',
            clipNames: ['Four on the Floor', 'Four on the Floor'],
            noteCount: 280,
            firstNote: { absoluteStart: 0, pitch: 36 },
        },
        {
            trackName: 'Clap',
            clipNames: ['Backbeat', 'Backbeat'],
            noteCount: 116,
            firstNote: { absoluteStart: 33, pitch: 40 },
        },
        {
            trackName: 'Closed Hat',
            clipNames: ['Closed Motion', 'Closed Motion'],
            noteCount: 576,
            firstNote: { absoluteStart: 0, pitch: 42 },
        },
        {
            trackName: 'Open Hat',
            clipNames: ['Offbeat Air', 'Offbeat Air'],
            noteCount: 232,
            firstNote: { absoluteStart: 32.5, pitch: 46 },
        },
        {
            trackName: 'Cowbell',
            clipNames: ['Cowbell Lift', 'Cowbell Lift'],
            noteCount: 256,
            firstNote: { absoluteStart: 96, pitch: 56 },
        },
        {
            trackName: 'Rim & Shaker',
            clipNames: ['Syncopated Machinery', 'Syncopated Machinery'],
            noteCount: 212,
            firstNote: { absoluteStart: 64.75, pitch: 37 },
        },
        {
            trackName: 'Rolling Bass',
            clipNames: ['Rolling Offbeats', 'Rolling Offbeats'],
            noteCount: 464,
            firstNote: { absoluteStart: 32.5, pitch: 41 },
        },
        {
            trackName: 'Hypnotic Sequence',
            clipNames: ['Hypnotic Cells', 'Hypnotic Cells', 'Weightless Sequence'],
            noteCount: 1078,
            firstNote: { absoluteStart: 0, pitch: 65 },
        },
        {
            trackName: 'Dub Chords',
            clipNames: ['Dub Stabs', 'Dub Stabs', 'Breakdown Chords'],
            noteCount: 504,
            firstNote: { absoluteStart: 33.5, pitch: 56 },
        },
        {
            trackName: 'Warehouse Atmosphere',
            clipNames: ['Warehouse Tone'],
            noteCount: 20,
            firstNote: { absoluteStart: 0, pitch: 41 },
        },
        {
            trackName: 'Metal Dialogue',
            clipNames: ['Metal Answers', 'Metal Answers', 'Breakdown Signals'],
            noteCount: 162,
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
                return !drumKit?.voices.some((voice) => pitch >= voice.pitchRange[0] && pitch <= voice.pitchRange[1]);
            })
            .map(({ pitch }) => pitch);
        expect(unsupportedPitches, `${trackName}: pitches without a kit voice`).toEqual([]);
    }

    const kickNotes = absoluteNotes(kick);
    expect(kickNotes.slice(0, 8).map((note) => note.absoluteStart)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(kickNotes.filter((note) => note.absoluteStart >= 128 && note.absoluteStart < 160)).toEqual([]);
    expect(kickNotes.some((note) => note.absoluteStart === 176)).toBe(true);
    expect(kickNotes.some((note) => note.absoluteStart === 312)).toBe(false);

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

    const bassSidechain = bass.devices.find((device) => device.type === 'builtin-sidechain-compressor');
    const chordSidechain = dubChords.devices.find((device) => device.type === 'builtin-sidechain-compressor');
    assert.isDefined(bassSidechain);
    assert.isDefined(chordSidechain);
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
    ]);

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
    const arrangement = arrangementState?.arrangements.find(({ id }) => id === arrangementState.activeArrangementId);
    assert.isDefined(arrangement);
    expect(arrangement.midi.notesByClipId).toEqual(midiStore.value?.notesByClipId);
    expect(arrangement.tracks.tracks.map((track) => track.id)).toEqual(tracks.map((track) => track.id));

    expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual([
        ['Signal', 0],
        ['Bass In', 32],
        ['Cowbell Lift', 96],
        ['Beatless', 128],
        ['Ignition', 160],
        ['Full Circuit', 176],
        ['Decay', 272],
        ['Last Bar', 316],
    ]);
    expect(markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])).toEqual([
        ['Signal', 0, 32],
        ['Contact', 32, 96],
        ['Overdrive', 96, 128],
        ['Weightless', 128, 160],
        ['Ignition', 160, 176],
        ['Full Circuit', 176, 272],
        ['Decay', 272, 320],
    ]);

    expect(automationStore.value?.lanes.map((lane) => [trackNameById.get(lane.trackId), lane.parameterId])).toEqual([
        ['Hypnotic Sequence', 'filterCutoff'],
        ['Hypnotic Sequence', 'gain'],
        ['Rolling Bass', 'gain'],
        ['Dub Chords', 'gain'],
        ['Warehouse Atmosphere', 'filterCutoff'],
        ['Metal Dialogue', 'gain'],
        ['Dotted Delay', 'feedback'],
    ]);
    const expectAutomationPoints = (
        trackName: string,
        parameterId: string,
        expectedPoints: readonly (readonly [number, number])[]
    ) => {
        const lane = automationStore.value?.lanes.find(
            (candidate) => trackNameById.get(candidate.trackId) === trackName && candidate.parameterId === parameterId
        );
        assert.isDefined(lane, `${trackName}: ${parameterId}`);
        expect(
            lane.points.map((point) => [point.beat, point.value]),
            `${trackName}: ${parameterId}`
        ).toEqual(expectedPoints);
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
        [272, 2400],
        [312, 680],
        [320, 480],
    ]);
    expectAutomationPoints('Hypnotic Sequence', 'gain', [
        [0, 0.36],
        [96, 0.46],
        [128, 0.28],
        [176, 0.5],
        [304, 0.4],
        [320, 0.24],
    ]);
    expectAutomationPoints('Rolling Bass', 'gain', [
        [0, 0],
        [28, 0],
        [32, 0.72],
        [124, 0.78],
        [128, 0],
        [172, 0],
        [176, 0.82],
        [304, 0.72],
        [312, 0],
        [320, 0],
    ]);
    expectAutomationPoints('Dub Chords', 'gain', [
        [0, 0],
        [32, 0.42],
        [96, 0.5],
        [128, 0.46],
        [176, 0.56],
        [304, 0.4],
        [320, 0.2],
    ]);
    expectAutomationPoints('Warehouse Atmosphere', 'filterCutoff', [
        [0, 700],
        [96, 1500],
        [128, 2400],
        [160, 4200],
        [176, 1100],
        [272, 1600],
        [320, 600],
    ]);
    expectAutomationPoints('Metal Dialogue', 'gain', [
        [0, 0],
        [64, 0.34],
        [128, 0.26],
        [176, 0.42],
        [304, 0.3],
        [320, 0.12],
    ]);
    expectAutomationPoints('Dotted Delay', 'feedback', [
        [0, 0.36],
        [124, 0.58],
        [128, 0.64],
        [172, 0.72],
        [176, 0.4],
        [320, 0.32],
    ]);
});
