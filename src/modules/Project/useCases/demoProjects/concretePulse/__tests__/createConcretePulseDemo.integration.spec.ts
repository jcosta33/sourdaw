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

import { currentTracks, requireTrack, type DemoTrack } from './concretePulseDemoFixtures';
import {
    concretePulseExpectedAutomationLaneRoster,
    CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES,
    CONCRETE_PULSE_EXPECTED_TOASTER_PAD_GAIN_AUTOMATION,
} from './concretePulseExpectedAutomation';
import {
    CONCRETE_PULSE_EXPECTED_BASS_FIRST_NOTE_STARTS,
    CONCRETE_PULSE_EXPECTED_CHORD_EVENT_PREFIX,
    CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES,
    CONCRETE_PULSE_EXPECTED_DRUM_TRACK_NAMES,
    CONCRETE_PULSE_EXPECTED_KICK_FIRST_NOTE_STARTS,
    CONCRETE_PULSE_EXPECTED_MARKERS,
    CONCRETE_PULSE_EXPECTED_METAL_NOTE_PREFIX,
    CONCRETE_PULSE_EXPECTED_METAL_NOTES_128_TO_160,
    CONCRETE_PULSE_EXPECTED_MIDI_PARTS,
    CONCRETE_PULSE_EXPECTED_SECTIONS,
    CONCRETE_PULSE_EXPECTED_SEQUENCE_NOTE_PREFIX,
} from './concretePulseExpectedMidi';
import {
    CONCRETE_PULSE_EXPECTED_LEVAIN_PRESSURE,
    CONCRETE_PULSE_EXPECTED_PROJECTED_CONTROLLERS,
    CONCRETE_PULSE_EXPECTED_SENDS,
    CONCRETE_PULSE_EXPECTED_SITAR_BEND_AT_START,
    CONCRETE_PULSE_EXPECTED_SITAR_BEND_NOTE_STARTS,
    CONCRETE_PULSE_EXPECTED_SITAR_PITCH_BENDS,
    CONCRETE_PULSE_EXPECTED_SITAR_PRESSURE,
    concretePulseExpectedSidechainRoutes,
} from './concretePulseExpectedProjection';
import {
    CONCRETE_PULSE_EXPECTED_GROOVE_ASSIGNMENT,
    CONCRETE_PULSE_EXPECTED_GROOVE_SLOTS,
    CONCRETE_PULSE_EXPECTED_GROOVE_SUBDIVISION,
    CONCRETE_PULSE_EXPECTED_SHOWCASE_DEVICES,
    CONCRETE_PULSE_EXPECTED_TOASTER_ARTICULATIONS,
    CONCRETE_PULSE_EXPECTED_TOASTER_FM_PAD_NAMES,
    CONCRETE_PULSE_EXPECTED_TOASTER_PAD_VOLUMES,
    CONCRETE_PULSE_EXPECTED_TRACK_NAMES,
    CONCRETE_PULSE_EXPECTED_VCA_NAMES,
} from './concretePulseExpectedStructure';
import { loadConcretePulseDemo } from './loadConcretePulseDemo';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

function absoluteNotes(track: DemoTrack) {
    return track.clips.flatMap((clip) => {
        const notes = midiStore.value?.notesByClipId[clip.id];
        assert.isDefined(notes, clip.name);
        return notes.map((note) => ({ ...note, absoluteStart: clip.startBeat + note.startBeat }));
    });
}

