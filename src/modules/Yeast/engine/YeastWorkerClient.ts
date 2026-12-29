/**
 * YeastWorkerClient — dedicated Worker wrapper for the Yeast MIDI rack.
 *
 * Creates a dedicated Worker that hosts MidiRack + all processors away from
 * the audio render thread. Provides an async `processBlock()` that returns transformed
 * MIDI events; caller supplies `requestId` correlation internally.
 *
 * Sends the serializable processor projection to the Worker. The Worker owns
 * the rack and processor instances; this wrapper owns the Worker session and
 * terminal state, while the wire protocol, preview delivery, note-off
 * settlement and request deadlines live in their own engine owners.
 */

import { type YeastPreviewBlock } from '../models/YeastPreviewSnapshot';
import { YEAST_WORKER_MESSAGE_TYPE, YEAST_WORKER_PROTOCOL_VERSION } from '../models/YeastWorkerProtocol';

import { collectYeastWorkerNotesOff } from './yeastWorkerNotesOff';
import { createPendingRequestTable } from './yeastWorkerPendingRequests';
import { createYeastPreviewDelivery, type YeastPreviewRouteHandle } from './yeastWorkerPreviewDelivery';
import {
    INVALID_ALL_NOTES_OFF_ACK_ERROR,
    parseYeastWorkerReply,
    type YeastCommandAck,
    type YeastWorkerReply,
} from './yeastWorkerReplies';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type { YeastProcessorCommand } from '../models/YeastProcessorCommand';
import type { YeastProcessorProjectionItem } from '../models/YeastProcessorProjection';

/**
 * Upper bound on how long a `processBlock` round-trip may wait for the
 * Worker's `processed` reply before the pending Promise is rejected. Without
 * a bound, a single dropped reply (crashed processor, lost message) leaks an
 * unresolved Promise — and any caller awaiting it — for the lifetime of the
 * page.
 */
// Transport schedules 100 ms ahead and ticks every 10 ms. Reserve one tick
// grain for the remaining scheduler work so Yeast cannot hold the scheduler
// past the current look-ahead window.
const SCHEDULER_LOOKAHEAD_MS = 100;
const SCHEDULER_GRAIN_MS = 10;
export const YEAST_WORKER_DEADLINE_MS = SCHEDULER_LOOKAHEAD_MS - SCHEDULER_GRAIN_MS;
const STARTUP_TIMEOUT_MS = YEAST_WORKER_DEADLINE_MS;
const PROCESS_BLOCK_TIMEOUT_MS = YEAST_WORKER_DEADLINE_MS;
const PROJECTION_ACK_TIMEOUT_MS = YEAST_WORKER_DEADLINE_MS;
const COMMAND_ACK_TIMEOUT_MS = 1000;
const ALL_NOTES_OFF_ACK_TIMEOUT_MS = 1000;

type ProcessRequestMeta = {
    previewEnabled: boolean;
    captureEpoch: number;
    previewRoute: YeastPreviewRouteHandle | undefined;
};

type PendingFailureErrors = {
    process: Error;
    command: Error;
    panic: Error;
    projection: Error;
};

type WorkerProcessedReply = Extract<YeastWorkerReply, { type: 'processed' }>;
type WorkerProcessedErrorReply = Extract<YeastWorkerReply, { type: 'processedError' }>;
type WorkerCommandAckReply = Extract<YeastWorkerReply, { type: 'commandAck' }>;
type WorkerAllNotesOffAckReply = Extract<YeastWorkerReply, { type: 'allNotesOffAck' }>;
type WorkerProjectionAckReply = Extract<YeastWorkerReply, { type: 'projectionAck' }>;
type WorkerProjectionErrorReply = Extract<YeastWorkerReply, { type: 'projectionError' }>;

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

