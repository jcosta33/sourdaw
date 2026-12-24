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
