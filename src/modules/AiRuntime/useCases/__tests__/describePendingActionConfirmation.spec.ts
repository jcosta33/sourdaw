import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../models/ProjectContext';
import { describePendingActionConfirmation } from '../describePendingActionConfirmation';
import { describePlannedAction } from '../describePlannedAction';

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

describe('describePendingActionConfirmation', () => {
    it('words an action type with no exact reading as its planned-action description', () => {
        const action = { type: 'togglePlayback' } as const;

        const { actionLabels } = describePendingActionConfirmation({ actions: [action], context, prompt: 'play' });

        expect(actionLabels).toEqual([describePlannedAction({ action, context })]);
    });

    it('names each chord with its bar and length on the card', () => {
        const { actionLabels, content } = describePendingActionConfirmation({
            actions: [
                { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major' } },
                { type: 'addChordEvent', payload: { beat: 4, root: 5, quality: 'major' } },
                { type: 'addChordEvent', payload: { beat: 8, root: 7, quality: 'major' } },
            ],
            context,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3',
        });

        const expected = [
            'Add C major chord at bar 1 (1.1.1), length 1.0.0, planned in 4/4',
            'Add F major chord at bar 2 (2.1.1), length 1.0.0, planned in 4/4',
            'Add G major chord at bar 3 (3.1.1), length 1.0.0, planned in 4/4',
        ];
        expect(actionLabels).toEqual(expected);
        for (const label of expected) {
            expect(content).toContain(`- **addChordEvent**: ${label}`);
        }
    });

    it('names the meter a chord was counted in beside a meter change', () => {
        const { actionLabels } = describePendingActionConfirmation({
            actions: [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'addChordEvent', payload: { beat: 4, root: 0, quality: 'major' } },
            ],
            context,
            prompt: 'change to 3/4 and add a C chord at beat 4',
        });

        expect(actionLabels[1]).toBe('Add C major chord at bar 2 (2.1.1), length 1.0.0, planned in 4/4');
    });

    it('words a created bus without leaking its id, and falls back as planned when it carries no identity', () => {
        const { actionLabels, affectedIds } = describePendingActionConfirmation({
            actions: [
                { type: 'createBus', payload: { busId: 'bus-1', name: 'Drum Bus' } },
                { type: 'createBus', payload: { name: 'Anonymous Bus' } },
            ],
            context,
            prompt: 'add buses',
        });

        expect(actionLabels[0]).toBe('Create bus "Drum Bus"');
        expect(actionLabels[1]).toBe(
            describePlannedAction({ action: { type: 'createBus', payload: { name: 'Anonymous Bus' } }, context })
        );
        expect(affectedIds).toContain('bus-1');
    });

    it('names tracks, clips, devices, and protected targets cleanly without leaking internal ids', () => {
        const richContext: ProjectContext = {
            ...context,
            tracks: [
                {
                    id: 'track-drums',
                    name: 'Drums',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 1,
                    deviceCount: 1,
                    clips: [
                        {
                            id: 'clip-hook',
                            name: 'Drum Hook',
                            type: 'midi',
                            startBeat: 0,
                            endBeat: 16,
                            noteCount: 4,
                        },
                    ],
                    devices: [
                        {
                            id: 'dev-old-reverb',
                            type: 'builtin-reverb',
                            name: 'Old Room',
                            bypassed: false,
                        },
                    ],
                    sends: [],
                },
                {
                    id: 'track-parallel',
                    name: 'Parallel Compression',
                    kind: 'bus',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
            ],
            availableDeviceTypes: [{ id: 'builtin-eq', name: 'EQ' }],
        };

        const result = describePendingActionConfirmation({
            actions: [
                { type: 'setTrackGain', payload: { trackId: 'track-drums', gainDb: -3, expectedGain: 1 } },
                {
                    type: 'addDevice',
                    payload: { trackId: 'track-drums', deviceId: 'dev-eq-1', deviceType: 'builtin-eq' },
                },
                { type: 'removeDevice', payload: { deviceId: 'dev-old-reverb' } },
                { type: 'quantizeNotes', payload: { clipId: 'clip-hook', gridSize: 0.25 } },
            ],
            context: richContext,
            prompt: 'mix drums',
            inheritedProtectedUnchanged: [{ id: 'track-parallel', name: 'Parallel Compression' }],
        });

        expect(result.actionLabels).toEqual([
            'Set track "Drums" gain to -3 dB',
            'Insert "EQ" on "Drums" at the end of the chain',
            'Remove device "Old Room" from "Drums"',
            'Quantize notes in "Drum Hook" to a 0.25-beat grid',
        ]);
        expect(result.content).toContain('- **setTrackGain**: Set track "Drums" gain to -3 dB');
        expect(result.content).toContain('- **addDevice**: Insert "EQ" on "Drums" at the end of the chain');
        expect(result.content).toContain('- **removeDevice**: Remove device "Old Room" from "Drums"');
        expect(result.content).toContain('- **quantizeNotes**: Quantize notes in "Drum Hook" to a 0.25-beat grid');
        expect(result.content).toContain('Protected unchanged: "Parallel Compression"');
        expect(result.content).not.toContain('Affected IDs:');
        expect(result.content).not.toMatch(
            /\b(?:track|clip|bus|dev|device|section|marker|layer|region|job)-[a-z0-9-]+/iu
        );
        expect(result.affectedIds).toEqual(
            expect.arrayContaining(['track-drums', 'dev-eq-1', 'dev-old-reverb', 'clip-hook'])
        );
        expect(result.protectedUnchanged).toContainEqual({ id: 'track-parallel', name: 'Parallel Compression' });
    });

    it('disambiguates duplicate track names in labels, content, and protected targets', () => {
        const duplicateContext: ProjectContext = {
            ...context,
            tracks: [
                {
                    id: 'track-drums',
                    name: 'Drums',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
                {
                    id: 'track-vocals-a',
                    name: 'Vocals',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
                {
                    id: 'track-vocals-b',
                    name: 'Vocals',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
            ],
        };

        const result = describePendingActionConfirmation({
            actions: [{ type: 'setTrackGain', payload: { trackId: 'track-vocals-a', gainDb: -2, expectedGain: 1 } }],
            context: duplicateContext,
            prompt: 'turn down first vocals',
            inheritedProtectedUnchanged: [{ id: 'track-vocals-b', name: 'Vocals' }],
        });

        expect(result.actionLabels).toEqual(['Set track "Vocals (track 2)" gain to -2 dB']);
        expect(result.content).toContain('Set track "Vocals (track 2)" gain to -2 dB');
        expect(result.content).toContain('Protected unchanged: "Vocals (track 3)"');
        expect(result.protectedUnchanged).toContainEqual({ id: 'track-vocals-b', name: 'Vocals (track 3)' });
        expect(result.content).not.toContain('track-vocals-a');
        expect(result.content).not.toContain('track-vocals-b');
    });

    it('resolves removed device, clip, and track names from the pre-mutation snapshot without leaking ids', () => {
        const snapshotContext: ProjectContext = {
            ...context,
            tracks: [
                {
                    id: 'track-lead',
                    name: 'Lead Vocal',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 1,
                    deviceCount: 1,
                    clips: [
                        {
                            id: 'clip-intro',
                            name: 'Intro Take',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            noteCount: 0,
                        },
                    ],
                    devices: [
                        {
                            id: 'device-echo',
                            type: 'builtin-delay',
                            name: 'Slap Echo',
                            bypassed: false,
                        },
                    ],
                    sends: [],
                },
            ],
        };

        const result = describePendingActionConfirmation({
            actions: [
                { type: 'removeDevice', payload: { deviceId: 'device-echo' } },
                { type: 'removeClip', payload: { clipId: 'clip-intro' } },
                { type: 'removeTrack', payload: { trackId: 'track-lead' } },
            ],
            context: snapshotContext,
            prompt: 'remove old items',
        });

        expect(result.actionLabels).toEqual([
            'Remove device "Slap Echo" from "Lead Vocal"',
            'Remove clip "Intro Take"',
            'Remove track "Lead Vocal"',
        ]);
        expect(result.content).not.toMatch(/\b(?:track|clip|device)-[a-z0-9-]+/iu);
    });

    it('resolves device automation parameters without leaking raw device ids and falls back safely', () => {
        const deviceAutomationContext: ProjectContext = {
            ...context,
            tracks: [
                {
                    id: 'track-synth',
                    name: 'Lead Synth',
                    kind: 'midi',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 1,
                    clips: [],
                    devices: [
                        {
                            id: 'dev-eq-1',
                            type: 'builtin-eq',
                            name: 'Warm EQ',
                            bypassed: false,
                            parameters: [
                                {
                                    id: 'eq-high-freq',
                                    name: 'High Freq',
                                    type: 'float',
                                    value: 4000,
                                    minValue: 1000,
                                    maxValue: 16000,
                                    unit: 'Hz',
                                },
                            ],
                        },
                    ],
                    sends: [],
                },
            ],
        };

        const result = describePendingActionConfirmation({
            actions: [
                {
                    type: 'automateParameterRange',
                    payload: {
                        trackId: 'track-synth',
                        parameterId: 'dev-eq-1:eq-high-freq',
                        range: { section: 'Chorus' },
                        value: 8000,
                    },
                },
                {
                    type: 'automateParameterRange',
                    payload: {
                        trackId: 'track-synth',
                        parameterId: 'dev-missing-9:cutoff',
                        range: { section: 'Verse' },
                        value: 1200,
                    },
                },
            ],
            context: deviceAutomationContext,
            prompt: 'automate synth filter and eq',
        });

        expect(result.actionLabels).toEqual([
            'Automate track "Lead Synth" device "Warm EQ" parameter "High Freq" at 8000 across "Chorus", with no ramps; the curve outside the range is unchanged',
            'Automate track "Lead Synth" device parameter at 1200 across "Verse", with no ramps; the curve outside the range is unchanged',
        ]);
        expect(result.content).not.toContain('dev-eq-1');
        expect(result.content).not.toContain('dev-missing-9');
        expect(result.content).not.toContain('track-synth');
    });

    it('disambiguates duplicate bus names in send automation even when payload.busName is populated', () => {
        const duplicateBusContext: ProjectContext = {
            ...context,
            tracks: [
                {
                    id: 'track-vox',
                    name: 'Lead Vocal',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [
                        { busId: 'bus-reverb-a', level: 0.5, preFader: false },
                        { busId: 'bus-reverb-b', level: 0.25, preFader: false },
                    ],
                },
                {
                    id: 'bus-reverb-a',
                    name: 'Hall Reverb',
                    kind: 'bus',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
                {
                    id: 'bus-reverb-b',
                    name: 'Hall Reverb',
                    kind: 'bus',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
            ],
        };

        const result = describePendingActionConfirmation({
            actions: [
                {
                    type: 'automateSendRanges',
                    payload: {
                        trackIds: ['track-vox'],
                        busId: 'bus-reverb-b',
                        busName: 'Hall Reverb',
                        sectionIds: ['section-chorus'],
                        tailBars: 2,
                        targetLevelDb: -6,
                        ranges: [
                            {
                                sectionId: 'section-chorus',
                                sectionName: 'Chorus',
                                startBeat: 16,
                                endBeat: 32,
                                automationStartBeat: 24,
                            },
                        ],
                        expectedTracks: [
                            {
                                trackId: 'track-vox',
                                trackName: 'Lead Vocal',
                                frozen: false,
                                automationMode: 'read',
                                sendLevel: 0.25,
                                sendPreFader: false,
                            },
                        ],
                    },
                },
                {
                    type: 'automateSendRange',
                    payload: {
                        trackIds: ['track-vox'],
                        busId: 'bus-reverb-a',
                        busName: 'Hall Reverb',
                        sectionName: 'Verse',
                        startBeat: 0,
                        endBeat: 16,
                        reductionDb: 3,
                        expectedSends: [{ trackId: 'track-vox', level: 0.5, preFader: false }],
                    },
                },
            ],
            context: duplicateBusContext,
            prompt: 'automate hall reverb sends',
        });

        expect(result.actionLabels[0]).toContain('Automate sends to "Hall Reverb (track 3)"');
        expect(result.actionLabels[1]).toContain('Lower sends to "Hall Reverb (track 2)"');
        expect(result.content).not.toContain('bus-reverb-a');
        expect(result.content).not.toContain('bus-reverb-b');
        expect(result.content).not.toContain('section-chorus');
    });
});
