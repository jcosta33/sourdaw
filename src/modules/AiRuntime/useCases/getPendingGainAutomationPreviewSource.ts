import { type ReadableStore } from '#/infra/store/types';
import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { getScaledGainAutomationPreview } from '#/modules/Automation/useCases';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { subscribeToProjectIdentityChanges } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    captureProjectRevision,
    subscribeToActiveRootInstallations,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';

import { agentRunStore } from '../stores/agentRunStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';

import { projectPendingChatConfirmation } from './projectPendingChatConfirmation';
import { PAYLOAD_VALIDATORS } from './validateActionPayload';

type Preview = NonNullable<ReturnType<typeof getScaledGainAutomationPreview>> & { confirmationId: string };
const authorities = [
    pendingActionConfirmationStore,
    chatStore,
    agentRunStore,
    trackStore,
    automationStore,
    collaborationStore,
];
let cachedInputs: readonly unknown[] = [];
let cachedPreview: Preview | null = null;

function projectPreview(projectId: string): Preview | null {
    for (const confirmation of pendingActionConfirmationStore.value?.confirmations ?? []) {
        const candidate = projectPendingChatConfirmation(confirmation, projectId, (batch) => {
            const [command] = batch.commands;
            if (batch.commands.length !== 1 || command?.operation !== 'scaleAutomation') {
                return null;
            }
            const validate = PAYLOAD_VALIDATORS.scaleAutomation;
            if (validate === 'unchecked' || !validate(command.arguments)) {
                return null;
            }
            const preview = getScaledGainAutomationPreview(command.arguments.laneId, command.arguments.factor);
            const track = trackStore.value?.tracks.find((row) => row.id === preview?.trackId);
            if (preview === null || track === undefined || track.frozen) {
                return null;
            }
            return preview;
        });
        if (candidate !== null) {
            return { confirmationId: confirmation.id, ...candidate };
        }
    }
    return null;
}

function getSnapshot(): Preview | null {
    const projectId = captureProjectIdentity();
    const inputs = [...authorities.map((store) => store.value), projectId, captureProjectRevision()];
    if (inputs.length !== cachedInputs.length || inputs.some((value, index) => value !== cachedInputs[index])) {
        cachedPreview = projectPreview(projectId);
        cachedInputs = inputs;
    }
    return cachedPreview;
}

function subscribeReact(listener: () => void): () => void {
    const subscriptions = authorities.map((store) => store.subscribeReact(listener));
    subscriptions.push(
        subscribeToCrdtChanges(listener),
        subscribeToActiveRootInstallations(listener),
        subscribeToProjectIdentityChanges(listener)
    );
    return () => {
        for (const unsubscribe of subscriptions) {
            unsubscribe();
        }
    };
}

const source: ReadableStore<Preview> = {
    get value() {
        return getSnapshot();
    },
    getSnapshot,
    subscribeReact,
    subscribe(listener) {
        return subscribeReact(() => listener(getSnapshot()));
    },
};

export function getPendingGainAutomationPreviewSource(): ReadableStore<Preview> {
    return source;
}
