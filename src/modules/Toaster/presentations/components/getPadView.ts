import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { isToasterPadAudible } from '../../models/IsToasterPadAudible';
import { type SixteenLevelsTarget } from '../../models/SixteenLevelsTarget';
import { TOASTER_PAD_COUNT, type PadState } from '../../models/ToasterKit';

/** What one pad shows: its own drum, or one level of the chosen drum in 16 Levels. */
export type PadView = {
    label: string;
    color: string;
    name: string;
    engineType: string;
    levelText: string | null;
    chokeGroup: number;
    muted: boolean;
    /** The drum this pad plays is muted, so its element shows nothing at all. */
    elementOut: boolean;
    audible: boolean;
    chosen: boolean | undefined;
};

type GetPadViewInput = {
    pads: PadState[];
    pad: PadState;
    index: number;
    selectedIndex: number;
    sixteenLevelsTarget: SixteenLevelsTarget | null | undefined;
    targetPadName: string | undefined;
};

function getLevelText(target: SixteenLevelsTarget, index: number): string {
    const fraction = (index + 1) / TOASTER_PAD_COUNT;
    switch (target) {
        case 'velocity':
            return `Vel ${Math.round(fraction * 127)}`;
        case 'tune':
            return `${(-24 + fraction * 48).toFixed(1)}st`;
        case 'decay':
            return `${Math.round(fraction * 100)}%`;
        case 'filter':
            return `${Math.round(MIN_AUDIBLE_FREQ_HZ * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** fraction)}Hz`;
        default:
            return '';
    }
}

function getLevelPadView(input: GetPadViewInput, target: SixteenLevelsTarget): PadView {
    const { pads, pad, index, selectedIndex, targetPadName } = input;
    const chosenPad = pads[selectedIndex] ?? pads[0] ?? pad;
    const name = targetPadName ?? pad.name;
    const levelText = getLevelText(target, index);
    return {
        label: `Trigger level ${index + 1} (${levelText}) of ${name}`,
        color: chosenPad.color,
        name,
        engineType: chosenPad.engineType,
        levelText,
        chokeGroup: 0,
        muted: false,
        elementOut: chosenPad.muted,
        audible: isToasterPadAudible(pads, pads.indexOf(chosenPad)),
        chosen: undefined,
    };
}

export function getPadView(input: GetPadViewInput): PadView {
    if (input.sixteenLevelsTarget) {
        return getLevelPadView(input, input.sixteenLevelsTarget);
    }
    const { pads, pad, index, selectedIndex } = input;
    return {
        label: `Trigger ${pad.name}`,
        color: pad.color,
        name: pad.name,
        engineType: pad.engineType,
        levelText: null,
        chokeGroup: pad.chokeGroup,
        muted: pad.muted,
        elementOut: pad.muted,
        audible: isToasterPadAudible(pads, index),
        chosen: index === selectedIndex,
    };
}
