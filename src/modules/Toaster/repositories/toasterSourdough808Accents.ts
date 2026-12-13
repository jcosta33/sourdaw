import { type PadState, createDefaultPad } from '../models/ToasterKit';

/** Balance the six-pad accent by rendered level to preserve the separately calibrated toms, congas and maracas. */
export function createSourdough808AccentPads(): PadState[] {
    return [
        {
            ...createDefaultPad(0),
            name: 'Kick',
            engineType: 'kick-808',
            volume: 0.502,
        },
        { ...createDefaultPad(1), name: 'Snare', engineType: 'snare-808', volume: 0.634 },
        {
            ...createDefaultPad(2),
            name: 'CH',
            engineType: 'hihat-closed',
            chokeGroup: 1,
            decay: 0.2,
            volume: 0.502,
        },
        {
            ...createDefaultPad(3),
            name: 'OH',
            engineType: 'hihat-open',
            chokeGroup: 1,
            decay: 0.7,
            volume: 0.502,
        },
        { ...createDefaultPad(4), name: 'Clap', engineType: 'clap', volume: 0.58 },
        { ...createDefaultPad(5), name: 'Rim', engineType: 'rimshot', volume: 0.634 },
    ];
}
