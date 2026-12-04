import { type ProjectContext } from '../../models/ProjectContext';

import { resolveAgentReference } from './resolveAgentReference';

/** Whether the text names a track by its literal id or whole name, either grammatical number. */
export function namesTrackByName(text: string, context: ProjectContext): boolean {
    return resolveAgentReference({
        prompt: text,
        assertedId: undefined,
        capability: 'track',
        context,
        naming: 'with-number-forms',
    }).candidates.some((candidate) =>
        candidate.evidence.some((evidence) => evidence === 'literal-id' || evidence === 'exact-name')
    );
}
