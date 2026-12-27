/** A failure as a slot shows it: its own words, without the error class `String` puts in front. */
export function failureText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
