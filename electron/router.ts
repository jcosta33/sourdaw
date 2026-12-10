/**
 * The main-process command router (REQ-004).
 *
 * One `ipcMain.handle` per exposed command, and nothing else. A denied command
 * has no channel, so refusing it is not a branch that could be got wrong — the
 * message has nowhere to arrive.
 *
 * The router is deliberately **opaque**: it forwards the renderer's argument
 * array to the addon method and never reads inside it. Payload validation stays
 * exactly where it is today — napi-rs typed deserialization at the addon
 * boundary rejects a malformed payload the same way serde did under Tauri — and
 * a router that re-validated would be a second, drifting definition of every
 * command's arguments.
 *
 * The transport adaptations do not read renderer payload fields:
 *
 * - A `Uint8Array` argument becomes a Node `Buffer`, because napi-rs's `Buffer`
 *   parameter rejects a plain typed array. Structured clone carries bytes as
 *   `Uint8Array` in both directions, so without this every byte-taking command
 *   would fail at the addon boundary with a type error.
 * - A stream id supplied beside the arguments becomes an extra trailing
 *   argument, which is where every streaming command declares its emitter.
 * - Hosted activation and state restore prepend the window and document read
 *   from the sending frame by the main process.
 */
import { addonMethodName, commandChannel, EXPOSED_COMMANDS, HOSTED_DOCUMENT_COMMANDS } from './commands.js';

import type { HostedDocumentAdmission, HostedFrame } from './hostedPluginDocument.js';
import type { NativeHost } from './native.js';

/**
 * The slice of an `IpcMainInvokeEvent` the router reads.
 *
 * `senderFrame` is a getter that **throws** once the frame is gone — a renderer
 * that crashed or navigated between sending and being handled. That is the
 * ordinary case during a crash recovery, not an exceptional one, so it is read
 * defensively; an unhandled throw here would reject a request with a stack
 * trace instead of the origin refusal the caller can act on.
 */
export type SenderFrameCarrier = {
    readonly senderFrame?: ({ readonly url?: string } & Partial<HostedFrame>) | null;
    /**
     * The sending web contents, untyped here so the router stays Electron-free.
     * Only the channels that act on the sender's own window read it.
     */
    readonly sender?: unknown;
};

