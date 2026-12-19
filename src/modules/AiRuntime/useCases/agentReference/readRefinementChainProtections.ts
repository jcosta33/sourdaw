import { type ProjectContext } from '../../models/ProjectContext';
import { type ProposalGroundingBasis } from '../../models/ProposalGroundingBasis';

import { getApplicationProtectedObjects } from './getApplicationProtectedObjects';
import { readExplicitProtections } from './readExplicitProtections';

type SourceTexts = ProposalGroundingBasis['sources'];
type ProtectedObjects = Array<{ id: string; name: string }>;

/** Only the first source is the opening request, which reads the rest of the mix as any request does. */
function readsRestOfMix(index: number): boolean {
    return index === 0;
}

/**
 * How a refinement chain's request texts are read for protections. The refinement's own text and every
 * source after the first are read by the refinement grammar, which consumes a rest-of-mix phrase and
 * protects nothing by it, so they read with `readsRestOfMix` off; a plural pronoun and the selected tracks
 * stay active in all of them.
 */
export const refinementChainProtections = {
    /** The whole objects each source text of a card without a protection record protected. */
    readSourceObjects(sources: SourceTexts, context: ProjectContext): ProtectedObjects[] {
        return sources.map((source, index) =>
            getApplicationProtectedObjects({
                actions: [],
                context,
                prompt: source.text,
                readsRestOfMix: readsRestOfMix(index),
            })
        );
    },

    /** The whole objects the refinement's own text protects. */
    readPromptObjects(context: ProjectContext, prompt: string): ProtectedObjects {
        return getApplicationProtectedObjects({ actions: [], context, prompt, readsRestOfMix: false });
    },

    /** The explicit protections the refinement's own text states. */
    readPromptProtections(prompt: string, context: ProjectContext): ReturnType<typeof readExplicitProtections> {
        return readExplicitProtections(prompt, context, { readsRestOfMix: false });
    },

    /** The operations each source text of a card without a protection record protected. */
    readSourceControls(
        sources: SourceTexts,
        context: ProjectContext
    ): ReturnType<typeof readExplicitProtections>['protectedControls'] {
        return sources.flatMap(
            (source, index) =>
                readExplicitProtections(source.text, context, { readsRestOfMix: readsRestOfMix(index) })
                    .protectedControls
        );
    },
};
