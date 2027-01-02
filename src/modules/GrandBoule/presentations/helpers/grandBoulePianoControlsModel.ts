import { type TemperamentIndex } from '../../models/GrandBouleDeviceState';
import { effectiveMorphPosition } from '../../models/ProjectGrandBouleMorphState';

import {
    PIANO_KEY_COUNT,
    damperLiftFraction,
    formatSignedCents,
    keyTuningOffsetCents,
    railsbackSmoothCents,
    temperamentOffsetCents,
} from './grandBouleStringsModel';

export const TUNING_SVG_WIDTH = 240;
export const TUNING_SVG_HEIGHT = 114;
export const TUNING_ZERO_Y = 65;

const PITCH_CLASS_COUNT = 12;

export function tuningKeyX(key: number): number {
    return 34 + (key - 1) * 2.25;
}

export type TuningCurveDot = {
    key: number;
    cx: number;
    cy: number;
};

export type TuningYLabel = {
    y: number;
    text: string;
};

export type TuningCurveGeometry = {
    gridPath: string;
    axisPath: string;
    stemsPath: string;
    stretchLinePath: string;
    dots: TuningCurveDot[];
    yLabels: TuningYLabel[];
    a4X: number;
};

export function buildTuningCurveGeometry({
    stretchAmount,
    temperament,
}: {
    stretchAmount: number;
    temperament: TemperamentIndex;
}): TuningCurveGeometry {
    const allCents: number[] = [];
    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        allCents.push(keyTuningOffsetCents({ key, stretchAmount, temperament }));
    }

    let step = 20;
    if (Math.max(...allCents) > 50 || Math.min(...allCents) < -24) {
        step = 40;
    }
    const yForCents = (cents: number): number => TUNING_ZERO_Y - (cents * 23) / step;

    let stemsPath = '';
    let stretchLinePath = '';
    const dots: TuningCurveDot[] = [];

    for (let key = 1; key <= PIANO_KEY_COUNT; key += 1) {
        const x = tuningKeyX(key);
        const xStr = x.toFixed(2);
        const cents = allCents[key - 1] ?? 0;
        const y = yForCents(cents);
        const yStr = y.toFixed(2);
        const smoothYStr = yForCents(stretchAmount * railsbackSmoothCents(key)).toFixed(2);
        const cmd = key > 1 ? 'L' : 'M';

        stemsPath += `M${xStr} ${TUNING_ZERO_Y}V${yStr}`;
        stretchLinePath += `${cmd}${xStr} ${smoothYStr}`;
        dots.push({ key, cx: Number(xStr), cy: Number(yStr) });
    }

    return {
        gridPath: `M34 ${yForCents(2 * step)}H232M34 ${yForCents(step)}H232`,
        axisPath: `M34 ${TUNING_ZERO_Y}H232`,
        stemsPath,
        stretchLinePath,
        dots,
        yLabels: [
            { y: yForCents(2 * step) + 4, text: `+${2 * step}` },
            { y: yForCents(step) + 4, text: `+${step}` },
            { y: TUNING_ZERO_Y + 4, text: '0 ct' },
        ],
        a4X: tuningKeyX(49),
    };
}

export function formatTemperamentRange(temperament: TemperamentIndex): string {
    if (temperament === 0) {
        return 'No offsets';
    }
    const offsets: number[] = [];
    for (let key = 1; key <= PITCH_CLASS_COUNT; key += 1) {
        offsets.push(temperamentOffsetCents(temperament, key));
    }
    return `${formatSignedCents(Math.min(...offsets))} to ${formatSignedCents(Math.max(...offsets))} ct`;
}

export function radiationHighBandGain(lidPosition: number, micPosition: number): number {
    const clampedLid = Math.max(0, Math.min(1, lidPosition));
    const micHigh = micPosition === 2 ? 0.64 : 1;
    return (0.3 + 0.7 * clampedLid) * micHigh;
}

export function formatRadiationHighBandDb(lidPosition: number, micPosition: number): string {
    const db = 20 * Math.log10(radiationHighBandGain(lidPosition, micPosition));
    return `${formatSignedCents(db)} dB`;
}

export function formatLayerBalance(value: number): string {
    if (value < -0.05) {
        return `A ${Math.round(-value * 100)}%`;
    }
    if (value > 0.05) {
        return `B ${Math.round(value * 100)}%`;
    }
    return 'Center';
}

export function formatVelocityCurveLabel(velocityCurve: number): string {
    if (velocityCurve < 0.95) {
        return 'Soft';
    }
    if (velocityCurve > 1.05) {
        return 'Hard';
    }
    return 'Linear';
}

export function formatMorphMixReadout(morph: {
    enabled: boolean;
    morphPosition: number;
    layerBalance: number;
}): string {
    let blend = 0;
    if (morph.enabled) {
        blend = effectiveMorphPosition(morph.morphPosition, morph.layerBalance);
    }
    return `${Math.round((1 - blend) * 100)}%, ${Math.round(blend * 100)}%`;
}

export function formatDamperLiftReadout(sustain: number, sustainThreshold: number): string {
    const lifted = damperLiftFraction(sustain, sustainThreshold);
    return `${Math.round(lifted * 100)}% lifted`;
}
