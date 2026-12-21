/** Masking keeps every character in place, so the readers' offsets into the masked text match the prompt's. */
export function assertSameLength(prompt: string, masked: string): void {
    if (prompt.length !== masked.length) {
        throw new Error(`Chord prompt masking changed the prompt length from ${prompt.length} to ${masked.length}`);
    }
}
