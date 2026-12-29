/** The take id a Delete-Time split fragment belongs to; unsplit ids belong to themselves. */
export function splitRootTakeId(takeId: string): string {
    const splitMarker = takeId.indexOf(':time-delete-right:');
    return splitMarker > 0 ? takeId.slice(0, splitMarker) : takeId;
}
