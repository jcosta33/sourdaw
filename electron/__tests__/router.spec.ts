/**
 * The command router (REQ-004).
 *
 * Everything here is driven through the handler `ipcMain.handle` would have
 * received, not through a re-implementation of it: a router that is correct in
 * a helper while registering the wrong channel, or registering nothing, is the
 * failure worth catching.
 */
import { describe, expect, it, vi } from 'vitest';

import { addonMethodName, commandChannel, DENIED_COMMANDS, EXPOSED_COMMANDS } from '../commands.js';
import { createHostedPluginDocument } from '../hostedPluginDocument.js';
import { createPluginCommandAdmission } from '../pluginCommandAdmission.js';
import {
    registerCommandRouter,
    senderFrameUrl,
    toNativeArguments,
    type CommandSettlement,
    type CommandStream,
    type IpcMainLike,
    type SenderFrameCarrier,
} from '../router.js';

import type { NativeHost } from '../native.js';

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const collectingIpc = (): { ipcMain: IpcMainLike; handlers: Map<string, Handler> } => {
    const handlers = new Map<string, Handler>();
    return { ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) }, handlers };
};

const nullStream = (): CommandStream => ({
    emit: () => undefined,
    failure: () => undefined,
    close: () => undefined,
});

type SetupInput = {
    readonly host?: NativeHost | undefined;
    readonly commands?: readonly string[];
    readonly createStream?: (streamId: string) => CommandStream;
    readonly acceptsCommand?: (command: string) => boolean;
    readonly observeSettlement?: (command: string, settlement: CommandSettlement) => void;
};

const setup = ({
    host,
    commands = ['load_plugin'],
    createStream = nullStream,
    acceptsCommand,
    observeSettlement,
}: SetupInput) => {
    const { ipcMain, handlers } = collectingIpc();
    registerCommandRouter({
        ipcMain,
        native: () => host,
        isTrustedFrameUrl: (url) => url === APP_FRAME.senderFrame?.url,
        createStream,
        commands,
        acceptsCommand,
        observeSettlement,
        captureHostedDocument: () => ({
            windowId: 'test-window',
            documentId: 'test-document',
            isCurrent: () => true,
        }),
    });
    return handlers;
};

// Dictation is routed by `voiceDictation.ts`, never by the generic command
// router under test, so these stubs reject: reaching one from a router test
// means the routing boundary moved.
const refuseDictation = (name: string) => () => {
    throw new Error(`Unexpected dictation call from the command router: ${name}`);
};

// Minting a file grant is the dialog handlers' job, for the same reason: the
// router has no channel for it and must never reach one.
// Declared without parameters, like the dictation stubs: `NativeHost` also
// carries a `Record<string, NativeCommand>` index signature, and a stub that
// names its own argument types satisfies the member but not the index.
const refuseGrant = () => {
    throw new Error('Unexpected grant call from the command router: grantPath');
};

const hostWith = (methods: Record<string, (...args: readonly unknown[]) => unknown>): NativeHost => ({
    shutdown: () => undefined,
    beginRendererSession: refuseDictation('beginRendererSession'),
    startDictation: refuseDictation('startDictation'),
    stopDictation: refuseDictation('stopDictation'),
    cancelDictation: refuseDictation('cancelDictation'),
    grantPath: refuseGrant,
    grantPluginFolder: () => {
        throw new Error('Unexpected grant call from the command router: grantPluginFolder');
    },
    ...methods,
});

