import { type readNativeClapAuxReturnStatus } from '#/modules/AudioEngine/stores';
import { captureLiveClapAuxReturnRemoval } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import {
    getClapAuxReturns,
    readClapAuxReturnBusOwnership,
    readCommittedClapAuxReturnRoutes,
} from '../../stores/clapAuxReturnStore';

import { liveClapAuxReturnRemovalAttempts, type LiveRemoval, type SetAction } from './liveClapAuxReturnRemovalAttempts';

const staleProjectReturn = 'The selected CLAP return changed. Open the Bus input again.';

export function prepareLiveClapAuxReturnRemoval(
    route: ClapAuxReturn,
    native: NonNullable<ReturnType<typeof readNativeClapAuxReturnStatus>>
): { reason: string } | { action: SetAction; refusal: () => string | null } {
    const project = captureProjectRootIdentity();
    const document = getCrdtDoc('root');
    const owners = document && readClapAuxReturnBusOwnership(document, route);
    const remove = captureLiveClapAuxReturnRemoval(route, native);
    if (!owners || !remove) {
        return { reason: staleProjectReturn };
    }
    function currentRoot(): boolean {
        return captureProjectRootIdentity() === project;
    }
    function projectRefusal(doc = getCrdtDoc('root')): string | null {
        if (!currentRoot() || !doc || !valuesEqual(readClapAuxReturnBusOwnership(doc, route), owners)) {
            return staleProjectReturn;
        }
        const routes = readCommittedClapAuxReturnRoutes(doc);
        const selected = getClapAuxReturns(routes);
        if (!selected.some((entry) => clapAuxReturnKey(entry) === clapAuxReturnKey(route))) {
            return staleProjectReturn;
        }
        const remaining = Object.fromEntries(Object.entries(routes).filter(([busId]) => busId !== route.busId));
        if (
            !valuesEqual(
                getClapAuxReturns(remaining),
                selected.filter((entry) => entry.busId !== route.busId)
            )
        ) {
            return 'Stop playback to disconnect this Bus input. Removing it selects another saved CLAP return.';
        }
        return null;
    }

    const reason = projectRefusal(document);
    if (reason) {
        return { reason };
    }
    const action: SetAction = { type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } };
    const attempt: LiveRemoval = { remove, currentRoot, projectRefusal, refusal: null };
    liveClapAuxReturnRemovalAttempts.set(action, attempt);
    return { action, refusal: () => attempt.refusal };
}