export type YeastWorkerResult = {
    context: BaseAudioContext;
    processBlock: (
        events: readonly MidiEvent[],
        blockStart: number,
        blockEnd: number,
        transport: TransportInfo,
        trackId: string,
        previewEnabled?: boolean,
        rackId?: string,
        routeId?: string,
        captureEpoch?: number,
        preserveInputTrackIds?: boolean
    ) => Promise<MidiEvent[]>;
    sendCommand: (command: YeastProcessorCommand) => Promise<YeastCommandAck>;
    setProjection: (projection: readonly YeastProcessorProjectionItem[]) => Promise<void>;
    allNotesOff: (nowSamples: number) => Promise<void>;
    releasePreview: (
        binding: Readonly<{
            rackId: string;
            routeId: string;
            trackId: string;
            captureEpoch: number;
        }>
    ) => void;
    /**
     * Register a listener for Note Offs a projection change left hanging in the
     * Worker rack. The Worker computes them and posts them back here; without
     * routing them to the live instrument, the note hangs. Returns an
     * unsubscribe function. Multiple listeners are supported.
     */
    onNotesOff: (handler: (notesOff: YeastNotesOffPayload[]) => void) => () => void;
    /** Register a best-effort listener for complete processor preview records. */
    onPreview: (handler: (preview: YeastPreviewBlock) => void) => () => void;
    /** Register for an unrecoverable Worker startup/runtime failure. */
    onTerminalError: (handler: (error: Error) => void) => () => void;
    destroy: () => void;
};

