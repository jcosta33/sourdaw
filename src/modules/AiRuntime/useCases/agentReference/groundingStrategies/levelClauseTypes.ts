/** A word, and whether a project name the masking hid wrote it ("Mix" naming a device parameter). */
export type ClauseWord = { kind: 'word'; word: string; inName: boolean };

export type ClauseToken = { kind: 'reference'; start: number; end: number } | ClauseWord;

export type LevelClause = {
    /** The clause with project references masked, character for character with `text`. */
    masked: string;
    text: string;
};

export type ReadSpan = { start: number; end: number };
