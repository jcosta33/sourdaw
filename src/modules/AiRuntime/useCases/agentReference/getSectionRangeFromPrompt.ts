type SectionRange = {
    endBeat: number;
    endIndex: number;
    startBeat: number;
    startIndex: number;
};

/** The one "from beat N to beat M" range a section request states outside quoted labels, or null. */
export function getSectionRangeFromPrompt(promptText: string): SectionRange | null {
    const withoutQuotedLabels = promptText.replaceAll(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu, (quotedLabel) =>
        ' '.repeat(quotedLabel.length)
    );
    const matches = [
        ...withoutQuotedLabels.matchAll(
            /\bfrom\s+beat\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s+(?:to|through)\s+beat\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))\b/giu
        ),
    ];
    const match = matches.at(0);
    if (!match || matches.length !== 1) {
        return null;
    }
    const startBeat = Number(match[1]);
    const endBeat = Number(match[2]);
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat <= startBeat) {
        return null;
    }
    return {
        startBeat,
        endBeat,
        startIndex: match.index,
        endIndex: match.index + match[0].length,
    };
}
