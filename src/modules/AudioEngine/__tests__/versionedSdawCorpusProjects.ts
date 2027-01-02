import { type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type AutomationLane, type ModulationStoreState } from '#/modules/Automation/stores';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import { type SidechainStoreState } from '#/modules/Routing/stores';
import { getToasterPresetDeviceState } from '#/modules/Toaster/useCases';
import { type TempoMapStoreState } from '#/modules/Transport/stores';
import { type YeastProcessorInfo } from '#/modules/Yeast/stores';

export type CorpusProjectDefinition = {
    id: string;
    file: string;
    description: string;
    renderDurationBeats: number;
    soundReason: string;
    audioFiles: Record<string, string>;
    tracks: Track[];
    midi: NonNullable<MidiStoreState>;
    automationLanes: AutomationLane[];
    modulators: ModulationStoreState['modulators'];
    takeLanes: TakeLaneStoreState['lanes'];
    tempoChanges: TempoMapStoreState['changes'];
    sidechainRoutes: SidechainStoreState['routes'];
    yeastRacks: Record<string, YeastProcessorInfo[]>;
};

function makeAudioClip(input: {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    audioBufferId: string;
    fadeInBeats?: number;
    fadeOutBeats?: number;
}): Track['clips'][number] {
    return {
        id: input.id,
        trackId: input.trackId,
        name: input.name,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'audio',
        audioBufferId: input.audioBufferId,
        fadeInBeats: input.fadeInBeats ?? 0,
        fadeOutBeats: input.fadeOutBeats ?? 0,
        gain: 1,
        color: '#4ea1ff',
        locked: false,
        muted: false,
        skipMicroFadeIn: true,
        skipMicroFadeOut: true,
    };
}

function makeMidiClip(input: {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
}): Track['clips'][number] {
    return {
        id: input.id,
        trackId: input.trackId,
        name: input.name,
        startBeat: input.startBeat,
        endBeat: input.endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff8a4e',
        locked: false,
        muted: false,
    };
}

function masterTrack(devices: Track['devices'] = []): Track {
    const base = createTrack({ id: 'master', initialAlternativeId: 'master-alt', name: 'Master', kind: 'master' });
    return { ...base, gain: 0.9, devices };
}

