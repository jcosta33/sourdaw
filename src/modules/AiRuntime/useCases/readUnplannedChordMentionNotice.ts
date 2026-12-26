import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../models/ProjectContext';

export const UNPLANNED_CHORD_MENTION_NOTICE =
    'Note: the request mentions a chord-like term, and this batch did not add a chord.';

/**
 * Retired chord-mention prose scraper (ADR 0076): returns null without scanning English prompt text.
 */
export function readUnplannedChordMentionNotice(_input: {
    prompt: string;
    actions: readonly AppAction[];
    context: ProjectContext;
}): string | null {
    return null;
}
