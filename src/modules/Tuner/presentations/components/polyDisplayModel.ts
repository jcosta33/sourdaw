import { type TunerPolyStringState } from '../../models/TunerState';

import {
    clampCents,
    clampConfidence,
    classifyNeedleZone,
    formatSignedCents,
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    type NeedleZone,
} from './needleHistoryModel';

export const GUITAR_STRINGS = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'] as const;
export const POLY_RING_STEP = (NEEDLE_FIELD_RADIUS - NEEDLE_HUB_RADIUS) / GUITAR_STRINGS.length;
export const POLY_EMPTY_CENTS = '\u2013';

export type PolyRingGeometry = {
    name: (typeof GUITAR_STRINGS)[number];
    r0: number;
    r1: number;
    labelX: number;
    centsX: number;
    labelY: number;
};

export type PolyStringRow =
    | (PolyRingGeometry & {
          active: true;
          cents: number;
          clampedCents: number;
          centsText: string;
          zone: NeedleZone;
          strokeWidth: number;
      })
    | (PolyRingGeometry & {
          active: false;
          centsText: typeof POLY_EMPTY_CENTS;
      });

export function computePolyStrokeWidth(confidence: number): number {
    return 2 + 5 * clampConfidence(confidence);
}

export function buildPolyRingGeometry(index: number): PolyRingGeometry {
    const name = GUITAR_STRINGS[index];
    if (!name) {
        throw new RangeError(`Invalid poly string index: ${index}`);
    }
    const r1 = NEEDLE_FIELD_RADIUS - index * POLY_RING_STEP;
    const r0 = r1 - POLY_RING_STEP;
    const mid = NEEDLE_CX - (r0 + r1) / 2;
    return {
        name,
        r0,
        r1,
        labelX: mid,
        centsX: 2 * NEEDLE_CX - mid,
        labelY: NEEDLE_CY - 9,
    };
}

function isActiveReading(reading: TunerPolyStringState | undefined): reading is TunerPolyStringState {
    return Boolean(reading && reading.active && Number.isFinite(reading.cents));
}

export function buildPolyStringRows(strings: readonly TunerPolyStringState[]): PolyStringRow[] {
    return GUITAR_STRINGS.map((_name, index) => {
        const geometry = buildPolyRingGeometry(index);
        const reading = strings[index];
        if (!isActiveReading(reading)) {
            return {
                ...geometry,
                active: false,
                centsText: POLY_EMPTY_CENTS,
            };
        }
        return {
            ...geometry,
            active: true,
            cents: reading.cents,
            clampedCents: clampCents(reading.cents),
            centsText: formatSignedCents(reading.cents),
            zone: classifyNeedleZone(reading.cents),
            strokeWidth: computePolyStrokeWidth(reading.confidence),
        };
    });
}

export function hasActivePolyString(strings: readonly TunerPolyStringState[]): boolean {
    for (let index = 0; index < GUITAR_STRINGS.length; index += 1) {
        if (isActiveReading(strings[index])) {
            return true;
        }
    }
    return false;
}
