import { isCrumbsPersistedParamId } from '../models/CrumbsParameterMap';

/**
 * The engine's name for one project-side Crumbs parameter id, or `null` for an
 * id Crumbs does not address.
 */
export function getCrumbsEngineParameterName({ paramId }: { paramId: string }): string | null {
    return isCrumbsPersistedParamId(paramId) ? paramId : null;
}
