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

/** A time in seconds, shown in ms, and in s from a thousand ms up. */
export function formatSeconds(value: number): string {
    const milliseconds = Math.round(value * 1000);
    return milliseconds >= 1000 ? `${value.toFixed(2)} s` : `${milliseconds} ms`;
}
export const speakSeconds = (value: number): string => `${exact(value * 1000)} ms`;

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
