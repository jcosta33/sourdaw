/**
 * Toaster factory kit presets — bread-themed drum kits.
 */

import {
    type PadState,
    type ToasterKit,
    createDefaultKit,
    createDefaultPad,
    TOASTER_PAD_COUNT,
    with808ResonatorTuning,
    withCymbalArticulation,
    withDefaultCymbalArticulation,
} from '../models/ToasterKit';
import {
    createAuthoredPercussionPad,
    createAuthoredPercussionPair,
    type PercussionPair,
    type PercussionVoicing,
} from '../models/ToasterPercussionVoicings';

export type ToasterKitPreset = {
    id: string;
    name: string;
    description: string;
    tags: string[];
    kit: ToasterKit;
};

function ride(index: number, controls: Partial<Pick<PadState, 'decay' | 'tone' | 'volume'>> = {}): PadState {
    return withCymbalArticulation(
        { ...createDefaultPad(index), ...controls, name: 'Ride', engineType: 'cymbal' },
        'ride'
    );
}

function crash(index: number, controls: Partial<Pick<PadState, 'decay' | 'sendReverb'>> = {}): PadState {
    return withCymbalArticulation(
        { ...createDefaultPad(index), ...controls, name: 'Crash', engineType: 'cymbal' },
        'crash'
    );
}

const ANALOG_PAIR: PercussionPair = [
    {
        name: 'Low FM Block',
        engineType: 'fm-perc',
        tune: -6,
        decay: 0.003,
        tone: 0.18,
        volume: 0.32,
        filterCutoff: 5200,
        engineParams: { base_freq: 710, mod_ratio: 4.22 },
    },
    {
        name: 'FM Ping',
        engineType: 'fm-perc',
        tune: 5,
        decay: 0.09,
        tone: 0.18,
        volume: 0.52,
        engineParams: { base_freq: 510, mod_ratio: 1.41 },
    },
];

const FM_TICK: PercussionVoicing = {
    name: 'FM Tick',
    engineType: 'fm-perc',
    tune: 8,
    decay: 0.01,
    tone: 0.55,
    volume: 0.43,
    engineParams: { base_freq: 650, mod_ratio: 5.25 },
};

const CLUB_PAIR: PercussionPair = [
    FM_TICK,
    { name: 'CR-78 Ring', engineType: 'cr78-metallic', tune: -3, decay: 0.38, volume: 0.82 },
];

const LOW_DRUM: PercussionVoicing = {
    name: 'Low Drum',
    engineType: 'tom',
    tune: -3,
    decay: 0.19,
    tone: 0.38,
    volume: 0.33,
    engineParams: { base_freq: 155 },
};

const SAMPLED_PAIR: PercussionPair = [
    {
        name: 'FM Wood Tap',
        engineType: 'fm-perc',
        tune: -4,
        decay: 0.007,
        tone: 0.22,
        volume: 0.25,
        filterCutoff: 3600,
        engineParams: { base_freq: 880, mod_ratio: 2.21 },
    },
    LOW_DRUM,
];

const BREAKS_PAIR: PercussionPair = [FM_TICK, LOW_DRUM];

const METALLIC_PAIR: PercussionPair = [
    {
        name: 'FM Knock',
        engineType: 'fm-perc',
        tune: -9,
        decay: 0.025,
        tone: 0.43,
        volume: 0.52,
        engineParams: { base_freq: 220, mod_ratio: 3.81, feedback: 0.13 },
    },
    { name: 'CR-78 Ring', engineType: 'cr78-metallic', tune: 7, decay: 0.65, volume: 0.76 },
];

const SOFT_PAIR: PercussionPair = [
    {
        name: 'Soft Tom',
        engineType: 'tom',
        tune: 3,
        decay: 0.07,
        tone: 0.32,
        volume: 0.24,
        filterCutoff: 3600,
        engineParams: { base_freq: 175 },
    },
    {
        name: 'FM Chime',
        engineType: 'fm-perc',
        tune: 5,
        decay: 0.32,
        tone: 0.2,
        volume: 0.37,
        engineParams: { base_freq: 480, mod_ratio: 2.12 },
    },
];

