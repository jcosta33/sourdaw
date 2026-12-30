import { type BacteriaReading } from './bacteriaBandKnobs';

/**
 * A value's digits with `printed` decimals, and more, up to `finest`, only where those would hide a step the
 * knob can take.
 */
function digits(value: number, printed: number, finest: number): string {
    const stepped = Number(value.toFixed(finest));
    let decimals = printed;
    while (decimals < finest && Number(value.toFixed(decimals)) !== stepped) {
        decimals += 1;
    }
    return value.toFixed(decimals);
}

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
function hertz(value: number, finest: number): string {
    if (value === 0) {
        return '0 Hz';
    }
    const printed = Math.abs(Number(value.toFixed(2))) < 10 ? 2 : 0;
    const text = digits(value, printed, Math.max(printed, finest));
    if (Math.abs(Number(text)) >= 1000) {
        return `${digits(Number(text) / 1000, 1, finest + 3)} kHz`;
    }
    return `${text} Hz`;
}

function milliseconds(value: number, finest: number): string {
    const printed = value < 10 ? 1 : 0;
    const amount = Number(digits(value, printed, Math.max(printed, finest)));
    if (amount >= 1000) {
        return `${Number(digits(amount / 1000, 1, finest + 3))} s`;
    }
    return `${amount} ms`;
}

function format(value: number, reading: BacteriaReading, finest: number): string {
    switch (reading) {
        case 'share':
            return `${digits(value * 100, 0, Math.max(0, finest - 2))}%`;
        case 'signed-share':
            return `${signed(digits(value * 100, 0, Math.max(0, finest - 2)))}%`;
        case 'percent':
            return `${digits(value, 0, finest)}%`;
        case 'hertz':
            return hertz(value, finest);
        case 'signed-hertz': {
            const text = hertz(value, finest);
            if (value > 0) {
                return `+${text}`;
            }
            return text.replace('-', '−');
        }
        case 'milliseconds':
            return milliseconds(value, finest);
        case 'per-second':
            return `${digits(value, 0, finest)} /s`;
        case 'semitones':
            return `${signed(digits(value, 1, Math.max(1, finest)))} st`;
        case 'divider':
            return `${digits(value, 0, finest)}×`;
        case 'plain':
            return digits(value, 0, finest);
    }
}

/** The value as printed under its knob. */
export function formatBacteriaReading(value: number, reading: BacteriaReading): string {
    return format(value, reading, 0);
}

/** The value as a screen reader says it. A fine drag moves a tenth of the knob's step. */
export function formatSpokenBacteriaReading(value: number, reading: BacteriaReading, step: number): string {
    return format(value, reading, Math.ceil(-Math.log10(step / 10)));
}
