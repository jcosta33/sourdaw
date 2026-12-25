/**
 * What a knob prints under its name, rounded, and what it says to a screen reader, where the print rounds a
 * step away.
 */
import { signed } from './macroTargetValue';

/**
 * One decimal at most. A knob's Shift step is a tenth of its step, which in percent and on Detune is 0.1 of
 * the spoken unit. Rounding also drops the noise of binary fractions.
 */
const exact = (value: number): number => Number(value.toFixed(1));

export const formatPercent = (value: number): string => `${Math.round(value * 100)}%`;
export const speakPercent = (value: number): string => `${exact(value * 100)}%`;

export const formatCents = (value: number): string => `${Math.round(value)} ct`;
export const speakCents = (value: number): string => `${exact(value)} ct`;

/** A frequency in Hz, in kHz from a thousand up. */
export function formatHertz(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)} kHz` : `${Math.round(value)} Hz`;
}
export const speakHertz = (value: number): string => `${exact(value)} Hz`;

export const formatTenth = (value: number): string => value.toFixed(1);
/** For a knob stepped in tenths, whose Shift step is a hundredth. */
export function speakTenth(value: number): string {
    const spoken = Number(value.toFixed(2));
    return spoken === exact(value) ? formatTenth(value) : String(spoken);
}

/** A share that reaches either side of zero, with its sign. */
export function formatSignedPercent(value: number): string {
    const shown = Math.round(value * 100);
    return `${signed(shown, String(shown))}%`;
}
export function speakSignedPercent(value: number): string {
    const shown = exact(value * 100);
    return `${signed(shown, String(shown))}%`;
}

/** An offset either side of zero, with its sign. */
export function formatOffset(value: number, unit: string): string {
    const shown = Math.round(value);
    return `${signed(shown, String(shown))} ${unit}`;
}

export function speakOffset(value: number, unit: string): string {
    // Two decimals: Fine's Shift step is a hundredth of a cent.
    const shown = Number(value.toFixed(2));
    return `${signed(shown, String(shown))} ${unit}`;
}

/** A number to two decimals at most, without the noise of binary fractions. */
const twoDecimals = (value: number): number => Number(value.toFixed(2));

export const formatRatio = (value: number): string => `${formatTenth(value)}×`;
export const speakRatio = (value: number): string => `${twoDecimals(value)}×`;

export const formatDepth = (value: number): string => value.toFixed(2);
export const speakDepth = (value: number): string => String(Number(value.toFixed(3)));

export const formatDensity = (value: number): string => `${Math.round(value)} /s`;
export const speakDensity = (value: number): string => `${exact(value)} /s`;

export const formatMilliseconds = (value: number): string => `${Math.round(value)} ms`;
export const speakMilliseconds = (value: number): string => `${exact(value)} ms`;

/** A length of time in ms: printed in whole ms, and in s from a thousand ms up. */
export function formatDuration(value: number): string {
    return Math.round(value) >= 1000 ? `${(value / 1000).toFixed(2)} s` : formatMilliseconds(value);
}

/** A time held in seconds, printed as a length of time and always said in ms. */
export const formatSeconds = (value: number): string => formatDuration(value * 1000);
export const speakSeconds = (value: number): string => speakMilliseconds(value * 1000);

/** For a time in ms short enough that its tenths are read. */
export const formatFineMilliseconds = (value: number): string => `${exact(value)} ms`;
export const speakFineMilliseconds = (value: number): string => `${twoDecimals(value)} ms`;

/** How far either side, in semitones. */
export const formatSpan = (value: number): string => `±${formatTenth(value)} st`;
export const speakSpan = (value: number): string => `±${speakTenth(value)} st`;

export function formatDecibels(value: number): string {
    const digits = formatTenth(value);
    return `${signed(Number(digits), digits)} dB`;
}

export function speakDecibels(value: number): string {
    const digits = speakTenth(value);
    return `${signed(Number(digits), digits)} dB`;
}

export const formatRate = (value: number): string => `${formatTenth(value)} Hz`;
export const speakRate = (value: number): string => `${speakTenth(value)} Hz`;

/** A level in dB below full scale, whose sign is the number's own. */
export const formatThreshold = (value: number): string => `${exact(value)} dB`;
export const speakThreshold = (value: number): string => `${twoDecimals(value)} dB`;

/** A compression ratio, input to one of output. */
export const formatCompression = (value: number): string => `${twoDecimals(value)}:1`;

/** Stereo width: none at all reads as mono. */
export const formatWidth = (value: number): string => (value < 0.01 ? 'Mono' : formatPercent(value));
export const speakWidth = (value: number): string => (value < 0.01 ? 'Mono' : speakPercent(value));

/** A glide time in seconds: off, in milliseconds, or from a second up in seconds. */
export function formatGlide(seconds: number): string {
    return seconds === 0 ? 'Off' : formatSeconds(seconds);
}
/** The knob's Shift step is a millisecond. */
export function speakGlide(seconds: number): string {
    if (seconds === 0) {
        return 'Off';
    }
    if (Math.round(seconds * 1000) < 1000) {
        return speakMilliseconds(seconds * 1000);
    }
    const spoken = Number(seconds.toFixed(3));
    return spoken === twoDecimals(seconds) ? formatGlide(seconds) : `${spoken} s`;
}

/** A fraction too small to read in whole percent. */
export const formatFinePercent = (value: number): string => `${(value * 100).toFixed(1)}%`;
export const speakFinePercent = (value: number): string => `${twoDecimals(value * 100)}%`;
