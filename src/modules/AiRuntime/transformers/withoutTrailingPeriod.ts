/** A level reason is a sentence; a list joins items with a separator, so its closing period goes. */
export function withoutTrailingPeriod(reason: string): string {
    return reason.endsWith('.') ? reason.slice(0, -1) : reason;
}
