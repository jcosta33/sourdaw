import { type ProjectContext } from '../../../models/ProjectContext';

import { findMaskedSpans } from './findMaskedSpans';
import { isReference } from './isReference';
import { kindNounFitsNamedObject } from './kindNounFitsNamedObject';
import { type ClauseToken, type ClauseWord, type LevelClause, type ReadSpan } from './levelClauseTypes';
import { namesReferencedTrack } from './namesReferencedTrack';
import { readWords } from './readWords';
import { withSingularForm } from './withSingularForm';

/** A masked span as one whole reference, or as the words it is written in when it is no reference. */
function readSpan(clause: LevelClause, span: ReadSpan, context: ProjectContext): ClauseToken[] {
    if (isReference(clause, span, context)) {
        return [{ kind: 'reference', ...span }];
    }
    return readWords(clause.text.slice(span.start, span.end), true);
}

function isPartOfReference(input: {
    clause: LevelClause;
    context: ProjectContext;
    index: number;
    token: ClauseWord;
    tokens: readonly ClauseToken[];
}): boolean {
    const { clause, context, index, token, tokens } = input;
    if (tokens[index - 1]?.kind === 'reference' && namesReferencedTrack(token)) {
        return true;
    }
    const next = tokens[index + 1];
    if (next?.kind !== 'reference' || token.inName) {
        return false;
    }
    const referenceText = clause.text.slice(next.start, next.end);
    return withSingularForm(token.word).some((form) => kindNounFitsNamedObject(form, referenceText, context));
}

/** The words and whole references of `clause.masked[from, to)`, in order, each as written. */
function readSpanTokens(clause: LevelClause, from: number, to: number, context: ProjectContext): ClauseToken[] {
    const { masked } = clause;
    const tokens: ClauseToken[] = [];
    let cursor = from;
    for (const span of findMaskedSpans(clause, from, to)) {
        tokens.push(...readWords(masked.slice(cursor, span.start), false));
        tokens.push(...readSpan(clause, span, context));
        cursor = span.end;
    }
    tokens.push(...readWords(masked.slice(cursor, to), false));
    return tokens;
}

/**
 * The words and whole references of `clause.masked[from, to)`, in order, a kind or mix noun right after a
 * reference ("the Vocals track", "the Drums mix") and a kind noun right before one that fits an object
 * it names ("the track Drums", "channel Drums", "the bus Reverb" for a bus) read as part of it, since
 * each names that same object. A kind noun that fits nothing the reference names ("the bus Drums" for an
 * audio track) is a word of its own.
 */
export function readTokens(clause: LevelClause, from: number, to: number, context: ProjectContext): ClauseToken[] {
    const tokens = readSpanTokens(clause, from, to, context);
    return tokens.filter(
        (token, index) => token.kind === 'reference' || !isPartOfReference({ clause, context, index, token, tokens })
    );
}
