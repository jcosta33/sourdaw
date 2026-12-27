export const MAX_SETLIST_ITEM_DURATION_SECONDS = 86_400;

export function isValidSetlistDuration(seconds: number): boolean {
    return Number.isInteger(seconds) && seconds >= 0 && seconds <= MAX_SETLIST_ITEM_DURATION_SECONDS;
}
