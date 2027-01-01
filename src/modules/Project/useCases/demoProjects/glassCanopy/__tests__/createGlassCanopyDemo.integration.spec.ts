import { assert, beforeAll, describe, expect, it, vi } from 'vitest';

import { markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    getFactoryDrumKitByIndex,
    projectNoteExpressionCurves,
    resolveDrumKitBy,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { chordTrackStore, grooveTemplateStore, midiStore } from '#/modules/MIDI/stores';
import { projectChannelBend } from '#/modules/MIDI/useCases';
import { getDrumKitDefByIndex } from '#/modules/Synth/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { getTimeSignatureAtBeat } from '#/modules/Transport/useCases';

import {
    expectColdReopenPreservesDurableState,
    expectRealMidiEditCanBeUndone,
} from '../../../../__tests__/durableDemoSnapshotTestHelper';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { projectStore } from '../../../../stores/projectStore';

import {
    GLASS_CANOPY_EXPECTED_LEVAIN_CONTROLLERS,
    GLASS_CANOPY_EXPECTED_LEVAIN_KEY_RANGES,
    GLASS_CANOPY_EXPECTED_LEVAIN_SECTIONS,
    GLASS_CANOPY_EXPECTED_THEME_BEND_AT_START,
    GLASS_CANOPY_EXPECTED_THEME_BEND_NOTE_STARTS,
    GLASS_CANOPY_EXPECTED_THEME_NOTE_PREFIX,
    GLASS_CANOPY_EXPECTED_THEME_PITCH_BENDS,
} from './glassCanopyExpectedExpression';
import { GLASS_CANOPY_EXPECTED_SEND_MATRIX } from './glassCanopyExpectedRouting';
import {
    GLASS_CANOPY_EXPECTED_DEVICE_TYPES,
    GLASS_CANOPY_EXPECTED_DRUM_PITCHES,
    GLASS_CANOPY_EXPECTED_GLASS_BELLS_CHORUS,
    GLASS_CANOPY_EXPECTED_SYNTH_PARAMETERS,
} from './glassCanopyExpectedScoring';
import {
    GLASS_CANOPY_EXPECTED_AUTOMATION,
    GLASS_CANOPY_EXPECTED_FERMENTER_PARAMETERS,
} from './glassCanopyExpectedState';
import {
    GLASS_CANOPY_EXPECTED_CHORD_CYCLE,
    GLASS_CANOPY_EXPECTED_GROOVE_ASSIGNMENT,
    GLASS_CANOPY_EXPECTED_MARKERS,
    GLASS_CANOPY_EXPECTED_OUTPUT_BUS_BY_TRACK,
    GLASS_CANOPY_EXPECTED_SECTIONS,
    GLASS_CANOPY_EXPECTED_TRACK_NAMES,
    GLASS_CANOPY_EXPECTED_VCA_NAMES,
} from './glassCanopyExpectedStructure';
import { loadGlassCanopyDemo } from './loadGlassCanopyDemo';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

function absoluteNotes(track: Track) {
    return track.clips.flatMap((clip) => {
        const notes = midiStore.value?.notesByClipId[clip.id];
        assert.isDefined(notes, clip.name);
        return notes.map((note) => ({ ...note, absoluteStart: clip.startBeat + note.startBeat }));
    });
}

function expectFourFourMeter(): void {
    expect([transportStore.value?.timeSignatureNumerator, transportStore.value?.timeSignatureDenominator]).toEqual([
        4, 4,
    ]);
    expect([0, 4, 332, 335].map((beat) => getTimeSignatureAtBeat(beat))).toEqual([
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
        { numerator: 4, denominator: 4 },
    ]);
}

describe('createGlassCanopyDemo', () => {
    beforeAll(async () => {
        await loadGlassCanopyDemo();
    }, 60_000);

    it('loads the Glass Canopy identity, track roster, editable MIDI routing and structure', () => {
        expect(projectStore.value).toMatchObject({ name: 'Glass Canopy (Demo)', keyRoot: 2, scaleName: 'major' });
        expect(transportStore.value).toMatchObject({ tempo: 74, loopEnd: 336, isLooping: true });
        expectFourFourMeter();
        expect(336 * (60 / 74)).toBeCloseTo(272.43, 2);

        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));
        expect(tracks.map((track) => track.name)).toEqual(GLASS_CANOPY_EXPECTED_TRACK_NAMES);

        const playableTracks = tracks.filter((track) => track.kind === 'midi');
        expect(playableTracks).toHaveLength(30);
        for (const track of playableTracks) {
            expect(track.muted, `${track.name}: playable track is unmuted`).toBe(false);
            const expectedOutputBusName = GLASS_CANOPY_EXPECTED_OUTPUT_BUS_BY_TRACK[track.name];
            assert.isDefined(expectedOutputBusName, `${track.name}: expected output bus`);
            const expectedOutputBus = trackByName.get(expectedOutputBusName);
            assert.isDefined(expectedOutputBus, expectedOutputBusName);
            expect(track.outputId, `${track.name}: direct output`).toBe(expectedOutputBus.id);
            const notes = absoluteNotes(track);
            expect(notes, `${track.name}: playable MIDI content`).not.toHaveLength(0);
            expect(track.clips.map((clip) => [clip.startBeat, clip.endBeat])).toEqual([[0, 336]]);
            expect(
                track.clips.every((clip) => !clip.locked),
                `${track.name}: every score clip is editable`
            ).toBe(true);
            for (const note of notes) {
                expect(note.startBeat, `${track.name}: note starts inside its clip`).toBeGreaterThanOrEqual(0);
                expect(note.startBeat + note.duration, `${track.name}: note ends inside its clip`).toBeLessThanOrEqual(
                    336
                );
                expect(note.pitch, `${track.name}: audible MIDI pitch`).toBeGreaterThanOrEqual(28);
            }
        }

        const vcaTracks = tracks.filter((track) => track.kind === 'vca');
        expect(vcaTracks.map((track) => track.name)).toEqual(GLASS_CANOPY_EXPECTED_VCA_NAMES);
        const vcaIds = new Set(vcaTracks.map((track) => track.id));
        const vcaMembership = tracks
            .filter((track) => track.vcaGroupId !== null && vcaIds.has(track.vcaGroupId))
            .map((track) => track.id);
        expect(new Set(vcaMembership).size).toBe(30);
        expect([...vcaMembership].sort()).toEqual(playableTracks.map((track) => track.id).sort());

        expect(
            markerStore.value?.sections.map((section) => [section.name, section.startBeat, section.endBeat])
        ).toEqual(GLASS_CANOPY_EXPECTED_SECTIONS);
        expect(markerStore.value?.markers.map((marker) => [marker.name, marker.beat])).toEqual(
            GLASS_CANOPY_EXPECTED_MARKERS
        );
        const expectedChordCycle = GLASS_CANOPY_EXPECTED_CHORD_CYCLE;
        const expectedChords = Array.from({ length: 84 }, (_, index) => {
            const [root, quality] = expectedChordCycle[index % expectedChordCycle.length]!;
            return [index * 4, root, quality, 4];
        });
        expect(
            chordTrackStore.value?.events.map((event) => [event.beat, event.root, event.quality, event.duration])
        ).toEqual(expectedChords);
        expect(grooveTemplateStore.value?.assignments).toContainEqual(GLASS_CANOPY_EXPECTED_GROOVE_ASSIGNMENT);

        const arrangementState = arrangementStore.value;
        const arrangement = arrangementState?.arrangements.find(
            ({ id }) => id === arrangementState.activeArrangementId
        );
        assert.isDefined(arrangement);
        expect(arrangement.tracks.tracks.map((track) => track.id)).toEqual(tracks.map((track) => track.id));
        expect(arrangement.midi.notesByClipId).toEqual(midiStore.value?.notesByClipId);
        expect(arrangement.midi.ccByClipId).toEqual(midiStore.value?.ccByClipId);
        expect(arrangement.midi.pitchBendByClipId).toEqual(midiStore.value?.pitchBendByClipId);
    }, 60_000);

    it('gives each Levain section its instrument, controller arc and key range', () => {
        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));

        const expectedLevainSections = GLASS_CANOPY_EXPECTED_LEVAIN_SECTIONS;

        for (const [trackName, instrumentId, parameterValues] of expectedLevainSections) {
            const track = trackByName.get(trackName);
            assert.isDefined(track, trackName);
            expect(track.outputId).toBe(trackByName.get('Strings Bus')?.id);
            expect(track.devices[0]).toMatchObject({
                type: 'levain',
                deviceState: {
                    version: 1,
                    data: { instrumentId, currentArticulation: 'sustain', disclosureTier: 'basic' },
                },
            });
            expect(track.devices[0]?.parameterValues, trackName).toEqual(parameterValues);
            const clip = track.clips[0];
            assert.isDefined(clip, `${trackName}: score clip`);
            const controllers = midiStore.value?.ccByClipId[clip.id] ?? [];
            expect(
                controllers.map((event) => [event.controller, event.value, event.beat]),
                `${trackName}: complete CC1/CC11 expression`
            ).toEqual(GLASS_CANOPY_EXPECTED_LEVAIN_CONTROLLERS);
            const range = GLASS_CANOPY_EXPECTED_LEVAIN_KEY_RANGES[instrumentId];
            assert.isDefined(range, `${trackName}: Levain key range`);
            const [minimumPitch, maximumPitch] = range;
            for (const note of absoluteNotes(track)) {
                expect(note.pitch, `${trackName}: ${note.pitch} is inside the Levain key range`).toBeGreaterThanOrEqual(
                    minimumPitch
                );
                expect(note.pitch, `${trackName}: ${note.pitch} is inside the Levain key range`).toBeLessThanOrEqual(
                    maximumPitch
                );
            }
        }
    }, 60_000);

    it('composes the theme phrase with controller and pitch-bend expression', () => {
        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));
        const playableTracks = tracks.filter((track) => track.kind === 'midi');

        const theme = trackByName.get('Violins I — Theme');
        assert.isDefined(theme);
        const themeNotes = absoluteNotes(theme);
        expect(themeNotes.slice(0, 12).map((note) => [note.absoluteStart, note.pitch])).toEqual(
            GLASS_CANOPY_EXPECTED_THEME_NOTE_PREFIX
        );
        expect(themeNotes[0]?.duration).toBeGreaterThan(1.5);
        expect(themeNotes.some((note) => note.absoluteStart === 160)).toBe(true);
        expect(themeNotes.some((note) => note.absoluteStart === 320)).toBe(true);
        expect(themeNotes.every((note) => (note.pressure ?? 0) > 0)).toBe(true);

        const themeClip = theme.clips[0];
        assert.isDefined(themeClip);
        const themeControllers = midiStore.value?.ccByClipId[themeClip.id] ?? [];
        expect(themeControllers.map((event) => [event.controller, event.value, event.beat])).toEqual(
            GLASS_CANOPY_EXPECTED_LEVAIN_CONTROLLERS
        );
        expect(midiStore.value?.pitchBendByClipId[themeClip.id]?.map((event) => [event.value, event.beat])).toEqual(
            GLASS_CANOPY_EXPECTED_THEME_PITCH_BENDS
        );
        for (const track of playableTracks) {
            for (const note of absoluteNotes(track)) {
                expect(Object.hasOwn(note, 'pitchBend')).toBe(false);
            }
        }
        const themeFrameAtBeat = (beat: number) => Math.round(beat * (60 / 74) * 48_000);
        const themeChannelBend = projectChannelBend({
            clips: [
                {
                    clip: themeClip,
                    controlChanges: themeControllers,
                    pitchBends: midiStore.value?.pitchBendByClipId[themeClip.id] ?? [],
                },
            ],
            frameAtBeat: themeFrameAtBeat,
        });
        const themeBendNotes = themeNotes.filter((note) =>
            GLASS_CANOPY_EXPECTED_THEME_BEND_NOTE_STARTS.includes(note.absoluteStart)
        );
        expect(themeBendNotes).toHaveLength(2);
        expect(
            themeBendNotes.map(
                (note) =>
                    projectNoteExpressionCurves({
                        note,
                        channelBend: themeChannelBend,
                        startBeat: note.absoluteStart,
                        releaseFrame: themeFrameAtBeat(note.absoluteStart + note.duration),
                        frameAtBeat: themeFrameAtBeat,
                    }).atStart?.pitchBend
            )
        ).toEqual(GLASS_CANOPY_EXPECTED_THEME_BEND_AT_START);
    }, 60_000);

    it('scores the instruments, synth parameters and drum-kit pitches', () => {
        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));

        for (const [trackName, deviceType] of Object.entries(GLASS_CANOPY_EXPECTED_DEVICE_TYPES)) {
            expect(trackByName.get(trackName)?.devices[0]?.type, trackName).toBe(deviceType);
        }

        const glassDevices = trackByName.get('Glass Bells')?.devices;
        expect(glassDevices).toHaveLength(2);
        expect(glassDevices?.[1]).toMatchObject(GLASS_CANOPY_EXPECTED_GLASS_BELLS_CHORUS);

        for (const [trackName, parameterValues] of Object.entries(GLASS_CANOPY_EXPECTED_FERMENTER_PARAMETERS)) {
            const track = trackByName.get(trackName);
            assert.isDefined(track, trackName);
            expect(track.devices[0]?.parameterValues, trackName).toEqual(parameterValues);
        }

        const expectedSynthParameters = GLASS_CANOPY_EXPECTED_SYNTH_PARAMETERS;
        for (const [trackName, parameterValues] of Object.entries(expectedSynthParameters)) {
            const track = trackByName.get(trackName);
            assert.isDefined(track, trackName);
            expect(track.devices[0]?.parameterValues, trackName).toMatchObject(parameterValues);
        }

        const expectedDrumPitches = GLASS_CANOPY_EXPECTED_DRUM_PITCHES;
        for (const [trackName, expectedPitch] of Object.entries(expectedDrumPitches)) {
            const track = trackByName.get(trackName);
            assert.isDefined(track, trackName);
            expect(new Set(absoluteNotes(track).map((note) => note.pitch))).toEqual(new Set([expectedPitch]));
            const synthKit = resolveDrumKitBy(track.devices, getDrumKitDefByIndex);
            const factoryKit = synthKit ? null : resolveDrumKitBy(track.devices, getFactoryDrumKitByIndex);
            const unsupportedPitches = absoluteNotes(track)
                .filter(({ pitch }) => {
                    if (synthKit) {
                        return !synthKit.voices.some((voice) => voice.midiNote === pitch);
                    }
                    return !factoryKit?.voices.some(
                        (voice) => pitch >= voice.pitchRange[0] && pitch <= voice.pitchRange[1]
                    );
                })
                .map(({ pitch }) => pitch);
            expect(unsupportedPitches, `${trackName}: every note has a drum voice`).toEqual([]);
        }
    }, 60_000);

    it('routes the complete send matrix', () => {
        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));

        const expectedSendMatrix = GLASS_CANOPY_EXPECTED_SEND_MATRIX;
        for (const track of tracks) {
            const expectedSends = (expectedSendMatrix[track.name] ?? []).map(([busName, level, preFader]) => {
                const bus = trackByName.get(busName);
                assert.isDefined(bus, busName);
                return { busId: bus.id, level, preFader };
            });
            expect(track.sends, `${track.name}: complete send matrix`).toEqual(expectedSends);
        }
    }, 60_000);

    it('mixes the buses and master and programs the automation lanes', () => {
        const tracks = trackStore.value?.tracks ?? [];
        const trackByName = new Map(tracks.map((track) => [track.name, track]));

        expect(trackByName.get('Canopy Hall')?.devices[0]?.type).toBe('builtin-reverb');
        expect(trackByName.get('Cathedral Air')?.devices[0]?.type).toBe('dutch-oven');
        expect(trackByName.get('Dotted Echo')?.devices[0]?.type).toBe('faust-tape-delay');
        const master = trackByName.get('Master');
        assert.isDefined(master);
        expect(master.devices.map((device) => device.type)).toEqual([
            'builtin-eq',
            'gluten',
            'builtin-stereo-widener',
            'proof',
            'builtin-lufs-meter',
        ]);
        expect(master.devices.find((device) => device.type === 'builtin-lufs-meter')?.parameterValues).toMatchObject({
            'lufs-target': -18,
        });

        const masterWidener = master.devices.find((device) => device.type === 'builtin-stereo-widener');
        assert.isDefined(masterWidener, 'Master stereo widener');
        const trackNameById = new Map(tracks.map((track) => [track.id, track.name]));
        const actualAutomation = (automationStore.value?.lanes ?? []).map((lane) => [
            trackNameById.get(lane.trackId),
            lane.parameterId,
            lane.minValue,
            lane.maxValue,
            lane.points.map((point) => [point.beat, point.value, point.curve, point.tension]),
        ]);
        const expectedAutomation = GLASS_CANOPY_EXPECTED_AUTOMATION.map(
            ({ trackName, parameterId, minValue, maxValue, points }) => [
                trackName,
                trackName === 'Master' ? `${masterWidener.id}:${parameterId}` : parameterId,
                minValue,
                maxValue,
                points,
            ]
        );
        expect(actualAutomation, 'all automation lanes and complete ordered points').toEqual(expectedAutomation);
    }, 60_000);

    it('cold-reopens the durable snapshot and undoes a real MIDI edit', async () => {
        const theme = trackStore.value?.tracks.find((track) => track.name === 'Violins I — Theme');
        const themeClip = theme?.clips[0];
        if (!themeClip) {
            throw new Error('Glass Canopy theme clip is missing');
        }
        expectColdReopenPreservesDurableState((originalRaw) => {
            expect(originalRaw.tracks).toHaveLength(51);
            expect(originalRaw.tracks.filter((track) => track.kind === 'midi')).toHaveLength(30);
            expect(
                originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'levain')
            ).toHaveLength(10);
            expect(
                originalRaw.tracks.flatMap((track) => track.devices).filter((device) => device.type === 'fermenter')
            ).toHaveLength(4);
            expect(Object.keys(originalRaw.notesByClipId)).toHaveLength(30);
            expect(Object.values(originalRaw.notesByClipId).every((notes) => notes.length > 0)).toBe(true);
            expect(Object.keys(originalRaw.ccByClipId)).not.toHaveLength(0);
            expect(Object.keys(originalRaw.pitchBendByClipId)).not.toHaveLength(0);
            expect(originalRaw.automationLanes).toHaveLength(11);
            expect(originalRaw.chordTrack.events).toHaveLength(84);
        });
        expectFourFourMeter();
        await expectRealMidiEditCanBeUndone(themeClip.id);
    }, 60_000);
});