export type IpcMainLike = {
    handle: (channel: string, listener: (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown) => void;
};

/** The URL of the frame that sent an invoke, or `undefined` when it is gone. */
export const senderFrameUrl = (event: SenderFrameCarrier): string | undefined => {
    try {
        return event.senderFrame?.url;
    } catch {
        return undefined;
    }
};

/**
 * Wrap a handler so it refuses anything that is not the application's own frame.
 *
 * Every channel the shell registers goes through this — commands and the dialog
 * and path helpers alike. A frame reached through a navigation bug, or an
 * embedded document, must not be able to open a native save dialog any more
 * than it can invoke a command; one shared wrapper is what stops that from
 * being a rule that some handlers merely happen to follow.
 *
 * This variant also hands the event to the handler: the window controls
 * resolve the calling window from its sender. `withTrustedSender` delegates
 * here, so the refusal can never drift between the two.
 */
export const withTrustedSenderEvent =
    <Result>(
        name: string,
        isTrustedFrameUrl: (url: string | undefined) => boolean,
        handler: (event: SenderFrameCarrier, ...args: readonly unknown[]) => Result
    ) =>
    (event: SenderFrameCarrier, ...args: readonly unknown[]): Result => {
        if (!isTrustedFrameUrl(senderFrameUrl(event))) {
            throw new Error(`${name} rejected: the sender frame is not the application`);
        }
        return handler(event, ...args);
    };

/** The same guard for a handler that reads only the arguments. */
export const withTrustedSender = <Result>(
    name: string,
    isTrustedFrameUrl: (url: string | undefined) => boolean,
    handler: (...args: readonly unknown[]) => Result
): ((event: SenderFrameCarrier, ...args: readonly unknown[]) => Result) =>
    withTrustedSenderEvent(name, isTrustedFrameUrl, (_event, ...args) => handler(...args));

/**
 * Convert the renderer's arguments into what the addon accepts.
 *
 * Rejects a non-array outright. The preload always sends an array, so anything
 * else came from something that is not the preload, and forwarding it would
 * spread a string into character arguments.
 */
const isPositional = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/**
 * Narrow an IPC payload to the argument list the preload always sends.
 *
 * Shared with the channels that are not routed through the addon, so "not a
 * positional array" is one refusal with one message rather than a check each
 * handler repeats slightly differently.
 */
export const asPositionalArguments = (args: unknown): readonly unknown[] => {
    if (!isPositional(args)) {
        throw new TypeError('Command arguments must be a positional array');
    }
    return args;
};

export const toNativeArguments = (args: unknown): unknown[] =>
    asPositionalArguments(args).map((value) => {
        if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
            return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
        return value;
    });

/**
 * One in-flight command stream, as the router needs it.
 *
 * `emit` is handed to the addon as the command's final argument; `failure` is
 * read after the command settles. An overflow cannot fail the addon call from
 * inside the callback — the Rust side reads the threadsafe function's *queue*
 * status, not what the JS callback returned or threw — so the failure is
 * recorded and turned into a rejection here, which is what the renderer needs
 * in order to treat the response as corrupt rather than short.
 */
export type CommandStream = {
    readonly emit: (payload: unknown) => void;
    readonly failure: () => string | undefined;
    readonly close: () => void;
};

/** How one routed command settled, for shell policy that watches by name. */
export type CommandSettlement = 'fulfilled' | 'rejected';

export type RegisterCommandRouterInput = {
    readonly ipcMain: IpcMainLike;
    /** Resolved lazily: the host is built once the app is ready, after registration. */
    readonly native: () => NativeHost | undefined;
    /** Whether a sender frame's URL is the app itself. */
    readonly isTrustedFrameUrl: (url: string | undefined) => boolean;
    /** Build the bounded stream a streaming command emits into. */
    readonly createStream: (streamId: string) => CommandStream;
    /** Defaults to the full exposed surface; narrowed only by specs. */
    readonly commands?: readonly string[];
    /** Optional admission gate; quit closes plugin runtime commands before shutdown. */
    readonly acceptsCommand?: (command: string) => boolean;
    readonly captureHostedDocument?: (event: SenderFrameCarrier) => HostedDocumentAdmission | undefined;
    /**
     * Optional settlement observation, for main-process policy that follows
     * command lifecycle — the power-save blocker over the native engine is the
     * caller today. Named per command, and deliberately blind: it learns that a
     * command settled, never its arguments or its result, so the router's
     * opacity contract survives intact and no second definition of any
     * command's payload grows beside the addon's.
     */
    readonly observeSettlement?: (command: string, settlement: CommandSettlement) => void;
};

export const registerCommandRouter = ({
    ipcMain,
    native,
    isTrustedFrameUrl,
    createStream,
    commands = EXPOSED_COMMANDS,
    acceptsCommand,
    captureHostedDocument,
    observeSettlement,
}: RegisterCommandRouterInput): void => {
    for (const command of commands) {
        const method = addonMethodName(command);

        // The origin guard runs first, before anything touches the payload: a
        // frame that is not the app has no business reaching a native command,
        // whichever command it named.
        const handler = withTrustedSenderEvent(command, isTrustedFrameUrl, async (event, args, streamId) => {
            // The settlement observation wraps the body rather than living in
            // it: a frame the origin guard refuses never happened as far as
            // shell policy is concerned, and a thrown observation must not be
            // able to turn a settled command into a rejected one.
            const observe = (settlement: CommandSettlement): void => {
                try {
                    observeSettlement?.(command, settlement);
                } catch {
                    // Policy observation is never load-bearing for the command.
                }
            };
            if (acceptsCommand !== undefined && !acceptsCommand(command)) {
                observe('rejected');
                throw new Error(`${command} rejected: the application is shutting down`);
            }
            const host = native();
            if (host === undefined) {
                observe('rejected');
                throw new Error(`${command} rejected: the native host is not available`);
            }
            const implementation = host[method];
            if (typeof implementation !== 'function') {
                observe('rejected');
                throw new TypeError(`The native addon does not implement ${method}`);
            }

            const callArguments = toNativeArguments(args);
            if (HOSTED_DOCUMENT_COMMANDS.has(command)) {
                const admission = captureHostedDocument?.(event);
                try {
                    if (admission === undefined || streamId !== undefined) {
                        throw new Error(`${command} rejected: no current hosted plugin document`);
                    }
                    const result: unknown = await Reflect.apply(implementation, host, [
                        admission.windowId,
                        admission.documentId,
                        ...callArguments,
                    ]);
                    if (!admission.isCurrent()) {
                        throw new Error(`${command} rejected: the hosted plugin document changed`);
                    }
                    observe('fulfilled');
                    return result;
                } catch (error) {
                    observe('rejected');
                    throw error;
                }
            }
            if (streamId === undefined) {
                try {
                    const plain: unknown = await Reflect.apply(implementation, host, callArguments);
                    observe('fulfilled');
                    return plain;
                } catch (error) {
                    observe('rejected');
                    throw error;
                }
            }
            if (typeof streamId !== 'string') {
                observe('rejected');
                throw new TypeError(`${command} was given a non-string stream id`);
            }

            const stream = createStream(streamId);
            callArguments.push(stream.emit);
            try {
                const result: unknown = await Reflect.apply(implementation, host, callArguments);
                const failure = stream.failure();
                if (failure !== undefined) {
                    throw new Error(`${command} failed: ${failure}`);
                }
                observe('fulfilled');
                return result;
            } catch (error) {
                observe('rejected');
                throw error;
            } finally {
                stream.close();
            }
        });

        ipcMain.handle(commandChannel(command), handler);
    }
};