const HAND_PAIR: PercussionPair = [
    {
        name: 'FM Wood Tap',
        engineType: 'fm-perc',
        tune: -4,
        decay: 0,
        tone: 0.17,
        volume: 0.27,
        filterCutoff: 5600,
        engineParams: { base_freq: 940, mod_ratio: 2.17 },
    },
    {
        name: 'FM Bell Tap',
        engineType: 'fm-perc',
        tune: 9,
        decay: 0.058,
        tone: 0.34,
        volume: 0.48,
        engineParams: { base_freq: 410, mod_ratio: 1.93 },
    },
];

const FILTERED_RATTLE: PercussionVoicing = {
    name: 'Filtered Rattle',
    engineType: 'shaker',
    tune: -9,
    decay: 0.045,
    tone: 0.3,
    filterCutoff: 2600,
    volume: 0.55,
};

function factoryPadsFrom(start: number, voicings: Record<number, PercussionVoicing> = {}): PadState[] {
    return Array.from({ length: TOASTER_PAD_COUNT - 2 - start }, (_, offset) => {
        const index = start + offset;
        const voicing = voicings[index];
        return voicing
            ? createAuthoredPercussionPad(index, voicing)
            : withDefaultCymbalArticulation(createDefaultPad(index));
    });
}

type FactoryKitOverrides = Partial<ToasterKit> & { percussion?: PercussionPair };

function kit(
    id: string,
    name: string,
    desc: string,
    tags: string[],
    { pads = factoryPadsFrom(0), percussion, ...overrides }: FactoryKitOverrides
): ToasterKitPreset {
    return {
        id,
        name,
        description: desc,
        tags: ['toaster', ...tags],
        kit: with808ResonatorTuning({
            ...createDefaultKit(),
            name,
            ...overrides,
            circuitCrunch: true,
            modalVoicing: 'named',
            percussionShaping: true,
            pads: [...pads, ...createAuthoredPercussionPair(percussion)],
        }),
    };
}