export async function createYeastWorker(
    ctx: BaseAudioContext,
    startupOptions: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<YeastWorkerResult> {
    if (startupOptions.signal?.aborted) {
        throw new Error('YeastWorker startup cancelled');
    }
    const worker = new Worker(new URL('../workers/yeastWorker.ts', import.meta.url), { type: 'module' });

    let nextRequestId = 0;
    let nextCommandId = 0;
    let nextPanicId = 0;
    let nextProjectionId = 0;
    let terminalError: Error | null = null;
    let terminalWasFailure = false;
    let terminated = false;
    let startupResolve: (() => void) | null = null;
    let startupReject: ((error: Error) => void) | null = null;
    let startupTimer: ReturnType<typeof setTimeout> | null = null;
    let latestSample = 0;
    const readTerminalError = (): Error | null => terminalError;

    const processRequests = createPendingRequestTable<MidiEvent[], ProcessRequestMeta>({
        timeoutMs: PROCESS_BLOCK_TIMEOUT_MS,
        timeoutMessage: (requestId) => `YeastWorker.processBlock timed out (requestId ${requestId})`,
    });
    const commandRequests = createPendingRequestTable<YeastCommandAck>({
        timeoutMs: COMMAND_ACK_TIMEOUT_MS,
        timeoutMessage: (commandId) => `YeastWorker command acknowledgement timed out (commandId ${commandId})`,
    });
    const panicRequests = createPendingRequestTable<void>({
        timeoutMs: ALL_NOTES_OFF_ACK_TIMEOUT_MS,
        timeoutMessage: (panicId) => `YeastWorker allNotesOff acknowledgement timed out (panicId ${panicId})`,
    });
    const projectionRequests = createPendingRequestTable<void>({
        timeoutMs: PROJECTION_ACK_TIMEOUT_MS,
        timeoutMessage: (projectionId) =>
            `YeastWorker projection acknowledgement timed out (projectionId ${projectionId})`,
    });

    const notesOffHandlers = new Set<(notesOff: YeastNotesOffPayload[]) => void>();
    const previewHandlers = new Set<(preview: YeastPreviewBlock) => void>();
    const terminalErrorHandlers = new Set<(error: Error) => void>();

    const previewDelivery = createYeastPreviewDelivery({
        onBlock: (preview) => {
            const handlers = [...previewHandlers];
            for (const handler of handlers) {
                try {
                    handler(preview);
                } catch {
                    // A failed/reentrant observer cannot affect this delivery snapshot.
                }
            }
        },
    });

    const dispatchNotesOff = (events: readonly MidiEvent[]): void => {
        const notesOff = collectYeastWorkerNotesOff(events);
        if (notesOff.length === 0) {
            return;
        }
        const handlers = [...notesOffHandlers];
        for (const handler of handlers) {
            try {
                handler(notesOff);
            } catch {
                // A failed/reentrant observer cannot affect this delivery snapshot.
            }
        }
    };

    const closeClient = (input: {
        error: Error;
        notifyTerminalHandlers: boolean;
        pendingErrors?: PendingFailureErrors;
    }): void => {
        if (terminalError) {
            return;
        }

        startupOptions.signal?.removeEventListener('abort', abortStartup);
        terminalError = input.error;
        terminalWasFailure = input.notifyTerminalHandlers;
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;

        if (startupTimer !== null) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        const rejectStartup = startupReject;
        startupResolve = null;
        startupReject = null;

        const pendingErrors = input.pendingErrors ?? {
            process: input.error,
            command: input.error,
            panic: input.error,
            projection: input.error,
        };
        processRequests.rejectAll(pendingErrors.process);
        commandRequests.rejectAll(pendingErrors.command);
        panicRequests.rejectAll(pendingErrors.panic);
        projectionRequests.rejectAll(pendingErrors.projection);
        previewDelivery.clear();
        notesOffHandlers.clear();
        previewHandlers.clear();

        const handlers: Array<(error: Error) => void> = [];
        if (input.notifyTerminalHandlers) {
            handlers.push(...terminalErrorHandlers);
        }
        terminalErrorHandlers.clear();
        rejectStartup?.(input.error);
        if (!terminated) {
            terminated = true;
            worker.terminate();
        }
        for (const handler of handlers) {
            try {
                handler(input.error);
            } catch {
                // A failed observer cannot leave later terminal observers unnotified.
            }
        }
    };

    const abortStartup = (): void => {
        closeClient({ error: new Error('YeastWorker startup cancelled'), notifyTerminalHandlers: false });
    };

    const acknowledgeReady = (): void => {
        const resolveStartup = startupResolve;
        if (!resolveStartup) {
            return;
        }
        if (startupTimer !== null) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        startupResolve = null;
        startupReject = null;
        resolveStartup();
    };

    const handleProcessedReply = (reply: WorkerProcessedReply): void => {
        const entry = processRequests.settle(reply.requestId);
        if (!entry) {
            return;
        }
        entry.resolve(reply.events);
        const meta = entry.meta;
        if (!meta) {
            return;
        }
        if (!meta.previewEnabled || !meta.previewRoute) {
            return;
        }
        previewDelivery.rememberProcessedRequest(meta.previewRoute, reply.requestId, meta.captureEpoch);
    };

    const handleProcessedErrorReply = (reply: WorkerProcessedErrorReply): void => {
        const entry = processRequests.settle(reply.requestId);
        if (!entry) {
            return;
        }
        entry.reject(new Error(reply.error));
    };

    const handleCommandAckReply = (reply: WorkerCommandAckReply): void => {
        const entry = commandRequests.settle(reply.commandId);
        if (!entry) {
            return;
        }
        entry.resolve(reply.ack);
    };

    const handleAllNotesOffAckReply = (reply: WorkerAllNotesOffAckReply): void => {
        const entry = panicRequests.settle(reply.panicId);
        if (!entry) {
            return;
        }
        if (reply.ack.completed) {
            entry.resolve(undefined);
            dispatchNotesOff(reply.ack.events);
            return;
        }
        const error = reply.ack.error;
        if (error !== undefined) {
            entry.reject(new Error(error));
            return;
        }
        entry.reject(new Error(INVALID_ALL_NOTES_OFF_ACK_ERROR));
    };

    const handleProjectionAckReply = (reply: WorkerProjectionAckReply): void => {
        const entry = projectionRequests.settle(reply.projectionId);
        if (!entry) {
            return;
        }
        entry.resolve(undefined);
        dispatchNotesOff(reply.events);
    };

    const handleProjectionErrorReply = (reply: WorkerProjectionErrorReply): void => {
        const entry = projectionRequests.settle(reply.projectionId);
        if (!entry) {
            return;
        }
        entry.reject(new Error(reply.error));
    };

    const routeWorkerReply = (reply: YeastWorkerReply): void => {
        switch (reply.type) {
            case 'ready':
                acknowledgeReady();
                return;
            case 'processed':
                handleProcessedReply(reply);
                return;
            case 'previewPage':
                previewDelivery.submitPage(reply);
                return;
            case 'processedError':
                handleProcessedErrorReply(reply);
                return;
            case 'commandAck':
                handleCommandAckReply(reply);
                return;
            case 'allNotesOffAck':
                handleAllNotesOffAckReply(reply);
                return;
            case 'projectionAck':
                handleProjectionAckReply(reply);
                return;
            case 'projectionError':
                handleProjectionErrorReply(reply);
                return;
        }
    };

    worker.onmessage = (event: MessageEvent): void => {
        const reply = parseYeastWorkerReply(event.data);
        if (!reply) {
            return;
        }
        routeWorkerReply(reply);
    };
    worker.onerror = (event: ErrorEvent): void => {
        event.preventDefault();
        closeClient({
            error: new Error(event.message || 'YeastWorker runtime failed'),
            notifyTerminalHandlers: true,
        });
    };
    worker.onmessageerror = (): void => {
        closeClient({
            error: new Error('YeastWorker message decoding failed'),
            notifyTerminalHandlers: true,
        });
    };

    const processBlock = (
        events: readonly MidiEvent[],
        blockStart: number,
        blockEnd: number,
        transport: TransportInfo,
        trackId: string,
        previewEnabled = false,
        rackId = trackId,
        routeId = trackId,
        captureEpoch = previewEnabled ? 1 : 0,
        preserveInputTrackIds = false
    ): Promise<MidiEvent[]> => {
        if (terminalError) {
            return Promise.reject(terminalError);
        }
        try {
            const previewScope = { rackId, routeId, trackId };
            let previewRoute: YeastPreviewRouteHandle | undefined = undefined;
            if (previewEnabled) {
                previewRoute = previewDelivery.openRoute(previewScope, captureEpoch);
            } else {
                previewDelivery.removeRoute(previewScope);
            }
            const requestId = nextRequestId++;
            latestSample = Math.max(latestSample, blockEnd);
            const request = processRequests.wait(requestId, {
                previewEnabled,
                captureEpoch,
                previewRoute,
            });
            try {
                worker.postMessage({
                    type: YEAST_WORKER_MESSAGE_TYPE.processBlock,
                    requestId,
                    events,
                    blockStart,
                    blockEnd,
                    transport,
                    rackId,
                    routeId,
                    trackId,
                    previewEnabled,
                    captureEpoch,
                    preserveInputTrackIds,
                });
            } catch (error: unknown) {
                processRequests.settle(requestId)?.reject(toError(error));
            }
            return request;
        } catch (error: unknown) {
            return Promise.reject(toError(error));
        }
    };

    const sendCommand = (command: YeastProcessorCommand): Promise<YeastCommandAck> => {
        if (terminalError) {
            return Promise.reject(terminalError);
        }

        const commandId = nextCommandId++;
        const request = commandRequests.wait(commandId);
        try {
            worker.postMessage({ type: YEAST_WORKER_MESSAGE_TYPE.executeCommand, commandId, command });
        } catch (error: unknown) {
            commandRequests.settle(commandId)?.reject(toError(error));
        }
        return request;
    };

    const allNotesOff = (nowSamples: number): Promise<void> => {
        if (terminalError) {
            return Promise.reject(terminalError);
        }

        const panicId = nextPanicId++;
        latestSample = Math.max(latestSample, nowSamples);
        const request = panicRequests.wait(panicId);
        try {
            worker.postMessage({ type: YEAST_WORKER_MESSAGE_TYPE.allNotesOff, panicId, nowSamples });
        } catch (error: unknown) {
            panicRequests.settle(panicId)?.reject(toError(error));
        }
        return request;
    };

    const releasePreview: YeastWorkerResult['releasePreview'] = (binding): void => {
        if (terminalError) {
            return;
        }
        previewDelivery.releaseRoute(binding);
        try {
            worker.postMessage({ type: YEAST_WORKER_MESSAGE_TYPE.releasePreview, ...binding });
        } catch {
            // Preview retirement is best effort and cannot affect scheduler output.
        }
    };

    const setProjection = (projection: readonly YeastProcessorProjectionItem[]): Promise<void> => {
        if (terminalError) {
            return Promise.reject(terminalError);
        }

        const projectionId = nextProjectionId++;
        const request = projectionRequests.wait(projectionId);
        try {
            worker.postMessage({
                type: YEAST_WORKER_MESSAGE_TYPE.setProjection,
                projectionId,
                nowSamples: latestSample,
                processors: projection.map((processor) => ({
                    ...processor,
                    params: Object.assign({}, processor.params),
                })),
            });
        } catch (error: unknown) {
            projectionRequests.settle(projectionId)?.reject(toError(error));
        }
        return request;
    };

    const startup = new Promise<void>((resolve, reject) => {
        const timeoutMs = startupOptions.timeoutMs ?? STARTUP_TIMEOUT_MS;
        startupResolve = resolve;
        startupReject = reject;
        startupTimer = setTimeout(() => {
            closeClient({
                error: new Error(`YeastWorker startup timed out after ${timeoutMs}ms`),
                notifyTerminalHandlers: true,
            });
        }, timeoutMs);
        startupOptions.signal?.addEventListener('abort', abortStartup, { once: true });
        if (startupOptions.signal?.aborted) {
            abortStartup();
            return;
        }
        try {
            worker.postMessage({
                type: YEAST_WORKER_MESSAGE_TYPE.initialize,
                protocolVersion: YEAST_WORKER_PROTOCOL_VERSION,
            });
        } catch (error: unknown) {
            closeClient({ error: toError(error), notifyTerminalHandlers: true });
        }
    });
    await startup;
    const startupFailure = readTerminalError();
    if (startupFailure) {
        throw startupFailure;
    }

    return {
        context: ctx,
        processBlock,
        sendCommand,
        setProjection,
        allNotesOff,
        releasePreview,
        onNotesOff: (handler) => {
            if (terminalError) {
                return () => {};
            }
            notesOffHandlers.add(handler);
            return () => {
                notesOffHandlers.delete(handler);
            };
        },
        onPreview: (handler) => {
            if (terminalError) {
                return () => {};
            }
            previewHandlers.add(handler);
            return () => {
                previewHandlers.delete(handler);
            };
        },
        onTerminalError: (handler) => {
            if (terminalError) {
                if (terminalWasFailure) {
                    handler(terminalError);
                }
                return () => {};
            }
            terminalErrorHandlers.add(handler);
            return () => {
                terminalErrorHandlers.delete(handler);
            };
        },
        destroy: () => {
            closeClient({
                error: new Error('YeastWorker is destroyed'),
                notifyTerminalHandlers: false,
                pendingErrors: {
                    process: new Error('YeastWorker destroyed before processBlock completed'),
                    command: new Error('YeastWorker destroyed before command acknowledgement'),
                    panic: new Error('YeastWorker destroyed before allNotesOff acknowledgement'),
                    projection: new Error('YeastWorker destroyed before projection acknowledgement'),
                },
            });
        },
    };
}
