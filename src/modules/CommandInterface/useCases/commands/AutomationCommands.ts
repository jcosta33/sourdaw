import { timelineEditingStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';

import { type AutomationCommandTarget, type CommandContext } from '../../models/CommandContext';
import { executeCommandAction } from '../executeCommandAction';
import { resolveAutomationCommandTarget } from '../resolveAutomationCommandTarget';
import { type CallableCommandEntry } from '../searchCommandRegistry';

function resolveLiveTarget(): AutomationCommandTarget {
    return resolveAutomationCommandTarget({
        tracks: trackStore.value,
        automation: automationStore.value,
        timelineEditing: timelineEditingStore.value,
    });
}

function getUnavailableReason(context?: CommandContext): string | null {
    const target = context?.automationTarget ?? resolveLiveTarget();
    return target.status === 'unavailable' ? target.reason : null;
}

/** Automation commands — scale, invert, thin automation points. */
export const automationCommands: CallableCommandEntry[] = [
    {
        id: 'scale-automation',
        label: 'Scale Automation',
        description: 'Scale automation values by a factor',
        category: 'Automation',
        getInapplicabilityReason: getUnavailableReason,
        action: (onCommitted?: () => void) => {
            const target = resolveLiveTarget();
            if (target.status === 'available') {
                void executeCommandAction(onCommitted, {
                    type: 'scaleAutomation',
                    payload: { laneId: target.laneId, factor: 1.2 },
                });
            }
        },
    },
    {
        id: 'invert-automation',
        label: 'Invert Automation',
        description: 'Invert automation values around the center',
        category: 'Automation',
        getInapplicabilityReason: getUnavailableReason,
        action: (onCommitted?: () => void) => {
            const target = resolveLiveTarget();
            if (target.status === 'available') {
                void executeCommandAction(onCommitted, {
                    type: 'invertAutomation',
                    payload: { laneId: target.laneId },
                });
            }
        },
    },
    {
        id: 'thin-automation',
        label: 'Thin Automation Points',
        description: 'Reduce automation point density while preserving shape',
        category: 'Automation',
        getInapplicabilityReason: getUnavailableReason,
        action: (onCommitted?: () => void) => {
            const target = resolveLiveTarget();
            if (target.status === 'available') {
                void executeCommandAction(onCommitted, {
                    type: 'thinAutomation',
                    payload: { laneId: target.laneId },
                });
            }
        },
    },
];
