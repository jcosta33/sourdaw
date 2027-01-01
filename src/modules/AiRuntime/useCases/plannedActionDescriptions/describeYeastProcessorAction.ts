import { describeAction } from '#/modules/Command/useCases';
import { readYeastDeviceControls } from '#/modules/Project/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';

import { formatContextTrackName } from './formatContextTrackName';

type YeastProcessorAction = Extract<
    AppAction,
    {
        type:
            | 'setYeastProcessorParam'
            | 'setYeastArpPattern'
            | 'setYeastProcessorBypass'
            | 'addYeastProcessor'
            | 'removeYeastProcessor'
            | 'reorderYeastProcessor';
    }
>;

function describeYeastChange(action: YeastProcessorAction): string {
    if (action.type === 'setYeastProcessorBypass') {
        return action.payload.bypassed ? 'Bypass Yeast processor' : 'Re-enable Yeast processor';
    }
    if (action.type === 'reorderYeastProcessor') {
        return `Move Yeast processor to position ${String(action.payload.toIndex + 1)}`;
    }
    if (action.type === 'setYeastArpPattern') {
        const count = action.payload.steps.length;
        return `Set Yeast arp pattern (${String(count)} ${count === 1 ? 'step' : 'steps'})`;
    }
    return describeAction(action);
}

export function describeYeastProcessorAction(action: YeastProcessorAction, context: ProjectContext): string {
    const { deviceId, processorId } = action.payload;
    if (!deviceId) {
        return describeYeastChange(action);
    }
    const owner = context.tracks.flatMap((track) =>
        track.devices.filter((device) => device.id === deviceId).map((device) => ({ track, device }))
    );
    if (owner.length !== 1 || !owner[0]) {
        return `${describeYeastChange(action)} on Yeast rack`;
    }
    const { track, device } = owner[0];
    const trackName = formatContextTrackName(track.id, context) ?? track.name;
    let processorName;
    if (action.type === 'addYeastProcessor') {
        processorName = action.payload.name;
    } else {
        processorName = readYeastDeviceControls(deviceId)?.processors.find(
            (processor) => processor.id === processorId
        )?.name;
    }
    const processor = processorName ? `processor "${processorName}"` : 'processor';
    return `${describeYeastChange(action)} — ${processor}, rack "${device.name ?? device.type}" on track "${trackName}"`;
}