describe('the registered channel table', () => {
    it.each([
        'collab_apply_change',
        'collab_create_project',
        'collab_get_document_state',
        'collab_load_bundle',
        'collab_merge_bundle',
        'collab_save_bundle',
    ])('registers no channel or native lookup for private command %s', (command) => {
        const { ipcMain, handlers } = collectingIpc();
        const implementation = vi.fn();
        const host = hostWith({ [addonMethodName(command)]: implementation });
        const native = vi.fn(() => host);

        registerCommandRouter({
            ipcMain,
            native,
            isTrustedFrameUrl: () => true,
            createStream: nullStream,
        });

        expect(handlers.has(commandChannel(command))).toBe(false);
        expect(native).not.toHaveBeenCalled();
        expect(implementation).not.toHaveBeenCalled();
    });

    it('registers one channel per exposed command and none for a denied one', () => {
        const { ipcMain, handlers } = collectingIpc();

        registerCommandRouter({
            ipcMain,
            native: () => undefined,
            isTrustedFrameUrl: () => true,
            createStream: nullStream,
        });

        expect(handlers.size).toBe(EXPOSED_COMMANDS.length);
        for (const command of EXPOSED_COMMANDS) {
            expect(handlers.has(commandChannel(command))).toBe(true);
        }
        for (const command of DENIED_COMMANDS) {
            expect(handlers.has(commandChannel(command))).toBe(false);
        }
    });
});

describe('the sender-origin gate', () => {
    it('refuses a foreign frame before it reaches the addon', () => {
        // Thrown synchronously, outside the async body: `ipcMain.handle` turns a
        // synchronous throw into a rejection on the renderer side, and refusing
        // before the handler's first `await` means nothing runs in between.
        const loadPlugin = vi.fn();
        const handlers = setup({ host: hostWith({ loadPlugin }) });
        const handler = handlers.get(commandChannel('load_plugin'));

        expect(() => handler?.(FOREIGN_FRAME, [])).toThrow(/not the application/u);
        expect(loadPlugin).not.toHaveBeenCalled();
    });

    it('reads a destroyed frame as no URL rather than throwing out of the getter', () => {
        expect(
            senderFrameUrl({
                get senderFrame(): { url: string } {
                    throw new Error('frame destroyed');
                },
            })
        ).toBeUndefined();
        expect(senderFrameUrl({ senderFrame: null })).toBeUndefined();
    });
});

describe('hosted restore sender admission', () => {
    it('keeps an in-flight binary restore bound to its sending document across navigation', async () => {
        const frame = (frameToken: string) => ({ url: 'app://sourdaw/index.html', processId: 77, frameToken });
        const outgoingFrame = frame('one');
        const incomingFrame = frame('three');
        const sender = { mainFrame: outgoingFrame };
        const window = { id: 13, isDestroyed: () => false, webContents: sender };
        const previousSender = { mainFrame: incomingFrame };
        const previousWindow = { id: 11, isDestroyed: () => false, webContents: previousSender };
        const original = { sender, senderFrame: outgoingFrame };
        const successor = { sender, senderFrame: incomingFrame };
        const replacedWindow = { sender: previousSender, senderFrame: incomingFrame };

        const held = Promise.withResolvers<string>();
        const setPluginStateBytes = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValue('restored');
        const { ipcMain, handlers } = collectingIpc();
        const publish = vi.fn(() => true);
        const document = createHostedPluginDocument(publish);
        document.beginWindow(previousWindow);
        document.commitDocument(previousWindow);
        document.beginWindow(window);
        document.commitDocument(window);
        registerCommandRouter({
            captureHostedDocument: document.capture,
            ipcMain,
            native: () => hostWith({ setPluginStateBytes }),
            isTrustedFrameUrl: (url) => url === APP_FRAME.senderFrame?.url,
            createStream: nullStream,
        });
        const restore = handlers.get(commandChannel('set_plugin_state_bytes'));
        expect(restore).toBeDefined();
        const bytes = new Uint8Array([1, 2, 3]);
        const payload = ['instance', bytes];
        const oldResult = restore?.(original, payload);

        sender.mainFrame = frame('two');
        document.commitDocument(window);
        sender.mainFrame = incomingFrame;
        document.commitDocument(window);
        document.commitDocument(window);
        document.endWindow(previousWindow);
        const oldRejected = expect(oldResult).rejects.toThrow(/hosted plugin document/u);
        held.resolve('outgoing restore');
        await oldRejected;
        await expect(restore?.(original, payload)).rejects.toThrow(/hosted plugin document/u);
        await expect(restore?.(replacedWindow, payload)).rejects.toThrow(/hosted plugin document/u);
        await expect(restore?.(successor, payload)).resolves.toBe('restored');
        await expect(restore?.(successor, payload)).resolves.toBe('restored');

        expect(setPluginStateBytes.mock.calls).toEqual([
            ['13', '77:one', 'instance', Buffer.from(bytes)],
            ['13', '77:three', 'instance', Buffer.from(bytes)],
            ['13', '77:three', 'instance', Buffer.from(bytes)],
        ]);
        expect(publish.mock.calls).toEqual([
            ['11', null],
            ['11', '77:three'],
            ['13', null],
            ['13', '77:one'],
            ['13', '77:two'],
            ['13', '77:three'],
        ]);
    });
});

