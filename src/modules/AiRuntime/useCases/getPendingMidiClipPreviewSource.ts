import { type ReadableStore } from '#/infra/store/types';
import { getTrackEligibility, trackStore } from '#/modules/Arrangement/stores';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { type parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { subscribeToProjectIdentityChanges } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    captureProjectRevision,
    subscribeToActiveRootInstallations,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { agentRunStore } from '../stores/agentRunStore';
import { chatStore } from '../stores/chatStore';
import { pendingActionConfirmationStore } from '../stores/pendingActionConfirmationStore';

import { projectPendingChatConfirmation } from './projectPendingChatConfirmation';
import { PAYLOAD_VALIDATORS } from './validateActionPayload';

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
type Batch = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
type Command = Batch['commands'][number];

function readMidiCommandPair(batch: Batch): { clip: Command; phrase: Command } | null {
    if (batch.commands.length !== 2) {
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

// Envelope arguments are canonical materialized command arguments: addNotes materialization
// assigns note ids and normalizes velocity/probability before the batch is sealed, so the raw
// tool-call validator in PAYLOAD_VALIDATORS rejects them. Read the materialized fields directly.
function readMaterializedPreviewNotes(
    notes: unknown
): Array<{ pitch: number; startBeat: number; duration: number }> | null {
    if (!Array.isArray(notes) || notes.length === 0) {
        return null;
    }
    const previewNotes: Array<{ pitch: number; startBeat: number; duration: number }> = [];
    for (const note of notes) {
        if (
            !isRecord(note) ||
            typeof note.id !== 'string' ||
            note.id.length === 0 ||
            typeof note.pitch !== 'number' ||
            !Number.isInteger(note.pitch) ||
            note.pitch < 0 ||
            note.pitch > 127 ||
            typeof note.startBeat !== 'number' ||
            !Number.isFinite(note.startBeat) ||
            note.startBeat < 0 ||
            typeof note.duration !== 'number' ||
            !Number.isFinite(note.duration) ||
            note.duration <= 0
        ) {
            return null;
        }
        previewNotes.push({ pitch: note.pitch, startBeat: note.startBeat, duration: note.duration });
    }
    return previewNotes;
}

function readMidiPayloads({ clip, phrase }: NonNullable<ReturnType<typeof readMidiCommandPair>>) {
    const { id, ...payload } = clip.arguments;
    const validateClip = PAYLOAD_VALIDATORS.addClip;
    if (typeof id !== 'string' || validateClip === 'unchecked' || !validateClip(payload)) {
        return null;
    }
    const notes = readMaterializedPreviewNotes(phrase.arguments.notes);
    if (notes === null || phrase.arguments.clipId !== id) {
        return null;
    }
    return { id, clip: payload, notes };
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
    const proposal = projectPendingChatConfirmation(confirmation, projectId, (batch) => {
        const pair = readMidiCommandPair(batch);
        if (pair === null) {
            return null;
        }
        const candidate = readMidiPayloads(pair);
        if (candidate === null || !isEligibleMidiTrack(candidate)) {
            return null;
        }
        return candidate;
    });
    if (proposal === null) {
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
