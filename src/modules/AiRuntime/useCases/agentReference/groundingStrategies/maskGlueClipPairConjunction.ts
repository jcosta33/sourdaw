/** Blanks the `and` joining two masked clip references, so a glue pair reads as one clause. */
export function maskGlueClipPairConjunction(text: string): string {
    const maskedReference = String.raw`(?:clip\s+)?(?:clip□*|□+)`;
    const pattern = new RegExp(
        `["'“‘]?${maskedReference}["'”’]?(?:\\s+clips?)?\\s+and\\s+(?=["'“‘]?${maskedReference})`,
        'giu'
    );
    return text.replaceAll(pattern, (pairPrefix) => pairPrefix.replace(/\band\b/iu, '   '));
}