describe('argument forwarding', () => {
    it('forwards the positional arguments to the addon method unchanged', async () => {
        const loadPlugin = vi.fn(() => 'loaded');
        const handlers = setup({ host: hostWith({ loadPlugin }) });

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, ['id', 'instance'])).resolves.toBe(
            'loaded'
        );
        expect(loadPlugin).toHaveBeenCalledWith('test-window', 'test-document', 'id', 'instance');
    });

    it('refuses arguments that are not a positional array', async () => {
        const handlers = setup({ host: hostWith({ loadPlugin: vi.fn() }) });
        const handler = handlers.get(commandChannel('load_plugin'));

        await expect(handler?.(APP_FRAME, { pluginId: 'id' })).rejects.toThrow(/positional array/u);
        await expect(handler?.(APP_FRAME, 'id')).rejects.toThrow(/positional array/u);
    });

    it('hands a typed array to the addon as a Buffer, over the same memory', () => {
        // napi-rs's `Buffer` parameter rejects a plain `Uint8Array`, and
        // structured clone delivers one in every direction — so without this
        // every byte-taking command fails at the addon boundary.
        const bytes = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
        const [path, forwarded] = toNativeArguments(['/tmp/x.wav', bytes]);

        expect(path).toBe('/tmp/x.wav');
        expect(Buffer.isBuffer(forwarded)).toBe(true);
        expect(forwarded).toEqual(Buffer.from([2, 3]));
    });

    it('leaves everything that is not bytes alone', () => {
        expect(toNativeArguments(['a', 1, true, null, { nested: [1] }])).toEqual(['a', 1, true, null, { nested: [1] }]);
    });
});

describe('plugin command admission during quit', () => {
    it('refuses a runtime command once quit has closed admission, before the addon runs', async () => {
        const loadPlugin = vi.fn(() => 'loaded');
        const admission = createPluginCommandAdmission();
        const handlers = setup({
            host: hostWith({ loadPlugin }),
            acceptsCommand: admission.acceptsCommand,
        });

        admission.refusePluginCommands();

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, ['id', 'instance'])).rejects.toThrow(
            /shutting down/u
        );
        expect(loadPlugin).not.toHaveBeenCalled();
    });

    it('still routes non-runtime commands after admission closes', async () => {
        const listMidiInputs = vi.fn(() => []);
        const admission = createPluginCommandAdmission();
        const handlers = setup({
            host: hostWith({ listMidiInputs }),
            commands: ['list_midi_inputs'],
            acceptsCommand: admission.acceptsCommand,
        });

        admission.refusePluginCommands();

        await expect(handlers.get(commandChannel('list_midi_inputs'))?.(APP_FRAME, [])).resolves.toEqual([]);
        expect(listMidiInputs).toHaveBeenCalledTimes(1);
    });
});

describe('the native host being absent', () => {
    it('refuses rather than answering with undefined', async () => {
        const handlers = setup({ host: undefined });

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, [])).rejects.toThrow(
            /native host is not available/u
        );
    });

    it('names the method an addon build is missing', async () => {
        const handlers = setup({ host: hostWith({}) });

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, [])).rejects.toThrow(
            /does not implement loadPlugin/u
        );
    });
});