export const TOASTER_PRESETS: ToasterKitPreset[] = [
    kit('init', 'Blank Flour', 'Playable 16-pad starter kit', ['init'], {}),
    kit('808-classic', 'Sourdough 808', 'Classic TR-808 electronic kit', ['808', 'classic', 'electronic', 'hip-hop'], {
        percussion: ANALOG_PAIR,
        pads: [
            {
                ...createDefaultPad(0),
                name: 'Kick',
                engineType: 'kick-808',
            },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-808' },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, decay: 0.2 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.7 },
            { ...createDefaultPad(4), name: 'Clap', engineType: 'clap' },
            { ...createDefaultPad(5), name: 'Rim', engineType: 'rimshot' },
            { ...createDefaultPad(6), name: 'Lo Tom', engineType: 'tom', tune: -6 },
            { ...createDefaultPad(7), name: 'Mid Tom', engineType: 'tom', tune: 0 },
            { ...createDefaultPad(8), name: 'Hi Tom', engineType: 'tom', tune: 6 },
            { ...createDefaultPad(9), name: 'Cowbell', engineType: 'cowbell' },
            { ...createDefaultPad(10), name: 'Clave', engineType: 'clave' },
            { ...createDefaultPad(11), name: 'Maracas', engineType: 'shaker' },
            { ...createDefaultPad(12), name: 'Conga L', engineType: 'perc-generic', tune: -3 },
            { ...createDefaultPad(13), name: 'Conga H', engineType: 'perc-generic', tune: 3 },
        ],
    }),
    kit('909-punchy', 'Rye 909', 'Punchy TR-909 kit — house/techno staple', ['909', 'house', 'techno'], {
        percussion: CLUB_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-909' },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.6 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1 },
            { ...createDefaultPad(4), name: 'Clap', engineType: 'clap' },
            ride(5, { decay: 0.8 }),
            { ...createDefaultPad(6), name: 'Lo Tom', engineType: 'tom', tune: -5 },
            { ...createDefaultPad(7), name: 'Mid Tom', engineType: 'tom' },
            { ...createDefaultPad(8), name: 'Hi Tom', engineType: 'tom', tune: 5 },
            crash(9, { decay: 0.9 }),
            ...factoryPadsFrom(10),
        ],
    }),
    kit('trap-heavy', 'Trap Dough', 'Heavy trap kit — deep 808 + crispy hats', ['trap', 'hip-hop', 'modern'], {
        percussion: ANALOG_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Deep 808', engineType: 'kick-808', tune: -3, decay: 0.8, drive: 2 },
            { ...createDefaultPad(1), name: 'Trap Snare', engineType: 'snare-analog', tone: 0.7 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, tone: 0.8, decay: 0.15 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.5 },
            { ...createDefaultPad(4), name: 'Clap', engineType: 'clap' },
            { ...createDefaultPad(5), name: 'Snap', engineType: 'rimshot', tone: 0.9 },
            ...factoryPadsFrom(6),
        ],
    }),
    kit('lofi-crust', 'Crusty Lo-Fi', 'Lo-fi hip-hop kit — dusty, warm, nostalgic', ['lofi', 'hip-hop', 'vintage'], {
        percussion: SAMPLED_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Dusty Kick', engineType: 'kick-analog', drive: 3, tone: 0.3 },
            { ...createDefaultPad(1), name: 'Vinyl Snare', engineType: 'snare-analog', tone: 0.4 },
            {
                ...createDefaultPad(2),
                name: 'Soft CH',
                engineType: 'hihat-closed',
                chokeGroup: 1,
                volume: 0.6,
                tone: 0.3,
            },
            { ...createDefaultPad(3), name: 'Loose OH', engineType: 'hihat-open', chokeGroup: 1, volume: 0.5 },
            { ...createDefaultPad(4), name: 'Rim', engineType: 'rimshot', volume: 0.5 },
            { ...createDefaultPad(5), name: 'Shaker', engineType: 'shaker', volume: 0.4 },
            ...factoryPadsFrom(6, { 13: { ...FILTERED_RATTLE, decay: 0.025 } }),
        ],
        reverbMix: 0.25,
        swing: 0.3,
    }),
    kit('minimal-techno', 'Minimal Rye', 'Stripped-down techno kit', ['techno', 'minimal', 'electronic'], {
        percussion: CLUB_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-analog', decay: 0.3 },
            { ...createDefaultPad(1), name: 'Clap', engineType: 'clap', sendReverb: 0.3 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, decay: 0.1 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.4 },
            { ...createDefaultPad(4), name: 'Rim', engineType: 'rimshot' },
            createAuthoredPercussionPad(5, {
                ...LOW_DRUM,
                tune: -8,
                decay: 0.12,
                sendDelay: 0.2,
            }),
            ...factoryPadsFrom(6),
        ],
    }),
    kit('dnb-roller', 'DnB Roller', 'Drum & bass kit — fast breaks + deep sub', ['dnb', 'jungle', 'breakbeat'], {
        percussion: BREAKS_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Sub Kick', engineType: 'kick-808', tune: -5, decay: 0.6, drive: 1 },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.7, decay: 0.3 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, decay: 0.1 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.3 },
            { ...createDefaultPad(4), name: 'Break Snare', engineType: 'snare-808', tone: 0.8 },
            ride(5, { decay: 0.22, tone: 0.68 }),
            ...factoryPadsFrom(6),
        ],
        swing: 0.1,
    }),
    kit(
        'house-classic',
        'House Bread',
        'Classic house kit — four-on-the-floor foundation',
        ['house', 'dance', 'classic'],
        {
            percussion: CLUB_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'House Kick', engineType: 'kick-909', decay: 0.35 },
                { ...createDefaultPad(1), name: 'Clap', engineType: 'clap', sendReverb: 0.3 },
                {
                    ...createDefaultPad(2),
                    name: 'CH',
                    engineType: 'hihat-closed',
                    chokeGroup: 1,
                    decay: 0.15,
                    volume: 0.7,
                },
                {
                    ...createDefaultPad(3),
                    name: 'OH',
                    engineType: 'hihat-open',
                    chokeGroup: 1,
                    decay: 0.4,
                    volume: 0.6,
                },
                { ...createDefaultPad(4), name: 'Shaker', engineType: 'shaker', volume: 0.5 },
                createAuthoredPercussionPad(5, {
                    name: 'FM Block',
                    engineType: 'fm-perc',
                    tune: -3,
                    decay: 0.005,
                    tone: 0.2,
                    volume: 0.29,
                    filterCutoff: 5700,
                    sendDelay: 0.15,
                    engineParams: { base_freq: 840, mod_ratio: 2.42 },
                }),
                ...factoryPadsFrom(6, { 13: { ...FILTERED_RATTLE, tune: -4 } }),
            ],
            swing: 0.15,
        }
    ),
    kit(
        'industrial',
        'Iron Loaf',
        'Industrial kit — harsh, metallic, aggressive',
        ['industrial', 'noise', 'aggressive'],
        {
            percussion: METALLIC_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'Metal Kick', engineType: 'kick-analog', drive: 6, tone: 0.7 },
                { ...createDefaultPad(1), name: 'Noise Snare', engineType: 'snare-analog', tone: 0.9, drive: 4 },
                { ...createDefaultPad(2), name: 'Metal CH', engineType: 'hihat-closed', chokeGroup: 1, tone: 0.9 },
                crash(3, { decay: 0.7 }),
                { ...createDefaultPad(4), name: 'Clang', engineType: 'cowbell', drive: 3 },
                { ...createDefaultPad(5), name: 'Rim', engineType: 'rimshot', drive: 2 },
                ...factoryPadsFrom(6),
            ],
        }
    ),
    kit(
        'ambient-perc',
        'Ambient Crumb',
        'Ambient percussion — soft, spacious, textural',
        ['ambient', 'downtempo', 'atmospheric'],
        {
            percussion: SOFT_PAIR,
            pads: [
                {
                    ...createDefaultPad(0),
                    name: 'Soft Kick',
                    engineType: 'kick-analog',
                    decay: 0.2,
                    tone: 0.3,
                    volume: 0.6,
                },
                { ...createDefaultPad(1), name: 'Brush', engineType: 'shaker', volume: 0.4 },
                {
                    ...createDefaultPad(2),
                    name: 'Soft CH',
                    engineType: 'hihat-closed',
                    chokeGroup: 1,
                    volume: 0.4,
                    tone: 0.3,
                },
                {
                    ...createDefaultPad(3),
                    name: 'Shimmer',
                    engineType: 'cymbal',
                    decay: 0.9,
                    volume: 0.3,
                    sendReverb: 0.5,
                },
                { ...createDefaultPad(4), name: 'Click', engineType: 'rimshot', volume: 0.4, sendDelay: 0.3 },
                createAuthoredPercussionPad(5, {
                    name: 'FM Gong',
                    engineType: 'fm-perc',
                    tune: -11,
                    decay: 0.45,
                    tone: 0.33,
                    volume: 0.34,
                    sendReverb: 0.4,
                    sendDelay: 0.2,
                    engineParams: { base_freq: 250, mod_ratio: 2.63, feedback: 0.1 },
                }),
                ...factoryPadsFrom(6, { 13: { ...FILTERED_RATTLE, volume: 0.42 } }),
            ],
            reverbMix: 0.4,
            reverbDecay: 0.8,
            delayMix: 0.2,
            delayTime: 500,
            delayFeedback: 0.4,
        }
    ),
    kit(
        'reggaeton',
        'Dembow Dough',
        'Reggaeton/dembow kit — punchy with characteristic rhythm',
        ['reggaeton', 'latin', 'urban'],
        {
            percussion: ANALOG_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'Dembow Kick', engineType: 'kick-808', decay: 0.3, drive: 1.5 },
                { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-808', tone: 0.6 },
                { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, decay: 0.12 },
                { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.35 },
                { ...createDefaultPad(4), name: 'Clap', engineType: 'clap', sendReverb: 0.2 },
                createAuthoredPercussionPad(5, {
                    ...LOW_DRUM,
                    name: 'High Drum',
                    tune: 8,
                    decay: 0.11,
                    tone: 0.61,
                }),
                ...factoryPadsFrom(6),
            ],
        }
    ),
    kit('acoustic-bread', 'Sourdough Acoustic', 'Acoustic drum kit emulation', ['acoustic', 'natural', 'live'], {
        percussion: SAMPLED_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-analog', decay: 0.3, tone: 0.4 },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.5 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, tone: 0.5, decay: 0.15 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, tone: 0.5, decay: 0.6 },
            { ...createDefaultPad(4), name: 'Cross Stick', engineType: 'rimshot' },
            ride(5, { decay: 0.8 }),
            { ...createDefaultPad(6), name: 'Floor Tom', engineType: 'tom', tune: -7 },
            { ...createDefaultPad(7), name: 'Rack Tom', engineType: 'tom', tune: 2 },
            crash(8, { decay: 0.9, sendReverb: 0.3 }),
            ...factoryPadsFrom(9),
        ],
        reverbMix: 0.3,
        reverbDecay: 0.6,
    }),
    kit(
        'world-perc',
        'World Grain',
        'World percussion — modal synthesis tabla, bongo, woodblock',
        ['world', 'ethnic', 'percussion'],
        {
            percussion: HAND_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'Tabla', engineType: 'modal-tabla' },
                { ...createDefaultPad(1), name: 'Bongo Hi', engineType: 'modal-bongo', tune: 3 },
                { ...createDefaultPad(2), name: 'Bongo Lo', engineType: 'modal-bongo', tune: -3 },
                { ...createDefaultPad(3), name: 'Woodblock', engineType: 'modal-woodblock' },
                { ...createDefaultPad(4), name: 'Metal', engineType: 'modal-metal' },
                { ...createDefaultPad(5), name: 'Shaker', engineType: 'shaker' },
                { ...createDefaultPad(6), name: 'Clave', engineType: 'clave' },
                { ...createDefaultPad(7), name: 'Cowbell', engineType: 'cowbell' },
                { ...createDefaultPad(8), name: 'Tom Lo', engineType: 'tom', tune: -5 },
                { ...createDefaultPad(9), name: 'Tom Hi', engineType: 'tom', tune: 5 },
                ...factoryPadsFrom(10, {
                    11: {
                        name: 'FM Gong',
                        engineType: 'fm-perc',
                        tune: -10,
                        decay: 0.29,
                        tone: 0.31,
                        volume: 0.47,
                        engineParams: { base_freq: 240, mod_ratio: 2.64 },
                    },
                    12: { ...FM_TICK, tune: 4 },
                    13: { name: 'Rimshot', engineType: 'rimshot', volume: 0.27 },
                }),
            ],
            reverbMix: 0.25,
        }
    ),
    kit('edm-festival', 'Festival Loaf', 'EDM/festival kit — big room drops', ['edm', 'festival', 'bigroom'], {
        percussion: CLUB_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Big Kick', engineType: 'kick-909', drive: 2, decay: 0.4 },
            { ...createDefaultPad(1), name: 'Clap', engineType: 'clap', sendReverb: 0.4 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, tone: 0.8 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1 },
            { ...createDefaultPad(4), name: 'Snare', engineType: 'snare-analog', tone: 0.7 },
            { ...createDefaultPad(5), name: 'Impact', engineType: 'cymbal', decay: 0.9, sendReverb: 0.5 },
            ...factoryPadsFrom(6),
        ],
        reverbMix: 0.3,
        reverbDecay: 0.7,
    }),
    kit('jazz-brush', 'Jazz Crouton', 'Jazz brushes kit — soft, swinging, intimate', ['jazz', 'brush', 'acoustic'], {
        percussion: SOFT_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-analog', decay: 0.2, tone: 0.3, volume: 0.6 },
            { ...createDefaultPad(1), name: 'Brush', engineType: 'shaker', volume: 0.5, tone: 0.4 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, volume: 0.5, tone: 0.4 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, volume: 0.4 },
            { ...createDefaultPad(4), name: 'Cross Stick', engineType: 'rimshot', volume: 0.5 },
            ride(5, { decay: 0.7, volume: 0.5 }),
            ...factoryPadsFrom(6),
        ],
        reverbMix: 0.3,
        reverbDecay: 0.6,
        swing: 0.25,
    }),
    kit(
        'sp1200-crunch',
        'SP-Twelve Crust',
        '12-bit SP-1200 crunch — golden era hip-hop',
        ['sp1200', 'lofi', 'hip-hop', 'vintage'],
        {
            percussion: SAMPLED_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'Dusty Kick', engineType: 'kick-808', tune: -2, drive: 1.5 },
                { ...createDefaultPad(1), name: 'Crunch Snare', engineType: 'snare-808', drive: 2 },
                { ...createDefaultPad(2), name: 'Lo-Fi CH', engineType: 'hihat-closed', chokeGroup: 1, tone: 0.3 },
                { ...createDefaultPad(3), name: 'Lo-Fi OH', engineType: 'hihat-open', chokeGroup: 1, tone: 0.3 },
                { ...createDefaultPad(4), name: 'Clap', engineType: 'clap' },
                { ...createDefaultPad(5), name: 'Rim', engineType: 'rimshot' },
                ...factoryPadsFrom(6),
            ],
            lofiBits: 12,
            lofiRate: 26040,
            lofiMix: 0.7,
            swing: 0.2,
        }
    ),
    kit(
        'cinematic-perc',
        'Cinematic Crumb',
        'Cinematic percussion — big, spatial, epic',
        ['cinematic', 'film', 'epic'],
        {
            percussion: SOFT_PAIR,
            pads: [
                {
                    ...createDefaultPad(0),
                    name: 'Epic Hit',
                    engineType: 'kick-analog',
                    decay: 0.6,
                    drive: 3,
                    sendReverb: 0.5,
                },
                { ...createDefaultPad(1), name: 'Taiko', engineType: 'modal-tabla', tune: -5, sendReverb: 0.4 },
                { ...createDefaultPad(2), name: 'Metal', engineType: 'modal-metal', sendReverb: 0.5, sendDelay: 0.2 },
                { ...createDefaultPad(3), name: 'Impact', engineType: 'cymbal', decay: 0.9, sendReverb: 0.6 },
                { ...createDefaultPad(4), name: 'Snap', engineType: 'rimshot', sendReverb: 0.3 },
                createAuthoredPercussionPad(5, {
                    ...FILTERED_RATTLE,
                    decay: 0.21,
                    volume: 0.45,
                    sendReverb: 0.4,
                }),
                ...factoryPadsFrom(6),
            ],
            reverbMix: 0.4,
            reverbDecay: 0.8,
        }
    ),
    kit('garage-2step', 'Garage Crouton', 'UK garage / 2-step kit — skippy, shuffled', ['garage', '2step', 'uk'], {
        percussion: CLUB_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-909', decay: 0.25 },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.6 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1, decay: 0.1, tone: 0.7 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1, decay: 0.3 },
            { ...createDefaultPad(4), name: 'Clap', engineType: 'clap', sendReverb: 0.25 },
            createAuthoredPercussionPad(5, { ...LOW_DRUM, decay: 0.2, sendDelay: 0.15 }),
            ...factoryPadsFrom(6),
        ],
        swing: 0.3,
        reverbMix: 0.2,
    }),
    kit('afrobeat', 'Afro Flour', 'Afrobeat percussion — polyrhythmic, layered', ['afrobeat', 'african', 'world'], {
        percussion: HAND_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-analog', decay: 0.25, tone: 0.4 },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.5 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1 },
            { ...createDefaultPad(4), name: 'Conga Hi', engineType: 'modal-bongo', tune: 3 },
            { ...createDefaultPad(5), name: 'Conga Lo', engineType: 'modal-bongo', tune: -3 },
            { ...createDefaultPad(6), name: 'Shekere', engineType: 'shaker' },
            { ...createDefaultPad(7), name: 'Bell', engineType: 'cowbell' },
            { ...createDefaultPad(8), name: 'Clave', engineType: 'clave' },
            { ...createDefaultPad(9), name: 'Woodblock', engineType: 'modal-woodblock' },
            ...factoryPadsFrom(10, {
                11: {
                    name: 'FM Bell',
                    engineType: 'fm-perc',
                    tune: 3,
                    decay: 0.19,
                    tone: 0.28,
                    volume: 0.43,
                    engineParams: { base_freq: 550, mod_ratio: 2.58 },
                },
                12: { name: 'CR-78 Drum', engineType: 'cr78-drum', decay: 0.11, volume: 0.31 },
                13: FILTERED_RATTLE,
            }),
        ],
        reverbMix: 0.2,
    }),
    kit(
        'fm-metallic',
        'Metallic Grain',
        'FM percussion — bells, clangs, metallic textures',
        ['fm', 'metallic', 'experimental'],
        {
            percussion: METALLIC_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'FM Kick', engineType: 'kick-808', drive: 2 },
                {
                    ...createDefaultPad(1),
                    name: 'FM Snare',
                    engineType: 'fm-perc',
                    tune: 5,
                    engineParams: { mod_ratio: 2.3, mod_amount: 3, feedback: 0.2 },
                },
                {
                    ...createDefaultPad(2),
                    name: 'FM Hat',
                    engineType: 'fm-perc',
                    tune: 12,
                    decay: 0.15,
                    engineParams: { mod_ratio: 7.1, mod_amount: 5, feedback: 0.5 },
                },
                {
                    ...createDefaultPad(3),
                    name: 'FM Bell',
                    engineType: 'fm-perc',
                    tune: 8,
                    decay: 0.7,
                    engineParams: { mod_ratio: 3.5, mod_amount: 2, feedback: 0.1 },
                },
                {
                    ...createDefaultPad(4),
                    name: 'FM Clang',
                    engineType: 'fm-perc',
                    tune: -3,
                    engineParams: { mod_ratio: 5.7, mod_amount: 4, feedback: 0.4 },
                },
                {
                    ...createDefaultPad(5),
                    name: 'FM Zap',
                    engineType: 'fm-perc',
                    tune: 0,
                    decay: 0.1,
                    engineParams: { mod_ratio: 1, mod_amount: 6, feedback: 0.7 },
                },
                ...factoryPadsFrom(6),
            ],
            reverbMix: 0.3,
            delayMix: 0.15,
            delayTime: 300,
        }
    ),
    kit(
        'glitch-bread',
        'Glitch Crumb',
        'Glitch/IDM kit — broken, stuttered, experimental',
        ['glitch', 'idm', 'experimental'],
        {
            percussion: METALLIC_PAIR,
            pads: [
                { ...createDefaultPad(0), name: 'Broken Kick', engineType: 'kick-analog', drive: 5, tune: -8 },
                { ...createDefaultPad(1), name: 'Noise Hit', engineType: 'snare-analog', tone: 0.9, drive: 4 },
                {
                    ...createDefaultPad(2),
                    name: 'Glitch CH',
                    engineType: 'fm-perc',
                    tune: 15,
                    decay: 0.05,
                    engineParams: { mod_ratio: 11, mod_amount: 7, feedback: 0.6 },
                },
                {
                    ...createDefaultPad(3),
                    name: 'Zap',
                    engineType: 'fm-perc',
                    decay: 0.08,
                    engineParams: { mod_ratio: 1, mod_amount: 8, feedback: 0.8 },
                },
                { ...createDefaultPad(4), name: 'Click', engineType: 'rimshot', drive: 3 },
                createAuthoredPercussionPad(5, {
                    ...FILTERED_RATTLE,
                    name: 'Noise Tick',
                    tune: 9,
                    tone: 0.9,
                    filterCutoff: 7800,
                    decay: 0,
                }),
                ...factoryPadsFrom(6),
            ],
            lofiBits: 10,
            lofiRate: 22050,
            lofiMix: 0.3,
        }
    ),
    kit('latin-bread', 'Latin Loaf', 'Latin percussion — salsa, bossa, samba rhythms', ['latin', 'salsa', 'bossa'], {
        percussion: HAND_PAIR,
        pads: [
            { ...createDefaultPad(0), name: 'Kick', engineType: 'kick-analog', decay: 0.2, tone: 0.4 },
            { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-analog', tone: 0.5 },
            { ...createDefaultPad(2), name: 'CH', engineType: 'hihat-closed', chokeGroup: 1 },
            { ...createDefaultPad(3), name: 'OH', engineType: 'hihat-open', chokeGroup: 1 },
            { ...createDefaultPad(4), name: 'Conga Hi', engineType: 'modal-bongo', tune: 4 },
            { ...createDefaultPad(5), name: 'Conga Lo', engineType: 'modal-bongo', tune: -2 },
            { ...createDefaultPad(6), name: 'Timbale', engineType: 'modal-metal', tune: 8 },
            { ...createDefaultPad(7), name: 'Guiro', engineType: 'shaker' },
            { ...createDefaultPad(8), name: 'Clave', engineType: 'clave' },
            { ...createDefaultPad(9), name: 'Cowbell', engineType: 'cowbell' },
            {
                ...createDefaultPad(10),
                name: 'Agogo',
                engineType: 'fm-perc',
                tune: 10,
                decay: 0.3,
                engineParams: { mod_ratio: 2.8, mod_amount: 1.5 },
            },
            { ...createDefaultPad(11), name: 'Cabasa', engineType: 'shaker', tone: 0.7 },
            ...factoryPadsFrom(12, {
                12: { name: 'CR-78 Drum', engineType: 'cr78-drum', decay: 0.32, volume: 0.34 },
                13: { name: 'Low Tom', engineType: 'tom', tune: -4, decay: 0.16, tone: 0.38, volume: 0.37 },
            }),
        ],
        reverbMix: 0.15,
    }),
];