function buildDrumsAndBassProject(): CorpusProjectDefinition {
    const toasterTrack = createTrack({
        id: 'track-drums',
        initialAlternativeId: 'alt-drums',
        name: 'Drums',
        kind: 'midi',
        withoutDefaultDevice: true,
    });
    const toasterState = getToasterPresetDeviceState('init');
    const toasterDevice: Track['devices'][number] = {
        id: 'dev-drums-toaster',
        name: 'Toaster',
        type: 'toaster',
        bypassed: false,
        parameterValues: {},
    };
    if (toasterState) {
        toasterDevice.deviceState = toasterState;
    }
    toasterTrack.devices = [toasterDevice];
    toasterTrack.clips = [
        makeMidiClip({ id: 'clip-drums', trackId: 'track-drums', name: 'Beat', startBeat: 0, endBeat: 8 }),
    ];

    const bassTrack = createTrack({
        id: 'track-bass',
        initialAlternativeId: 'alt-bass',
        name: 'Bass',
        kind: 'audio',
    });
    bassTrack.devices = [
        {
            id: 'dev-bass-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 1100, 'filter-resonance': 2.2 },
        },
        {
            id: 'dev-bass-dist',
            name: 'Distortion',
            type: 'builtin-distortion',
            bypassed: false,
            parameterValues: { 'dist-drive': 24, 'dist-tone': 3200, 'dist-mix': 0.4 },
        },
    ];
    bassTrack.clips = [
        makeAudioClip({
            id: 'clip-bass',
            trackId: 'track-bass',
            name: 'Bass Line',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'buf-bass-line',
        }),
    ];

    return {
        id: 'drums-and-bass',
        file: 'drums-and-bass.sdaw',
        description:
            'Toaster drum track + bass audio track with filter/distortion, automation, and 120->132 BPM change',
        renderDurationBeats: 8,
        soundReason: 'Initial 0.1.0 golden acoustic baseline for drums-and-bass.sdaw',
        audioFiles: { 'buf-bass-line': 'audio/bass-line.wav' },
        tracks: [masterTrack(), toasterTrack, bassTrack],
        midi: {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-drums': [
                    { id: 'd1', pitch: 36, startBeat: 0, duration: 0.25, velocity: 112 },
                    { id: 'd2', pitch: 42, startBeat: 1, duration: 0.25, velocity: 92 },
                    { id: 'd3', pitch: 38, startBeat: 2, duration: 0.25, velocity: 108 },
                    { id: 'd4', pitch: 42, startBeat: 3, duration: 0.25, velocity: 92 },
                    { id: 'd5', pitch: 36, startBeat: 4, duration: 0.25, velocity: 114 },
                    { id: 'd6', pitch: 38, startBeat: 6, duration: 0.25, velocity: 108 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        },
        automationLanes: [
            {
                id: 'lane-bass-cutoff',
                trackId: 'track-bass',
                parameterId: 'filter-cutoff',
                parameterName: 'Filter Cutoff',
                points: [
                    { beat: 0, value: 800, curve: 'linear', tension: 0 },
                    { beat: 4, value: 2200, curve: 'linear', tension: 0 },
                    { beat: 8, value: 1100, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 20,
                maxValue: 20000,
            },
            {
                id: 'lane-bass-gain',
                trackId: 'track-bass',
                parameterId: 'gain',
                parameterName: 'Track Gain',
                points: [
                    { beat: 0, value: 0.75, curve: 'linear', tension: 0 },
                    { beat: 4, value: 0.92, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
        modulators: [],
        takeLanes: [],
        tempoChanges: [
            { id: 'tc-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tc-4', beat: 4, tempo: 132, curve: 'instant' },
        ],
        sidechainRoutes: [],
        yeastRacks: {},
    };
}

function buildVocalProject(): CorpusProjectDefinition {
    const vocalTrack = createTrack({
        id: 'track-vocal',
        initialAlternativeId: 'alt-vocal',
        name: 'Vocal',
        kind: 'audio',
    });
    vocalTrack.devices = [
        {
            id: 'dev-vocal-knead',
            name: 'Knead',
            type: 'knead',
            bypassed: false,
            parameterValues: { retuneSpeed: 35, formantPreserve: 1 },
        },
        {
            id: 'dev-vocal-eq',
            name: 'EQ',
            type: 'builtin-eq',
            bypassed: false,
            parameterValues: { 'eq-low-gain': -3, 'eq-mid-gain': 2.5, 'eq-high-gain': 3 },
        },
    ];
    vocalTrack.clips = [
        {
            ...makeAudioClip({
                id: 'clip-vocal-a',
                trackId: 'track-vocal',
                name: 'Vocal Take A',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'buf-vocal-a',
                fadeInBeats: 0.25,
                fadeOutBeats: 0.1,
            }),
            kneadState: {
                blobs: [
                    {
                        id: 'blob-vocal-1',
                        startTime: 0.1,
                        endTime: 0.9,
                        pitchCenterCents: 6000,
                        originalPitchCenterCents: 5800,
                        pitchCurveCents: [5800, 6000],
                        voicedConfidence: 0.95,
                    },
                    {
                        id: 'blob-vocal-2',
                        startTime: 1.0,
                        endTime: 1.8,
                        pitchCenterCents: 6200,
                        originalPitchCenterCents: 6050,
                        pitchCurveCents: [6050, 6200],
                        voicedConfidence: 0.92,
                    },
                ],
                retuneSpeedMs: 35,
                humanizePercent: 10,
                formantPreserve: true,
            },
        },
        makeAudioClip({
            id: 'clip-vocal-b',
            trackId: 'track-vocal',
            name: 'Vocal Take B',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf-vocal-b',
            fadeInBeats: 0.1,
            fadeOutBeats: 0.5,
        }),
    ];

    return {
        id: 'vocal',
        file: 'vocal.sdaw',
        description: 'Vocal track with overlapping take lanes comped across 0-4 and 4-8 beats, clip fades, Knead, EQ',
        renderDurationBeats: 8,
        soundReason: 'Initial 0.1.0 golden acoustic baseline for vocal.sdaw',
        audioFiles: {
            'buf-vocal-a': 'audio/vocal-take-a.wav',
            'buf-vocal-b': 'audio/vocal-take-b.wav',
        },
        tracks: [masterTrack(), vocalTrack],
        midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        automationLanes: [],
        modulators: [],
        takeLanes: [
            {
                id: 'take-lane-vocal',
                trackId: 'track-vocal',
                takes: [
                    { id: 'take-a', clipId: 'clip-vocal-a', name: 'Take A', startBeat: 0, endBeat: 8, selected: true },
                    { id: 'take-b', clipId: 'clip-vocal-b', name: 'Take B', startBeat: 0, endBeat: 8, selected: false },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 4, takeId: 'take-a' },
                    { startBeat: 4, endBeat: 8, takeId: 'take-b' },
                ],
            },
        ],
        tempoChanges: [],
        sidechainRoutes: [],
        yeastRacks: {},
    };
}

function buildSynthsProject(): CorpusProjectDefinition {
    const fermenterTrack = createTrack({
        id: 'track-fermenter',
        initialAlternativeId: 'alt-fermenter',
        name: 'Fermenter Lead',
        kind: 'midi',
        withoutDefaultDevice: true,
    });
    fermenterTrack.devices = [
        { id: 'dev-synth-yeast', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
        {
            id: 'dev-synth-fermenter',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: { cutoff: 0.65, resonance: 0.25, mix: 0.8 },
        },
    ];
    fermenterTrack.clips = [
        makeMidiClip({ id: 'clip-fermenter', trackId: 'track-fermenter', name: 'Chords', startBeat: 0, endBeat: 8 }),
    ];

    const stemTrack = createTrack({
        id: 'track-synth-stem',
        initialAlternativeId: 'alt-synth-stem',
        name: 'Synth Stem',
        kind: 'audio',
    });
    stemTrack.devices = [
        {
            id: 'dev-synth-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 2400, 'filter-resonance': 1.8 },
        },
    ];
    stemTrack.clips = [
        makeAudioClip({
            id: 'clip-synth-stem',
            trackId: 'track-synth-stem',
            name: 'Synth Chord Stem',
            startBeat: 0,
            endBeat: 4,
            audioBufferId: 'buf-synth-chord',
        }),
    ];

    return {
        id: 'synths',
        file: 'synths.sdaw',
        description: 'Fermenter + Yeast MIDI arpeggiator track and filtered/automated/modulated synth audio stem',
        renderDurationBeats: 8,
        soundReason: 'Initial 0.1.0 golden acoustic baseline for synths.sdaw',
        audioFiles: { 'buf-synth-chord': 'audio/synth-chord.wav' },
        tracks: [masterTrack(), fermenterTrack, stemTrack],
        midi: {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-fermenter': [
                    { id: 's1', pitch: 60, startBeat: 0, duration: 3.5, velocity: 100 },
                    { id: 's2', pitch: 64, startBeat: 0, duration: 3.5, velocity: 96 },
                    { id: 's3', pitch: 67, startBeat: 0, duration: 3.5, velocity: 96 },
                    { id: 's4', pitch: 62, startBeat: 4, duration: 3.5, velocity: 102 },
                    { id: 's5', pitch: 65, startBeat: 4, duration: 3.5, velocity: 96 },
                    { id: 's6', pitch: 69, startBeat: 4, duration: 3.5, velocity: 96 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        },
        automationLanes: [
            {
                id: 'lane-synth-cutoff',
                trackId: 'track-synth-stem',
                parameterId: 'filter-cutoff',
                parameterName: 'Filter Cutoff',
                points: [
                    { beat: 0, value: 900, curve: 'linear', tension: 0 },
                    { beat: 4, value: 4200, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 20,
                maxValue: 20000,
            },
            {
                id: 'lane-synth-pan',
                trackId: 'track-synth-stem',
                parameterId: 'pan',
                parameterName: 'Pan',
                points: [
                    { beat: 0, value: -0.35, curve: 'linear', tension: 0 },
                    { beat: 4, value: 0.35, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: -1,
                maxValue: 1,
            },
        ],
        modulators: [
            {
                id: 'mod-synth-lfo',
                name: 'Filter LFO',
                trackId: 'track-synth-stem',
                kind: 'lfo',
                config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 0.6 },
                mappings: [
                    {
                        targetTrackId: 'track-synth-stem',
                        targetDeviceId: 'dev-synth-filter',
                        targetParamId: 'filter-cutoff',
                        amount: 0.35,
                    },
                ],
                enabled: true,
            },
        ],
        takeLanes: [],
        tempoChanges: [],
        sidechainRoutes: [],
        yeastRacks: {
            'dev-synth-yeast': [
                {
                    id: 'yeast-arp-1',
                    type: 'arpeggiator',
                    name: 'Arpeggiator',
                    bypassed: false,
                    params: { mode: 0, rate_denom: 8, gate: 0.75, octave_range: 1 },
                },
            ],
        },
    };
}

function buildMixProject(): CorpusProjectDefinition {
    const master = masterTrack([
        {
            id: 'dev-mix-crust',
            name: 'Crust',
            type: 'crust',
            bypassed: false,
            parameterValues: { ceiling: -0.5, drive: 0.2 },
        },
        {
            id: 'dev-mix-eq',
            name: 'EQ',
            type: 'builtin-eq',
            bypassed: false,
            parameterValues: { 'eq-low-gain': 1.5, 'eq-high-gain': 1.0 },
        },
    ]);

    const bus = createTrack({ id: 'bus-mix', initialAlternativeId: 'alt-bus', name: 'FX Bus', kind: 'bus' });
    bus.gain = 0.65;
    bus.devices = [
        {
            id: 'dev-bus-filter',
            name: 'Filter',
            type: 'builtin-filter',
            bypassed: false,
            parameterValues: { 'filter-cutoff': 3200, 'filter-resonance': 1.2 },
        },
    ];

    const kick = createTrack({ id: 'track-mix-kick', initialAlternativeId: 'alt-kick', name: 'Kick', kind: 'audio' });
    kick.sends = [{ busId: 'bus-mix', level: 0.35, preFader: true }];
    kick.clips = [
        {
            ...makeAudioClip({
                id: 'clip-mix-kick',
                trackId: 'track-mix-kick',
                name: 'Kick',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'buf-mix-kick',
            }),
            loopEnabled: true,
            loopLength: 4,
        },
    ];

    const pad = createTrack({ id: 'track-mix-pad', initialAlternativeId: 'alt-pad', name: 'Pad', kind: 'audio' });
    pad.sends = [{ busId: 'bus-mix', level: 0.45, preFader: false }];
    pad.devices = [
        {
            id: 'dev-mix-sc',
            name: 'Sidechain Compressor',
            type: 'builtin-sidechain-compressor',
            bypassed: false,
            parameterValues: { 'sc-comp-threshold': -18, 'sc-comp-ratio': 4, 'sc-comp-makeup': 1 },
        },
    ];
    pad.clips = [
        {
            ...makeAudioClip({
                id: 'clip-mix-pad',
                trackId: 'track-mix-pad',
                name: 'Pad',
                startBeat: 0,
                endBeat: 8,
                audioBufferId: 'buf-mix-pad',
            }),
            loopEnabled: true,
            loopLength: 4,
        },
    ];

    return {
        id: 'mix',
        file: 'mix.sdaw',
        description: 'Kick + Pad mix with Bus pre/post-fader sends, sidechain route, and Master Crust + EQ',
        renderDurationBeats: 8,
        soundReason: 'Initial 0.1.0 golden acoustic baseline for mix.sdaw',
        audioFiles: {
            'buf-mix-kick': 'audio/mix-kick.wav',
            'buf-mix-pad': 'audio/mix-pad.wav',
        },
        tracks: [master, bus, kick, pad],
        midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        automationLanes: [],
        modulators: [],
        takeLanes: [],
        tempoChanges: [],
        sidechainRoutes: [
            {
                id: 'sc-mix-1',
                sourceTrackId: 'track-mix-kick',
                targetTrackId: 'track-mix-pad',
                targetDeviceId: 'dev-mix-sc',
                targetParameterId: 'threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ],
        yeastRacks: {},
    };
}

export function getCorpusProjectDefinitions(): CorpusProjectDefinition[] {
    return [buildDrumsAndBassProject(), buildVocalProject(), buildSynthsProject(), buildMixProject()];
}
