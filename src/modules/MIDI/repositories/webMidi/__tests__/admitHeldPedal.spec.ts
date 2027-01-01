import { beforeEach, describe, expect, it } from 'vitest';

import { admitHeldPedal } from '../admitHeldPedal';
import { heldPedalState } from '../heldPedalState';
import { resetChannelControllerState } from '../resetChannelControllerState';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';

const CHANNEL = 3;

describe('admitHeldPedal', () => {
    beforeEach(() => {
        resetInputDeviceControllerState();
    });

    it('keeps the last position of sustain, sostenuto and soft per channel, as the wire carried it', () => {
        admitHeldPedal(CHANNEL, 64, 127);
        admitHeldPedal(CHANNEL, 64, 40);
        admitHeldPedal(CHANNEL, 66, 90);
        admitHeldPedal(CHANNEL, 67, 1);
        admitHeldPedal(5, 64, 100);

        expect(heldPedalState.get(CHANNEL)).toEqual(
            new Map([
                [64, 40],
                [66, 90],
                [67, 1],
            ])
        );
        expect(heldPedalState.get(5)).toEqual(new Map([[64, 100]]));
    });

    it('keeps a pedal that has been lifted as a zero position', () => {
        admitHeldPedal(CHANNEL, 64, 127);
        admitHeldPedal(CHANNEL, 64, 0);

        expect(heldPedalState.get(CHANNEL)?.get(64)).toBe(0);
    });

    it('ignores controllers that are not held pedals', () => {
        admitHeldPedal(CHANNEL, 1, 90);
        admitHeldPedal(CHANNEL, 65, 127);
        admitHeldPedal(CHANNEL, 7, 100);

        expect(heldPedalState.get(CHANNEL)?.size ?? 0).toBe(0);
    });

    it('clamps out-of-range and non-finite values to 7-bit bounds', () => {
        admitHeldPedal(CHANNEL, 64, 300);
        expect(heldPedalState.get(CHANNEL)?.get(64)).toBe(127);

        admitHeldPedal(CHANNEL, 64, -20);
        expect(heldPedalState.get(CHANNEL)?.get(64)).toBe(0);

        admitHeldPedal(CHANNEL, 66, Number.NaN);
        expect(heldPedalState.get(CHANNEL)?.get(66)).toBe(0);
    });

    it('stands through a reset of the decoded channel state, which a transport stop, pause and seek run', () => {
        admitHeldPedal(CHANNEL, 64, 127);

        resetChannelControllerState();

        expect(heldPedalState.get(CHANNEL)?.get(64)).toBe(127);
    });

    it('drops every held pedal when the input device is reset or torn down', () => {
        admitHeldPedal(CHANNEL, 64, 127);
        admitHeldPedal(5, 66, 90);

        resetInputDeviceControllerState();

        expect(heldPedalState.size).toBe(0);
    });
});
