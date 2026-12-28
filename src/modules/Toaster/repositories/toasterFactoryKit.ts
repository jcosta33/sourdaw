import { type ToasterKit } from '../models/ToasterKit';
import {
    createAuthoredPercussionPair,
    type PercussionPair,
    type PercussionVoicing,
} from '../models/ToasterPercussionVoicings';

import { factoryPadsFrom } from './toasterFactoryPads';
import { createToasterFactoryKit } from './toasterFactoryPreset';

export type ToasterKitPreset = {
    id: string;
    name: string;
    description: string;
    tags: string[];
    kit: ToasterKit;
};

const FACTORY_KIT_METADATA = {
    init: { name: 'Blank Flour', description: 'Playable 16-pad starter kit', tags: ['init'] },
    '808-classic': {
        name: 'Sourdough 808',
        description: 'Classic TR-808 electronic kit',
        tags: ['808', 'classic', 'electronic', 'hip-hop'],
    },
    '909-punchy': {
        name: 'Rye 909',
        description: 'Punchy TR-909 kit — house/techno staple',
        tags: ['909', 'house', 'techno'],
    },
    'trap-heavy': {
        name: 'Trap Dough',
        description: 'Heavy trap kit — deep 808 + crispy hats',
        tags: ['trap', 'hip-hop', 'modern'],
    },
    'lofi-crust': {
        name: 'Crusty Lo-Fi',
        description: 'Hip-hop kit with blended lo-fi FX',
        tags: ['lofi', 'hip-hop', 'vintage'],
    },
    'minimal-techno': {
        name: 'Minimal Rye',
        description: 'Stripped-down techno kit',
        tags: ['techno', 'minimal', 'electronic'],
    },
    'dnb-roller': {
        name: 'DnB Roller',
        description: 'Drum & bass kit — fast breaks + deep sub',
        tags: ['dnb', 'jungle', 'breakbeat'],
    },
    'house-classic': {
        name: 'House Bread',
        description: 'Classic house kit — four-on-the-floor foundation',
        tags: ['house', 'dance', 'classic'],
    },
    industrial: {
        name: 'Iron Loaf',
        description: 'Industrial kit — harsh, metallic, aggressive',
        tags: ['industrial', 'noise', 'aggressive'],
    },
    'ambient-perc': {
        name: 'Ambient Crumb',
        description: 'Ambient percussion — soft, spacious, textural',
        tags: ['ambient', 'downtempo', 'atmospheric'],
    },
    reggaeton: {
        name: 'Dembow Dough',
        description: 'Reggaeton/dembow kit — punchy with characteristic rhythm',
        tags: ['reggaeton', 'latin', 'urban'],
    },
    'acoustic-bread': {
        name: 'Sourdough Acoustic',
        description: 'Synthesized acoustic-style drums',
        tags: ['acoustic', 'natural', 'live'],
    },
    'world-perc': {
        name: 'World Grain',
        description: 'World percussion — modal synthesis tabla, bongo, woodblock',
        tags: ['world', 'ethnic', 'percussion'],
    },
    'edm-festival': {
        name: 'Festival Loaf',
        description: 'EDM/festival kit — big room drops',
        tags: ['edm', 'festival', 'bigroom'],
    },
    'jazz-brush': {
        name: 'Jazz Crouton',
        description: 'Soft synthesized drums and FM hats',
        tags: ['jazz', 'brush', 'acoustic'],
    },
    'sp1200-crunch': {
        name: 'SP-Twelve Crust',
        description: '12-bit SP-1200 crunch — golden era hip-hop',
        tags: ['sp1200', 'lofi', 'hip-hop', 'vintage'],
    },
    'cinematic-perc': {
        name: 'Cinematic Crumb',
        description: 'Cinematic percussion — big, spatial, epic',
        tags: ['cinematic', 'film', 'epic'],
    },
    'garage-2step': {
        name: 'Garage Crouton',
        description: 'UK garage / 2-step kit — skippy, shuffled',
        tags: ['garage', '2step', 'uk'],
    },
    afrobeat: {
        name: 'Afro Flour',
        description: 'Afrobeat percussion — polyrhythmic, layered',
        tags: ['afrobeat', 'african', 'world'],
    },
    'fm-metallic': {
        name: 'Metallic Grain',
        description: 'FM percussion — bells, clangs, metallic textures',
        tags: ['fm', 'metallic', 'experimental'],
    },
    'glitch-bread': {
        name: 'Glitch Crumb',
        description: 'Glitch/IDM kit — broken, stuttered, experimental',
        tags: ['glitch', 'idm', 'experimental'],
    },
    'latin-bread': {
        name: 'Latin Loaf',
        description: 'Latin percussion — salsa, bossa, samba rhythms',
        tags: ['latin', 'salsa', 'bossa'],
    },
} as const;

