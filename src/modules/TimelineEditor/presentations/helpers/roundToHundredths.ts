/** The precision tempos and beats are shown at; the stored value keeps all of its decimals. */
export function roundToHundredths(value: number): number {
    return Math.round(value * 100) / 100;
}
