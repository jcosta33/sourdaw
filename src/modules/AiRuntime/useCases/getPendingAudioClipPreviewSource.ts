import { type ReadableStore } from '#/infra/store/types';
import { trackStore } from '#/modules/Arrangement/stores';
import { readAudioClipDuplicatePreview } from '#/modules/Arrangement/useCases';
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

type Preview = NonNullable<ReturnType<typeof readAudioClipDuplicatePreview>>;

const authorities = [pendingActionConfirmationStore, chatStore, agentRunStore, trackStore, collaborationStore];
let cachedInputs: readonly unknown[] = [];
let cachedPreview: Preview | null = null;

function projectPreview(projectId: string): Preview | null {
    for (const confirmation of pendingActionConfirmationStore.value?.confirmations ?? []) {
        const candidate = projectPendingChatConfirmation(confirmation, projectId, (batch) => {
            if (batch.commands.length !== 1) {
                return null;
            }
            const command = batch.commands[0];
            if (command?.operation !== 'duplicateClipAt') {
                return null;
            }
            const { targetClipId, ...payload } = command.arguments;
            const validate = PAYLOAD_VALIDATORS.duplicateClipAt;
            if (
                typeof targetClipId !== 'string' ||
                targetClipId.trim().length === 0 ||
                validate === 'unchecked' ||
                !validate(payload)
            ) {
                return null;
            }
            return readAudioClipDuplicatePreview({ ...payload, targetClipId });
        });
        if (candidate !== null) {
            return candidate;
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

export function getPendingAudioClipPreviewSource(): ReadableStore<Preview> {
    return source;
}
