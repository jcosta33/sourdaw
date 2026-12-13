import { type ToasterKit, createDefaultKit, with808ResonatorTuning } from '../models/ToasterKit';
import {
    createAuthoredPercussionPair,
    type PercussionPair,
    type PercussionVoicing,
} from '../models/ToasterPercussionVoicings';

import { factoryPadsFrom } from './toasterFactoryPads';

export type ToasterKitPreset = {
    id: string;
    name: string;
    description: string;
    tags: string[];
    kit: ToasterKit;
};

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

export const FM_TICK: PercussionVoicing = {
    name: 'FM Tick',
    engineType: 'fm-perc',
    tune: 8,
    decay: 0.01,
    tone: 0.55,
    volume: 0.43,
    engineParams: { base_freq: 650, mod_ratio: 5.25 },
};

export const CLUB_PAIR: PercussionPair = [
    FM_TICK,
    { name: 'CR-78 Ring', engineType: 'cr78-metallic', tune: -3, decay: 0.38, volume: 0.82 },
];

export const LOW_DRUM: PercussionVoicing = {
    name: 'Low Drum',
    engineType: 'tom',
    tune: -3,
    decay: 0.19,
    tone: 0.38,
    volume: 0.33,
    engineParams: { base_freq: 155 },
};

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

export const BREAKS_PAIR: PercussionPair = [FM_TICK, LOW_DRUM];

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
