import { formatStepDecimals } from '#/components/daw/knobMath';

import { type BacteriaReading } from './bacteriaBandKnobs';

/** The digits with a plus or a minus sign, and neither at zero. */
function signed(text: string): string {
    const amount = Number(text);
    if (amount > 0) {
        return `+${text}`;
    }
    if (amount < 0) {
        return `−${text.slice(1)}`;
    }
    return text.replace('-', '');
}

/** The unit follows the number as printed, so 999.6 Hz is not printed as 1000 Hz. */
function hertz(value: number, fineDecimals: number): string {
    if (value === 0) {
        return '0 Hz';
    }
    const printed = Math.abs(Number(value.toFixed(2))) < 10 ? 2 : 0;
    const text = formatStepDecimals(value, printed, fineDecimals);
    if (Math.abs(Number(text)) >= 1000) {
        const kilohertz = Number(text) / 1000;
        const kilohertzPrinted = Math.abs(kilohertz) < 10 ? 1 : 0;
        return `${formatStepDecimals(kilohertz, kilohertzPrinted, fineDecimals + 3)} kHz`;
    }
    return `${text} Hz`;
}

function milliseconds(value: number, fineDecimals: number): string {
    const printed = value < 10 ? 1 : 0;
    const amount = Number(formatStepDecimals(value, printed, fineDecimals));
    if (amount >= 1000) {
        return `${Number(formatStepDecimals(amount / 1000, 1, fineDecimals + 3))} s`;
    }
    return `${amount} ms`;
}

function signedHertz(value: number, fineDecimals: number): string {
    const text = hertz(value, fineDecimals);
    if (value > 0) {
        return `+${text}`;
    }
    return text.replace('-', '−');
}

type Format = (value: number, fineDecimals: number) => string;

const FORMATS: Readonly<Record<BacteriaReading, Format>> = {
    share: (value, fineDecimals) => `${formatStepDecimals(value * 100, 0, Math.max(0, fineDecimals - 2))}%`,
    'signed-share': (value, fineDecimals) =>
        `${signed(formatStepDecimals(value * 100, 0, Math.max(0, fineDecimals - 2)))}%`,
    percent: (value, fineDecimals) => `${formatStepDecimals(value, 0, fineDecimals)}%`,
    hertz,
    'signed-hertz': signedHertz,
    milliseconds,
    'per-second': (value, fineDecimals) => `${formatStepDecimals(value, 0, fineDecimals)} /s`,
    semitones: (value, fineDecimals) => `${signed(formatStepDecimals(value, 1, Math.max(1, fineDecimals)))} st`,
    divider: (value, fineDecimals) => `${formatStepDecimals(value, 0, fineDecimals)}×`,
    plain: (value, fineDecimals) => formatStepDecimals(value, 0, fineDecimals),
};

export function formatBacteriaKnobReading(value: number, reading: BacteriaReading, fineDecimals: number): string {
    return FORMATS[reading](value, fineDecimals);
}
