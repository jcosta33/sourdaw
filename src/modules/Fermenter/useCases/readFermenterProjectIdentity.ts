import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { readSettledProjectId } from '#/modules/Project/stores';

/** Stands for every project that has no settled id yet. */
const UNSETTLED_PROJECT_ID = 'unsettled';

/** Which project the root document holds: the installed root, and the id it carries, read at one moment. */
export function readFermenterProjectIdentity(projectMeta: unknown): [string, string] {
    return [captureProjectRootIdentity(), readSettledProjectId(projectMeta) ?? UNSETTLED_PROJECT_ID];
}