describe('createConcretePulseDemo', () => {
    beforeAll(async () => {
        await loadConcretePulseDemo();
    });

    it('loads the Concrete Pulse project identity, track roster, Toaster kit, groove and VCA groups', () => {
        expect(projectStore.value).toMatchObject({ name: 'Concrete Pulse (Demo)', keyRoot: 5, scaleName: 'minor' });
        expect(transportStore.value).toMatchObject({ tempo: 132, loopEnd: 448, isLooping: true });

        const tracks = trackStore.value?.tracks ?? [];
        expect(tracks.map((track) => track.name)).toEqual(CONCRETE_PULSE_EXPECTED_TRACK_NAMES);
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
        expect(hydratedToasterKit.pads[9]?.engineParams.cymbal_articulation).toBe(
            CONCRETE_PULSE_EXPECTED_TOASTER_ARTICULATIONS.cymbalArticulationByPad[9]
        );
        expect(hydratedToasterKit.pads[10]?.engineParams.cymbal_articulation).toBe(
            CONCRETE_PULSE_EXPECTED_TOASTER_ARTICULATIONS.cymbalArticulationByPad[10]
        );
        expect(hydratedToasterKit.pads[13]?.engineParams.hand_percussion_articulation).toBe(
            CONCRETE_PULSE_EXPECTED_TOASTER_ARTICULATIONS.handPercussionArticulationByPad[13]
        );
        expect(hydratedToasterKit.pads.slice(0, 6).map((pad) => pad.volume)).toEqual(
            CONCRETE_PULSE_EXPECTED_TOASTER_PAD_VOLUMES
        );
        expect(hydratedToasterKit.pads.slice(14).map((pad) => pad.name)).toEqual(
            CONCRETE_PULSE_EXPECTED_TOASTER_FM_PAD_NAMES
        );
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

        for (const [trackName, deviceType] of Object.entries(CONCRETE_PULSE_EXPECTED_SHOWCASE_DEVICES)) {
            const track = tracks.find((candidate) => candidate.name === trackName);
            assert.isDefined(track, trackName);
            expect(track.devices[0]?.type).toBe(deviceType);
        }
        expect(tracks.find((track) => track.name === 'Levain Strings')?.followChordTrack).toBe(true);
        expect(tracks.find((track) => track.name === 'Proof Chamber')?.devices[0]?.type).toBe('dutch-oven');
        expect(grooveTemplateStore.value?.assignments).toContainEqual(CONCRETE_PULSE_EXPECTED_GROOVE_ASSIGNMENT);
        const concretePush = grooveTemplateStore.value?.templates.find(
            (template) => template.id === 'concrete-pulse-push'
        );
        assert.isDefined(concretePush);
        expect(concretePush.subdivision).toBe(CONCRETE_PULSE_EXPECTED_GROOVE_SUBDIVISION);
        expect(concretePush.slots).toEqual(CONCRETE_PULSE_EXPECTED_GROOVE_SLOTS);

        const playableTracks = tracks.filter((track) => track.kind === 'midi');

        const vcaTracks = tracks.filter((track) => track.kind === 'vca');
        expect(vcaTracks.map((track) => track.name)).toEqual(CONCRETE_PULSE_EXPECTED_VCA_NAMES);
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

        for (const expectedPart of CONCRETE_PULSE_EXPECTED_MIDI_PARTS) {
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

        for (const trackName of CONCRETE_PULSE_EXPECTED_DRUM_TRACK_NAMES) {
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
        expect(kickNotes.slice(0, 8).map((note) => note.absoluteStart)).toEqual(
            CONCRETE_PULSE_EXPECTED_KICK_FIRST_NOTE_STARTS
        );
        expect(kickNotes.filter((note) => note.absoluteStart >= 128 && note.absoluteStart < 160)).toEqual([]);
        expect(kickNotes.some((note) => note.absoluteStart === 176)).toBe(true);
        expect(kickNotes.some((note) => note.absoluteStart === 440)).toBe(false);

        const bassNotes = absoluteNotes(bass);
        expect(bassNotes.slice(0, 8).map((note) => note.absoluteStart)).toEqual(
            CONCRETE_PULSE_EXPECTED_BASS_FIRST_NOTE_STARTS
        );
        expect(bassNotes.every((note) => note.absoluteStart % 1 === 0.5 || note.absoluteStart % 1 === 0.75)).toBe(true);
        expect(bassNotes.some((note) => note.absoluteStart >= 176 && note.absoluteStart < 177)).toBe(true);

        const sequenceNotes = absoluteNotes(sequence);
        expect(sequenceNotes.slice(0, 6).map((note) => [note.absoluteStart, note.pitch])).toEqual(
            CONCRETE_PULSE_EXPECTED_SEQUENCE_NOTE_PREFIX
        );

        const metalNotes = absoluteNotes(metal);
        expect(metalNotes.slice(0, 3).map((note) => [note.absoluteStart, note.pitch])).toEqual(
            CONCRETE_PULSE_EXPECTED_METAL_NOTE_PREFIX
        );
        expect(
            metalNotes
                .filter((note) => note.absoluteStart >= 128 && note.absoluteStart < 160)
                .map((note) => [note.absoluteStart, note.pitch])
        ).toEqual(CONCRETE_PULSE_EXPECTED_METAL_NOTES_128_TO_160);

        expect(
            chordTrackStore.value?.events
                .slice(0, 4)
                .map((event) => [event.beat, event.root, event.quality, event.duration])
        ).toEqual(CONCRETE_PULSE_EXPECTED_CHORD_EVENT_PREFIX);
        const dubChordNotes = absoluteNotes(dubChords);
        const chordPitchesAt = (beat: number) =>
            dubChordNotes.filter((note) => note.absoluteStart === beat).map((note) => note.pitch);
        expect(chordPitchesAt(33.5)).toEqual(CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES[33.5]);
        expect(chordPitchesAt(65.5)).toEqual(CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES[65.5]);
        expect(chordPitchesAt(144)).toEqual(CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES[144]);
        expect(chordPitchesAt(160)).toEqual(CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES[160]);
        expect(chordPitchesAt(177.5)).toEqual(CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES[177.5]);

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

        expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual(
            CONCRETE_PULSE_EXPECTED_MARKERS
        );
        expect(
            markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])
        ).toEqual(CONCRETE_PULSE_EXPECTED_SECTIONS);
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
        ).toEqual(CONCRETE_PULSE_EXPECTED_SENDS);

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
        expect(projectedControllers).toEqual(CONCRETE_PULSE_EXPECTED_PROJECTED_CONTROLLERS);
        const levainReceiver = levainStrings.devices.find((device) => device.type === 'levain');
        assert.isDefined(levainReceiver);
        const levainHosting = resolveStoredControllerHosting(levainReceiver.type);
        assert.isDefined(levainHosting);
        expect(levainHosting?.moves).toBe('raw-controllers');
        expect(levainHosting?.controllerDefaults.has(1)).toBe(true);
        expect(levainHosting?.controllerDefaults.has(11)).toBe(true);
        expect(resolveStoredControllerHosting('fermenter')).toBeNull();
        expect(midiStore.value?.pitchBendByClipId[sitarClipId]?.map((event) => [event.value, event.beat])).toEqual(
            CONCRETE_PULSE_EXPECTED_SITAR_PITCH_BENDS
        );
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
            CONCRETE_PULSE_EXPECTED_SITAR_BEND_NOTE_STARTS.includes(note.absoluteStart)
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
        ).toEqual(CONCRETE_PULSE_EXPECTED_SITAR_BEND_AT_START);
        const expectedSitarPressure = CONCRETE_PULSE_EXPECTED_SITAR_PRESSURE;
        const expectedLevainPressure = CONCRETE_PULSE_EXPECTED_LEVAIN_PRESSURE;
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
        ).toEqual(
            concretePulseExpectedSidechainRoutes({
                kickTrackId: kick.id,
                bassTrackId: bass.id,
                dubChordsTrackId: dubChords.id,
                subHarmonicsTrackId: subHarmonics.id,
                levainStringsTrackId: levainStrings.id,
                bassSidechainDeviceId: bassSidechain.id,
                chordSidechainDeviceId: chordSidechain.id,
                subSidechainDeviceId: subSidechain.id,
                stringsSidechainDeviceId: stringsSidechain.id,
            })
        );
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
            concretePulseExpectedAutomationLaneRoster(masterWidthParameterId)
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
        expectAutomationPoints(
            'Hypnotic Sequence',
            'filterCutoff',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.hypnoticSequenceFilterCutoff
        );
        expectAutomationPoints(
            'Hypnotic Sequence',
            'gain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.hypnoticSequenceGain
        );
        expectAutomationPoints('Rolling Bass', 'gain', CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.rollingBassGain);
        expectAutomationPoints('Dub Chords', 'gain', CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.dubChordsGain);
        expectAutomationPoints(
            'Warehouse Atmosphere',
            'filterCutoff',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.warehouseAtmosphereFilterCutoff
        );
        expectAutomationPoints(
            'Metal Dialogue',
            'gain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.metalDialogueGain
        );
        expectAutomationPoints(
            'Dotted Delay',
            'feedback',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.dottedDelayFeedback
        );
        const expectedPadAutomation = CONCRETE_PULSE_EXPECTED_TOASTER_PAD_GAIN_AUTOMATION;
        for (const [trackName, expectedPoints] of Object.entries(expectedPadAutomation)) {
            expectAutomationPoints(trackName, 'gain', expectedPoints);
        }
        expectAutomationPoints(
            'Sub Harmonics',
            'gain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.subHarmonicsGain
        );
        expectAutomationPoints(
            'Sub Harmonics',
            'filterCutoff',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.subHarmonicsFilterCutoff
        );
        expectAutomationPoints('Glass Bells', 'gain', CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.glassBellsGain);
        expectAutomationPoints('Naan Sitar', 'gain', CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.naanSitarGain);
        expectAutomationPoints(
            'Pullman Organ',
            'gain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.pullmanOrganGain
        );
        expectAutomationPoints(
            'Levain Strings',
            'gain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.levainStringsGain
        );
        expectAutomationPoints(
            'Levain Strings',
            'pan',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.levainStringsPan
        );
        expectAutomationPoints(
            'Grand Boule Piano',
            'masterGain',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.grandBoulePianoMasterGain
        );
        expectAutomationPoints(
            'Proof Chamber',
            'decay',
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.proofChamberDecay
        );
        expectAutomationPoints(
            'Master',
            masterWidthParameterId,
            CONCRETE_PULSE_EXPECTED_AUTOMATION_POINT_TABLES.masterWidthAmount
        );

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