// A short low block anchors the brighter, longer ping in analog kits.
export const ANALOG_PAIR: PercussionPair = [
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

// A short block supplies a distinct delayed accent in House Bread.
export const HOUSE_FM_BLOCK: PercussionVoicing = {
    name: 'FM Block',
    engineType: 'fm-perc',
    tune: -3,
    decay: 0.005,
    tone: 0.2,
    volume: 0.29,
    filterCutoff: 5700,
    sendDelay: 0.15,
    engineParams: { base_freq: 840, mod_ratio: 2.42 },
};

// A crisp tick cuts through club and breakbeat patterns.
export const FM_TICK: PercussionVoicing = {
    name: 'FM Tick',
    engineType: 'fm-perc',
    tune: 8,
    decay: 0.01,
    tone: 0.55,
    volume: 0.43,
    engineParams: { base_freq: 650, mod_ratio: 5.25 },
};

// The dry tick contrasts with a sustained metallic ring.
export const CLUB_PAIR: PercussionPair = [
    FM_TICK,
    { name: 'CR-78 Ring', engineType: 'cr78-metallic', tune: -3, decay: 0.38, volume: 0.82 },
];

// A low tom adds body beneath the higher percussion taps.
export const LOW_DRUM: PercussionVoicing = {
    name: 'Low Drum',
    engineType: 'tom',
    tune: -3,
    decay: 0.19,
    tone: 0.38,
    volume: 0.33,
    engineParams: { base_freq: 155 },
};

// A muted wood tap and low drum fill complementary registers.
export const SAMPLED_PAIR: PercussionPair = [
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

// The tick and low drum separate high transient from low body in breaks.
export const BREAKS_PAIR: PercussionPair = [FM_TICK, LOW_DRUM];

// A low FM knock gives the high metallic ring a contrasting attack.
export const METALLIC_PAIR: PercussionPair = [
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

// A subdued tom and ringing chime leave space in softer kits.
export const SOFT_PAIR: PercussionPair = [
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

// Two short FM taps suggest distinct wood and bell accents.
export const HAND_PAIR: PercussionPair = [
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

// A dark, short rattle adds texture without competing with the main shaker.
export const FILTERED_RATTLE: PercussionVoicing = {
    name: 'Filtered Rattle',
    engineType: 'shaker',
    tune: -9,
    decay: 0.045,
    tone: 0.3,
    filterCutoff: 2600,
    volume: 0.55,
};

type FactoryKitOverrides = Partial<ToasterKit> & { percussion?: PercussionPair };

export function kit(
    id: keyof typeof FACTORY_KIT_METADATA,
    { pads = factoryPadsFrom(0), percussion, ...overrides }: FactoryKitOverrides
): ToasterKitPreset {
    const { name, description, tags } = FACTORY_KIT_METADATA[id];
    return {
        id,
        name,
        description,
        tags: ['toaster', ...tags],
        kit: createToasterFactoryKit(id, name, {
            ...overrides,
            pads: [...pads, ...createAuthoredPercussionPair(percussion)],
        }),
    };
}
