import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { attributeTimePhrases } from './attributeTimePhrases';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { withoutCarriedTimelineEditFigures } from './withoutCarriedTimelineEditFigures';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/**
 * The request text a timeline edit's range is read from: its own command clause as the whole-request time-phrase
 * guard reads and attributes it, run on through the last later clause the guard gives that command a time phrase
 * or figure in. A later clause stating no time ("and import the MP3 file", ", thanks") is no part of the range,
 * while one stating a time is the guard's to refuse and is read with the range too. The figures the edit's own
 * values carry are then set aside (`withoutCarriedTimelineEditFigures`).
 */
export function readTimelineEditStatement(
    scopeStart: number,
    prompt: string,
    catalog: GroundingCatalog,
    context: ProjectContext
): string {
    const { masked, phrases, figures } = readRequestTimePhrases(prompt, context);
    const { claims, clauses } = attributeTimePhrases(prompt, masked, [...phrases, ...figures], catalog);
    const own = clauses.findLastIndex((clause) => clause.start <= scopeStart);
    if (own < 0) {
        return withoutCarriedTimelineEditFigures(prompt.slice(scopeStart));
    }
    const last = claims
        .filter((claim) => claim.owner?.clause === own)
        .reduce((latest, claim) => Math.max(latest, claim.clause), own);
    return withoutCarriedTimelineEditFigures(prompt.slice(scopeStart, clauses[last]?.end ?? prompt.length));
}
