/**
 * How a macro target's numbers are written and read back, from the parameter's one definition. The project
 * keeps raw values; only the text changes unit.
 */
import { FERMENTER_PARAMS } from '../../models/FermenterPatch';

const MINUS = '−';

type TargetUnit = {
    /** What the raw value is multiplied by to get the shown number. */
    scale: number;
    /** What follows the number, its space included. */
    suffix: string;
};

function targetUnit(paramId: string): TargetUnit {
    const param = FERMENTER_PARAMS.find((entry) => entry.id === paramId);
    const unit = param?.unit ?? '';

    if (param?.shownAs === 'percent') {
        return { scale: 100, suffix: '%' };
    }
    if (unit === '' || unit === ':1') {
        return { scale: 1, suffix: unit };
    }
    return { scale: 1, suffix: ` ${unit}` };
}

/** The shown number without the noise that scaling leaves in the last binary places. */
function shownNumber(raw: number, scale: number): number {
    return Number((raw * scale).toPrecision(12));
}

function withMinusSign(text: string): string {
    return text.replace('-', MINUS);
}

/** The digits of a shown number with its sign: "+" above zero, a true minus sign below. */
export function signed(shown: number, digits: string): string {
    const sign = shown > 0 ? '+' : '';
    return withMinusSign(`${sign}${digits}`);
}

function roundedDigits(shown: number, suffix: string): string {
    const size = Math.abs(shown);
    if (size === 0) {
        return '0';
    }
    if (size >= 10 || (suffix === '%' && size >= 1)) {
        return String(Math.round(shown));
    }
    if (suffix === '' && size >= 1) {
        return shown.toFixed(1);
    }
    return String(Number(shown.toPrecision(2)));
}

/** The row's amount: the signed depth, rounded for reading. */
export function formatMacroAmount(paramId: string, depth: number): string {
    const { scale, suffix } = targetUnit(paramId);
    const shown = shownNumber(depth, scale);

    if (suffix === ' Hz' && Math.abs(shown) >= 1000) {
        const kilo = Number((shown / 1000).toFixed(1));
        return `${signed(kilo, String(kilo))} kHz`;
    }
    return `${signed(shown, roundedDigits(shown, suffix))}${suffix}`;
}

/**
 * The depth field: signed like the amount, but to the last digit and never in thousands, so that a number
 * typed over the old one is read in the unit that was shown.
 */
export function formatMacroDepth(paramId: string, depth: number): string {
    const { scale, suffix } = targetUnit(paramId);
    const shown = shownNumber(depth, scale);

    return `${signed(shown, String(shown))}${suffix}`;
}

/** Center, Min and Max: the bare number in the row's unit. */
export function formatMacroValue(paramId: string, raw: number): string {
    return withMinusSign(String(shownNumber(raw, targetUnit(paramId).scale)));
}

/** A typed value back as its raw number, or nothing when it is not a number in this target's unit. */
export function parseMacroValue(paramId: string, text: string): number | null {
    const { scale, suffix } = targetUnit(paramId);
    let typed = text.trim().replace(MINUS, '-').replace(',', '.');
    let thousands = 1;

    if (suffix === ' Hz' && /khz$/iu.test(typed)) {
        typed = typed.slice(0, -3);
        thousands = 1000;
    } else if (suffix !== '' && typed.toLowerCase().endsWith(suffix.trim().toLowerCase())) {
        typed = typed.slice(0, -suffix.trim().length);
    }

    const number = typed.trim() === '' ? Number.NaN : Number(typed);
    if (!Number.isFinite(number)) {
        return null;
    }
    return shownNumber(number * thousands, 1 / scale);
}

/** One shown unit up or down, as a raw number. */
export function stepMacroValue(paramId: string, raw: number, direction: 1 | -1): number {
    const { scale } = targetUnit(paramId);
    return shownNumber(shownNumber(raw, scale) + direction, 1 / scale);
}
