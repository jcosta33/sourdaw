export function normalizePromptText(value: string): string {
    return value
        .normalize('NFC')
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}
