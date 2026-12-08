import { executeUserAppAction } from '#/modules/Command/useCases';
import { listClapAuxOutputs } from '#/modules/PluginHost/useCases';
import { readClapAuxReturnInstance } from '#/modules/Routing/stores';
import {
    describeClapAuxReturnEndpointRefusal,
    getClapAuxReturn,
    rememberClapAuxReturnWitness,
} from '#/modules/Routing/useCases';
import { isTransportIdle } from '#/modules/Transport/useCases';

import { type listClapAuxReturnChoices } from './listClapAuxReturnChoices';

type Choice = Awaited<ReturnType<typeof listClapAuxReturnChoices>>[number];

export const stoppedClapAuxReturnReason = 'Stop playback to change the Bus input.';

function isSelectionCurrent(
    selection: NonNullable<Choice['selection']>,
    outputs: Awaited<ReturnType<typeof listClapAuxOutputs>>['outputs']
): boolean {
    const { route, instanceId, layoutWitness, isCurrentProject } = selection;
    return (
        isCurrentProject() &&
        readClapAuxReturnInstance(route) === instanceId &&
        outputs.some((output) => output.portId === route.portId && output.layoutWitness === layoutWitness)
    );
}

export async function commitClapAuxReturnChoice(choice: Choice | null, busId: string): Promise<string | null> {
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    const expectedRoute = getClapAuxReturn();
    if (!choice) {
        if (expectedRoute?.busId === busId) {
            await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute } });
        }
        return null;
    }
    const selection = choice.selection;
    if (!selection || choice.reason) {
        return choice.reason ?? 'The selected CLAP output is unavailable.';
    }
    const { route, instanceId, layoutWitness, name } = selection;
    const { outputs, reason } = await listClapAuxOutputs(instanceId);
    if (!isTransportIdle()) {
        return stoppedClapAuxReturnReason;
    }
    if (!isSelectionCurrent(selection, outputs)) {
        return reason ?? 'The selected CLAP output changed. Open the Bus input and select it again.';
    }
    const invalid = describeClapAuxReturnEndpointRefusal(route);
    if (invalid) {
        return invalid;
    }
    rememberClapAuxReturnWitness(route, { instanceId, layoutWitness, name });
    await executeUserAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute } });
    return null;
}
