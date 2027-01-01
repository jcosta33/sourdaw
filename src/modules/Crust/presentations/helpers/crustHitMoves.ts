import { clamp } from '#/utils/Math/clamp';

import { type CrustHit } from './crustHitRun';

/** Where the hit lies until it is moved. */
export const CRUST_HIT_AT_REST: CrustHit = { frequencyHz: 200, pan: 0 };

export const CRUST_HIT_FREQUENCIES_HZ = [20, 20_000] as const;

/** Hard left and hard right, in degrees. */
export const CRUST_HIT_PANS = [-45, 45] as const;

const SEMITONE = 2 ** (1 / 12);
/** A tenth of the way from the centre to one side, and half of the way. */
const PAN_STEP = 4.5;
const PAN_STRIDE = 22.5;
/** A hit dragged this close to straight ahead settles there. */
const CENTRE_SNAP_DEGREES = 3;

export type CrustHandleStep = 'back' | 'forward' | 'far-back' | 'far-forward' | 'start' | 'end';

export const crustHeldFrequency = (hz: number): number => clamp(hz, ...CRUST_HIT_FREQUENCIES_HZ);

export function crustSteppedFrequency(hz: number, step: CrustHandleStep): number {
    const moved: Record<CrustHandleStep, number> = {
        back: hz / SEMITONE,
        forward: hz * SEMITONE,
        'far-back': hz / 2,
        'far-forward': hz * 2,
        start: CRUST_HIT_FREQUENCIES_HZ[0],
        end: CRUST_HIT_FREQUENCIES_HZ[1],
    };

    return crustHeldFrequency(moved[step]);
}

export function crustSteppedPan(pan: number, step: CrustHandleStep): number {
    const moved: Record<CrustHandleStep, number> = {
        back: pan - PAN_STEP,
        forward: pan + PAN_STEP,
        'far-back': pan - PAN_STRIDE,
        'far-forward': pan + PAN_STRIDE,
        start: CRUST_HIT_PANS[0],
        end: CRUST_HIT_PANS[1],
    };

    return clamp(moved[step], ...CRUST_HIT_PANS);
}

/** The pan a pointer stands at, from how far it is to the side of the field's centre and how far above it. */
export function crustPanAt(side: number, above: number): number {
    const degrees = clamp((Math.atan2(side, Math.max(1, above)) * 180) / Math.PI, ...CRUST_HIT_PANS);

    return Math.abs(degrees) < CENTRE_SNAP_DEGREES ? 0 : degrees;
}
