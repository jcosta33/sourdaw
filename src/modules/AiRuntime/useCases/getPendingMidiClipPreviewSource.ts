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
import { PAYLOAD_VALIDATORS } from './validateActionPayload';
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
let cachedInputs: readonly unknown[] = [];
let cachedPreview: Preview | null = null;

type Confirmation = NonNullable<typeof pendingActionConfirmationStore.value>['confirmations'][number];
type Run = NonNullable<typeof agentRunStore.value>['runs'][number];
type Batch = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
type Command = Batch['commands'][number];

function readAssociatedRun(confirmation: Confirmation): Run | null {
    const message = chatStore.value?.messages.find(({ id }) => id === confirmation.assistantMessageId);
    const run = agentRunStore.value?.runs.find(({ runId }) => runId === confirmation.runId);
    if (
        message?.role !== 'assistant' ||
        message.agentRunId !== confirmation.runId ||
        message.pendingActionConfirmationId !== confirmation.id ||
        message.pendingActionConfirmationStatus !== 'proposed' ||
        run?.phase !== 'waiting-for-approval'
    ) {
        return null;
    }
    return run;
}

function readBoundBatch(confirmation: Confirmation, projectId: string) {
    const { commandBatch, agentApproval } = confirmation.approvalSnapshot;
    if (commandBatch === undefined || agentApproval === undefined) {
        return null;
    }
    if (
        commandBatch.authority.projectId !== projectId ||
        agentApproval.sourceRevision !== commandBatch.authority.baseRevision ||
        confirmation.projectRevision !== agentApproval.sourceRevision ||
        !approvedProjectRevision.matchesLive(agentApproval.sourceRevision)
    ) {
        return null;
    }
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status !== 'valid') {
        return null;
    }
    return { envelope: parsed.envelope, commandBatch, agentApproval };
}

function readMidiCommandPair(batch: Batch, run: Run): { clip: Command; phrase: Command } | null {
    if (
        batch.runId !== run.runId ||
        batch.commands.length !== 2 ||
        !run.batches.some(
            (candidate) => candidate.batchId === batch.batchId && candidate.status === 'waiting-for-approval'
        )
    ) {
        return null;
    }
    const [clip, phrase] = batch.commands;
    if (
        clip?.operation !== 'addClip' ||
        phrase?.operation !== 'addNotes' ||
        !phrase.dependencyIds.includes(clip.commandId)
    ) {
        return null;
    }
    return { clip, phrase };
}

function readMidiPayloads({ clip, phrase }: NonNullable<ReturnType<typeof readMidiCommandPair>>) {
    const { id, ...payload } = clip.arguments;
    const validateClip = PAYLOAD_VALIDATORS.addClip;
    if (typeof id !== 'string' || validateClip === 'unchecked' || !validateClip(payload)) {
        return null;
    }
    const validateNotes = PAYLOAD_VALIDATORS.addNotes;
    const notesPayload = phrase.arguments;
    if (validateNotes === 'unchecked' || !validateNotes(notesPayload) || notesPayload.clipId !== id) {
        return null;
    }
    return { id, clip: payload, notes: notesPayload.notes };
}

function isEligibleMidiTrack(proposal: NonNullable<ReturnType<typeof readMidiPayloads>>): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === proposal.clip.trackId);
    return (
        track?.kind === 'midi' &&
        getTrackEligibility(track.kind).acceptsClipAdd &&
        !track.frozen &&
        !track.clips.some((candidate) => candidate.id === proposal.id)
    );
}

function projectConfirmation(confirmation: Confirmation, projectId: string): Preview | null {
    if (confirmation.status !== 'proposed' || confirmation.supersededBy !== null) {
        return null;
    }
    const run = readAssociatedRun(confirmation);
    if (run === null) {
        return null;
    }
    const batch = readBoundBatch(confirmation, projectId);
    if (batch === null) {
        return null;
    }
    const pair = readMidiCommandPair(batch.envelope, run);
    if (pair === null) {
        return null;
    }
    const proposal = readMidiPayloads(pair);
    if (proposal === null || !isEligibleMidiTrack(proposal)) {
        return null;
    }
    const validation = validateAgentRiskApproval({
        approval: batch.agentApproval,
        commandBatch: batch.commandBatch,
        confirmationId: confirmation.id,
        currentRevision: batch.agentApproval.sourceRevision,
    });
    if (validation.status !== 'valid') {
        return null;
    }
    return {
        confirmationId: confirmation.id,
        trackId: proposal.clip.trackId,
        clipId: proposal.id,
        name: proposal.clip.name,
        startBeat: proposal.clip.startBeat,
        endBeat: proposal.clip.endBeat,
        midiNotes: proposal.notes.map((note, index) => ({
            id: String(index),
            pitch: note.pitch,
            startBeat: note.startBeat,
            duration: note.duration,
        })),
    };
}

function projectPreview(projectId: string): Preview | null {
    for (const confirmation of pendingActionConfirmationStore.value?.confirmations ?? []) {
        const preview = projectConfirmation(confirmation, projectId);
        if (preview !== null) {
            return preview;
        }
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
