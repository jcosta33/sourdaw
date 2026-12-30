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

function hertz(value: number, finest: number): string {
    if (Math.abs(value) >= 1000) {
        return `${digits(value / 1000, 1, finest + 3)} kHz`;
    }
    if (value === 0) {
        return '0 Hz';
    }
    const printed = Math.abs(value) < 10 ? 2 : 0;
    return `${digits(value, printed, Math.max(printed, finest))} Hz`;
}

function milliseconds(value: number, finest: number): string {
    if (value >= 1000) {
        return `${Number(digits(value / 1000, 1, finest + 3))} s`;
    }
    const printed = value < 10 ? 1 : 0;
    return `${Number(digits(value, printed, Math.max(printed, finest)))} ms`;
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
