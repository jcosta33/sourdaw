import { type PadState, createDefaultPad } from '../models/ToasterKit';

export function createRye909Pads(): [PadState, PadState, PadState] {
    return [
        {
            ...createDefaultPad(2),
            name: 'CH',
            engineType: 'hihat-909',
            chokeGroup: 1,
            engineParams: { open: 0, cymbal_source: 1 },
        },
        {
            ...createDefaultPad(3),
            name: 'OH',
            engineType: 'hihat-909',
            chokeGroup: 1,
            engineParams: { open: 1, cymbal_source: 1 },
        },
        { ...createDefaultPad(4), name: 'Clap', engineType: 'clap-909' },
    ];
}