describe('streaming commands', () => {
    const streamingSetup = (stream: CommandStream, implementation: (...args: readonly unknown[]) => unknown) =>
        setup({
            host: hostWith({ providerGatewayRequest: implementation }),
            commands: ['provider_gateway_request'],
            createStream: () => stream,
        });

    it('appends the stream emitter as the final argument', async () => {
        const stream = nullStream();
        const request = vi.fn(() => 'done');
        const handlers = streamingSetup(stream, request);

        await handlers.get(commandChannel('provider_gateway_request'))?.(APP_FRAME, ['req-1', 'adapter'], 's0');

        expect(request).toHaveBeenCalledWith('req-1', 'adapter', stream.emit);
    });

    it('fails the request when the stream overflowed, rather than answering short', async () => {
        // The whole reason the stream is bounded: a response body missing a
        // chunk decodes as if it were complete, so the caller has to be told
        // the request failed.
        const stream: CommandStream = { ...nullStream(), failure: () => 'the response stream overflowed' };
        const handlers = streamingSetup(stream, () => 'done');

        await expect(
            handlers.get(commandChannel('provider_gateway_request'))?.(APP_FRAME, ['req-1'], 's0')
        ).rejects.toThrow(/the response stream overflowed/u);
    });

    it('closes the stream on both the success and the failure path', async () => {
        const close = vi.fn();
        const stream: CommandStream = { ...nullStream(), close };
        const handlers = streamingSetup(stream, () => {
            throw new Error('gateway refused');
        });

        await expect(
            handlers.get(commandChannel('provider_gateway_request'))?.(APP_FRAME, ['req-1'], 's0')
        ).rejects.toThrow(/gateway refused/u);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('refuses a stream id that is not a string', async () => {
        const handlers = streamingSetup(nullStream(), () => 'done');

        await expect(handlers.get(commandChannel('provider_gateway_request'))?.(APP_FRAME, [], 7)).rejects.toThrow(
            /non-string stream id/u
        );
    });
});

describe('settlement observation', () => {
    it('reports the command name with fulfilled when the addon answers', async () => {
        const observed: [string, CommandSettlement][] = [];
        const handlers = setup({
            host: hostWith({ loadPlugin: () => 'loaded' }),
            observeSettlement: (command, settlement) => observed.push([command, settlement]),
        });

        await handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, []);

        expect(observed).toEqual([['load_plugin', 'fulfilled']]);
    });

    it('reports rejected when the addon throws', async () => {
        const observed: [string, CommandSettlement][] = [];
        const handlers = setup({
            host: hostWith({
                loadPlugin: () => {
                    throw new Error('no such plugin');
                },
            }),
            observeSettlement: (command, settlement) => observed.push([command, settlement]),
        });

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, [])).rejects.toThrow(/no such plugin/u);

        expect(observed).toEqual([['load_plugin', 'rejected']]);
    });

    it('reports rejected when there is no native host to route to', async () => {
        const observed: [string, CommandSettlement][] = [];
        const handlers = setup({
            host: undefined,
            observeSettlement: (command, settlement) => observed.push([command, settlement]),
        });

        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, [])).rejects.toThrow(
            /native host is not available/u
        );

        expect(observed).toEqual([['load_plugin', 'rejected']]);
    });

    it('observes nothing for a frame the origin guard refused', async () => {
        const observed: [string, CommandSettlement][] = [];
        const handlers = setup({
            host: hostWith({ loadPlugin: vi.fn() }),
            observeSettlement: (command, settlement) => observed.push([command, settlement]),
        });

        expect(() => handlers.get(commandChannel('load_plugin'))?.(FOREIGN_FRAME, [])).toThrow(/not the application/u);

        expect(observed).toEqual([]);
    });

    it('keeps the command answering when the observation itself throws', async () => {
        const handlers = setup({
            host: hostWith({ loadPlugin: () => 'loaded' }),
            observeSettlement: () => {
                throw new Error('observer defect');
            },
        });

        // Policy observation is never load-bearing for the command: a broken
        // observer must not turn a settled command into a rejected one.
        await expect(handlers.get(commandChannel('load_plugin'))?.(APP_FRAME, [])).resolves.toBe('loaded');
    });
});
