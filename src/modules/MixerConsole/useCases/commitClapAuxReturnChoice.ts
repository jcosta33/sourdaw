import { readNativeClapAuxReturnStatus } from '#/modules/AudioEngine/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { listClapAuxOutputs, listVst3AuxOutputs } from '#/modules/PluginHost/useCases';
import { clapAuxReturnKey, readClapAuxReturnInstance } from '#/modules/Routing/stores';
import {
    describeClapAuxReturnEndpointRefusal,
    getClapAuxReturn,
    prepareLiveClapAuxReturnRemoval,
    rememberClapAuxReturnWitness,
} from '#/modules/Routing/useCases';
import { isTransportIdle } from '#/modules/Transport/useCases';

import { type listClapAuxReturnChoices } from './listClapAuxReturnChoices';

type Choice = Awaited<ReturnType<typeof listClapAuxReturnChoices>>[number];

export const stoppedClapAuxReturnReason = 'Stop playback to change the Bus input.';

function isVst3SelectionCurrent(
    selection: NonNullable<Choice['selection']>,
    outputs: Awaited<ReturnType<typeof listVst3AuxOutputs>>['outputs']
): boolean {
    const { route, instanceId, layoutWitness, isCurrentProject } = selection;
    return (
        'portName' in route &&
        isCurrentProject() &&
        readClapAuxReturnInstance(route) === instanceId &&
        outputs.some((output) => output.portName === route.portName && output.layoutWitness === layoutWitness)
    );
}

function isClapSelectionCurrent(
    selection: NonNullable<Choice['selection']>,
    outputs: Awaited<ReturnType<typeof listClapAuxOutputs>>['outputs']
): boolean {
    const { route, instanceId, layoutWitness, isCurrentProject } = selection;
    return (
        !('portName' in route) &&
        isCurrentProject() &&
        readClapAuxReturnInstance(route) === instanceId &&
        outputs.some((output) => output.portId === route.portId && output.layoutWitness === layoutWitness)
    );
}

type LiveSelection = {
    route: NonNullable<ReturnType<typeof getClapAuxReturn>>;
    native: NonNullable<ReturnType<typeof readNativeClapAuxReturnStatus>>;
};

async function disconnectDuringPlayback(live: LiveSelection): Promise<string | null> {
    const { busId } = live.route;
    const prepared = prepareLiveClapAuxReturnRemoval(live.route, live.native);
    if ('reason' in prepared) {
        return prepared.reason;
    }
    const publication = { committed: false };
    try {
        await executeUserAppAction(prepared.action, {
            onCommitted: () => {
                publication.committed = true;
            },
        });
    } catch (error) {
        if (readNativeClapAuxReturnStatus(busId)?.disconnectState !== 'reconcile') {
            throw error;
        }
    }
    if (publication.committed || readNativeClapAuxReturnStatus(busId)?.disconnectState === 'reconcile') {
        return null;
    }
    return prepared.refusal() ?? 'The Bus input could not be changed.';
}

export async function commitClapAuxReturnChoice(
    choice: Choice | null,
    busId: string,
    live?: LiveSelection
): Promise<string | null> {
    if (choice === null && live) {
        return disconnectDuringPlayback(live);
    }
    return commitStoppedClapAuxReturnChoice(choice, busId);
}

async function recheckSelectionCurrent(selection: NonNullable<Choice['selection']>): Promise<string | null> {
    const { route, instanceId } = selection;
    if ('portName' in route) {
        const { outputs, reason } = await listVst3AuxOutputs(instanceId);
        if (!isTransportIdle()) {
            return stoppedClapAuxReturnReason;
        }
        if (!isVst3SelectionCurrent(selection, outputs)) {
            return reason ?? 'The selected VST3 output changed. Open the Bus input and select it again.';
        }
        return null;
    }
    const { outputs, reason } = await listClapAuxOutputs(instanceId);
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    if (!isClapSelectionCurrent(selection, outputs)) {
        return reason ?? 'The selected CLAP output changed. Open the Bus input and select it again.';
    }
    return null;
}

async function commitStoppedClapAuxReturnChoice(choice: Choice | null, busId: string): Promise<string | null> {
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    const options = { replaceMissingSingleton: choice !== null };
    const expectedRoute = getClapAuxReturn(busId, options);
    if (!choice) {
        if (expectedRoute) {
            await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute } });
        }
        return null;
    }
    const selection = choice.selection;
    if (!selection || choice.reason) {
        return choice.reason ?? 'The selected CLAP output is unavailable.';
    }
    const staleReason = await recheckSelectionCurrent(selection);
    if (staleReason) {
        return staleReason;
    }
    const { route, instanceId, layoutWitness, name } = selection;
    if (clapAuxReturnKey(getClapAuxReturn(busId, options)) !== clapAuxReturnKey(expectedRoute)) {
        return 'The selected CLAP auxiliary return changed. Open the Bus input again.';
    }
    const invalid = describeClapAuxReturnEndpointRefusal(route);
    if (invalid) {
        return invalid;
    }
    rememberClapAuxReturnWitness(route, { instanceId, layoutWitness, name });
    await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute } });
    return null;
}
