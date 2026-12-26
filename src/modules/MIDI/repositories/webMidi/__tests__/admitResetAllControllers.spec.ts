import { beforeEach, describe, expect, it } from 'vitest';

import { admitResetAllControllers } from '../admitResetAllControllers';
import { channelPitchBendState } from '../channelPitchBendState';
import { heldPedalState } from '../heldPedalState';

describe('admitResetAllControllers', () => {
    beforeEach(() => {
        channelPitchBendState.clear();
        heldPedalState.clear();
    });

    it('recentres only the channel whose Reset All Controllers it admits', () => {
        channelPitchBendState.set(1, 4096);
        channelPitchBendState.set(5, -4096);

        admitResetAllControllers(1);

        expect(channelPitchBendState.has(1)).toBe(false);
        expect(channelPitchBendState.get(5)).toBe(-4096);
    });

    it('lifts every pedal of the channel on Reset All Controllers and leaves other channels held', () => {
        heldPedalState.set(
            1,
            new Map([
                [64, 127],
                [66, 127],
            ])
        );
        heldPedalState.set(5, new Map([[64, 127]]));

        admitResetAllControllers(1);

        expect(heldPedalState.has(1)).toBe(false);
        expect(heldPedalState.get(5)?.get(64)).toBe(127);
    });
});
