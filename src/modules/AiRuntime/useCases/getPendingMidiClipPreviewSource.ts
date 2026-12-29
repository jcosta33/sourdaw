import { type ReadableStore } from '#/infra/store/types';
import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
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

import { approvedProjectRevision } from './approvedProjectRevision';
import { validateAgentRiskApproval } from './validateAgentRiskApproval';

type Preview = {
    confirmationId: string;
    trackId: string;
    clipId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    midiNotes: Array<{ id: string; pitch: number; startBeat: number; duration: number }>;
};

const authorities = [pendingActionConfirmationStore, chatStore, agentRunStore, trackStore, collaborationStore];
const SIMPLE_CLIP_FIELDS = new Set(['id', 'trackId', 'name', 'startBeat', 'endBeat', 'type']);
let cachedInputs: readonly unknown[] = [];
let cachedPreview: Preview | null = null;

function projectPreview(projectId: string): Preview | null {
    for (const confirmation of pendingActionConfirmationStore.value?.confirmations ?? []) {
        if (confirmation.status !== 'proposed' || confirmation.supersededBy !== null) {
            continue;
        }
        const message = chatStore.value?.messages.find(({ id }) => id === confirmation.assistantMessageId);
        const run = agentRunStore.value?.runs.find(({ runId }) => runId === confirmation.runId);
        if (
            message?.role !== 'assistant' ||
            message.agentRunId !== confirmation.runId ||
            message.pendingActionConfirmationId !== confirmation.id ||
            message.pendingActionConfirmationStatus !== 'proposed' ||
            run?.phase !== 'waiting-for-approval'
        ) {
            continue;
        }
        const { commandBatch, agentApproval } = confirmation.approvalSnapshot;
        if (
            commandBatch === undefined ||
            agentApproval === undefined ||
            commandBatch.authority.projectId !== projectId ||
            agentApproval.sourceRevision !== commandBatch.authority.baseRevision ||
            confirmation.projectRevision !== agentApproval.sourceRevision ||
            !approvedProjectRevision.matchesLive(agentApproval.sourceRevision)
        ) {
            continue;
        }
        const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
        if (parsed.status !== 'valid') {
            continue;
        }
        const { envelope } = parsed;
        const [clip, phrase] = envelope.commands;
        if (
            envelope.runId !== run.runId ||
            envelope.commands.length !== 2 ||
            !run.batches.some((batch) => batch.batchId === envelope.batchId && batch.status === 'waiting-for-approval') ||
            clip?.operation !== 'addClip' ||
            phrase?.operation !== 'addNotes' ||
            !phrase.dependencyIds.includes(clip.commandId)
        ) {
            continue;
        }
        const { id, trackId, name, startBeat, endBeat } = clip.arguments;
        if (
            Object.keys(clip.arguments).some((key) => !SIMPLE_CLIP_FIELDS.has(key)) ||
            (clip.arguments.type !== undefined && clip.arguments.type !== 'midi') ||
            typeof id !== 'string' ||
            typeof trackId !== 'string' ||
            typeof name !== 'string' ||
            name.trim().length === 0 ||
            typeof startBeat !== 'number' ||
            typeof endBeat !== 'number' ||
            endBeat <= startBeat ||
            phrase.arguments.clipId !== id ||
            !Array.isArray(phrase.arguments.notes)
        ) {
            continue;
        }
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        if (
            track?.kind !== 'midi' ||
            !getTrackEligibility(track.kind).acceptsClipAdd ||
            track.frozen ||
            track.clips.some((candidate) => candidate.id === id)
        ) {
            continue;
        }
        const validation = validateAgentRiskApproval({
            approval: agentApproval,
            commandBatch,
            confirmationId: confirmation.id,
            currentRevision: agentApproval.sourceRevision,
        });
        if (validation.status !== 'valid') {
            continue;
        }
        const midiNotes: Preview['midiNotes'] = [];
        for (const [index, note] of phrase.arguments.notes.entries()) {
            if (
                typeof note !== 'object' ||
                note === null ||
                !('pitch' in note) ||
                typeof note.pitch !== 'number' ||
                !('startBeat' in note) ||
                typeof note.startBeat !== 'number' ||
                !('duration' in note) ||
                typeof note.duration !== 'number'
            ) {
                return null;
            }
            midiNotes.push({ id: String(index), pitch: note.pitch, startBeat: note.startBeat, duration: note.duration });
        }
        return { confirmationId: confirmation.id, trackId, clipId: id, name, startBeat, endBeat, midiNotes };
    }
    return null;
}

function getSnapshot(): Preview | null {
    const projectId = captureProjectIdentity();
    const inputs = [...authorities.map((store) => store.value), projectId, captureProjectRevision()];
    if (inputs.length !== cachedInputs.length || inputs.some((value, index) => value !== cachedInputs[index])) {
        const preview = projectPreview(projectId);
        cachedInputs = inputs;
        cachedPreview = preview;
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

/** A disposable read projection of the exact live Chat proposal, never an executable batch. */
export function getPendingMidiClipPreviewSource(): ReadableStore<Preview> {
    return source;
}
