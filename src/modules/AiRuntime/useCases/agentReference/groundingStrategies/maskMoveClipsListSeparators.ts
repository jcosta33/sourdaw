const maskedClipReference = String.raw`["'“‘]?(?:clip□*|□+)["'”’]?(?:\s+clips?)?`;
const moveClipsListPattern = new RegExp(
    `(\\bmove\\s+(?:the\\s+)?clips\\s+)(${maskedClipReference}(?:(?:,\\s*and\\s+|\\s+and\\s+|,\\s*)${maskedClipReference})+)(?=\\s+(?:to|into)\\s)`,
    'giu'
);
const listSeparatorPattern = /,\s*and\s+|\s+and\s+|,\s*/giu;

/** Blanks commas and `and` inside a `move clips ... to/into` masked reference list, preserving string length. */
export function maskMoveClipsListSeparators(maskedPrompt: string): string {
    return maskedPrompt.replaceAll(moveClipsListPattern, (_match, prefix: string, clipList: string) => {
        const maskedList = clipList.replaceAll(listSeparatorPattern, (separator) => ' '.repeat(separator.length));
        return `${prefix}${maskedList}`;
    });
}
