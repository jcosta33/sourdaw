import { type readNativeClapAuxReturnStatus } from '#/modules/AudioEngine/stores';
import { captureLiveClapAuxReturnRemoval } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type ClapAuxReturn, type RoutingAppAction } from '../../events/routingAppActions';
import { clapAuxReturnKey } from '../../stores/clapAuxReturnKey';
import {
    getClapAuxReturns,
    readClapAuxReturnBusOwnership,
    readCommittedClapAuxReturnRoutes,
} from '../../stores/clapAuxReturnStore';

type SetAction = Extract<RoutingAppAction, { type: 'setClapAuxReturn' }>;
type AudioRemoval = NonNullable<ReturnType<typeof captureLiveClapAuxReturnRemoval>>;
type Receipt = Extract<Awaited<ReturnType<AudioRemoval>>, { outcome: 'disconnected' }>['receipt'];

type LiveRemoval = {
    remove: AudioRemoval;
    currentRoot: () => boolean;
    projectRefusal: (document?: Readonly<Record<string, unknown>>) => string | null;
    refusal: string | null;
    receipt?: Receipt;
};

const attempts = new WeakMap<SetAction, LiveRemoval>();
const staleProjectReturn = 'The selected CLAP return changed. Open the Bus input again.';

export function readLiveClapAuxReturnRemoval(action: SetAction): LiveRemoval | undefined {
    return attempts.get(action);
}

export function takeLiveClapAuxReturnRemoval(action: SetAction): LiveRemoval | undefined {
    const attempt = attempts.get(action);
    attempts.delete(action);
    return attempt;
}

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
    const currentRoot = () => captureProjectRootIdentity() === project;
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
    attempts.set(action, attempt);
    return { action, refusal: () => attempt.refusal };
}
