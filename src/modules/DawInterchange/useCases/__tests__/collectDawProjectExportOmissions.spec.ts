import { describe, expect, it } from 'vitest';

import { collectDawProjectExportOmissions } from '../collectDawProjectExportOmissions';
import { type ProjectData } from '../projectDataContract';

function buildCleanProject(): ProjectData {
    return {
        version: 1,
        meta: {
            name: 'Clean',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'ET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: {
            tracks: [
                {
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    color: '#ef4444',
                    clips: [
                        {
                            id: 'c1',
                            trackId: 't1',
                            name: 'Clip 1',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '',
                            locked: false,
                            muted: false,
                        },
                    ],
                    devices: [
                        {
                            id: 'd1',
                            type: 'builtin-eq',
                            name: 'EQ',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'alt-1',
                    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
            ],
        },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('collectDawProjectExportOmissions', () => {
    it('returns an empty list for a clean project with empty automation lanes, gain 1, and empty device parameters', () => {
        const project = buildCleanProject();
        project.automation.lanes = [
            {
                id: 'lane-empty',
                trackId: 't1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            },
        ];

        expect(collectDawProjectExportOmissions(project)).toEqual([]);
    });

    it('reports automation when an automation lane has points', () => {
        const project = buildCleanProject();
        project.automation.lanes = [
            {
                id: 'lane-1',
                trackId: 't1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [{ beat: 0, value: 0.8, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            },
        ];

        expect(collectDawProjectExportOmissions(project)).toEqual(['automation']);
    });

    it('reports automation when an automation lane has points inside automation objects', () => {
        const project = buildCleanProject();
        project.automation.lanes = [
            {
                id: 'lane-1',
                trackId: 't1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [],
                objects: [
                    {
                        id: 'obj-1',
                        laneId: 'lane-1',
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Fade',
                        points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                    },
                ],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            },
        ];

        expect(collectDawProjectExportOmissions(project)).toEqual(['automation']);
    });

    it('reports sends when any track has sends', () => {
        const project = buildCleanProject();
        project.arrangement.tracks[0]!.sends = [{ busId: 'bus-1', level: 0.5, preFader: false }];

        expect(collectDawProjectExportOmissions(project)).toEqual(['sends']);
    });

    it('reports clip fades when fadeInBeats or fadeOutBeats is positive', () => {
        const fadeInProject = buildCleanProject();
        fadeInProject.arrangement.tracks[0]!.clips[0]!.fadeInBeats = 0.5;
        expect(collectDawProjectExportOmissions(fadeInProject)).toEqual(['clip fades']);

        const fadeOutProject = buildCleanProject();
        fadeOutProject.arrangement.tracks[0]!.clips[0]!.fadeOutBeats = 0.25;
        expect(collectDawProjectExportOmissions(fadeOutProject)).toEqual(['clip fades']);
    });

    it('reports clip loops when loopEnabled is true', () => {
        const project = buildCleanProject();
        project.arrangement.tracks[0]!.clips[0]!.loopEnabled = true;

        expect(collectDawProjectExportOmissions(project)).toEqual(['clip loops']);
    });

    it('reports clip gain when clip gain differs from unity', () => {
        const project = buildCleanProject();
        project.arrangement.tracks[0]!.clips[0]!.gain = 0.75;

        expect(collectDawProjectExportOmissions(project)).toEqual(['clip gain']);
    });

    it('reports plug-in settings for parameterValues, externalStateChunk, or deviceState', () => {
        const paramProject = buildCleanProject();
        paramProject.arrangement.tracks[0]!.devices[0]!.parameterValues = { drive: 0.5 };
        expect(collectDawProjectExportOmissions(paramProject)).toEqual(['plug-in settings']);

        const chunkProject = buildCleanProject();
        chunkProject.arrangement.tracks[0]!.devices[0]!.externalStateChunk = 'base64state';
        expect(collectDawProjectExportOmissions(chunkProject)).toEqual(['plug-in settings']);

        const deviceStateProject = buildCleanProject();
        deviceStateProject.arrangement.tracks[0]!.devices[0]!.deviceState = {
            version: 1,
            data: { mode: 'warm' },
        };
        expect(collectDawProjectExportOmissions(deviceStateProject)).toEqual(['plug-in settings']);
    });

    it('returns all omitted features in the documented order when multiple are present', () => {
        const project = buildCleanProject();
        project.automation.lanes = [
            {
                id: 'lane-1',
                trackId: 't1',
                parameterId: 'gain',
                parameterName: 'Volume',
                points: [{ beat: 0, value: 1, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 2,
            },
        ];
        const track = project.arrangement.tracks[0]!;
        track.sends = [{ busId: 'bus-1', level: 0.5, preFader: false }];
        track.clips[0]!.fadeInBeats = 1;
        track.clips[0]!.loopEnabled = true;
        track.clips[0]!.gain = 1.5;
        track.devices[0]!.parameterValues = { threshold: -12 };

        expect(collectDawProjectExportOmissions(project)).toEqual([
            'automation',
            'sends',
            'clip fades',
            'clip loops',
            'clip gain',
            'plug-in settings',
        ]);
    });
});
