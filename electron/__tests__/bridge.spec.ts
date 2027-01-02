/**
 * The renderer-side bridge.
 *
 * The preload has no branches, so everything worth pinning is here: that
 * the published surface is exactly the intended bridge surface, that a denied
 * command never reaches IPC at all, that bytes cannot take the JSON path, and
 * that the two fan-in maps unsubscribe rather than leak.
 */
import { describe, expect, it, vi } from 'vitest';

import { createSourdawBridge, type RendererIpc } from '../bridge.js';
import {
    EVENT_CHANNEL,
    PATHS_JOIN_CHANNEL,
    PATHS_SAMPLES_BASE_CHANNEL,
    PLUGIN_FOLDER_ADD_CHANNEL,
    PLUGIN_SCAN_CANCEL_CHANNEL,
    SYSTEM_GPU_MEMORY_BUDGET_CHANNEL,
    SYSTEM_TOTAL_MEMORY_CHANNEL,
    STREAM_CHANNEL,
    DIALOG_MESSAGE_CHANNEL,
    DIALOG_OPEN_CHANNEL,
    DIALOG_SAVE_CHANNEL,
    VOICE_DICTATION_ARM_CHANNEL,
    VOICE_DICTATION_DISARM_CHANNEL,
    VOICE_DICTATION_START_CHANNEL,
    VOICE_DICTATION_STOP_CHANNEL,
    VOICE_DICTATION_TERMINAL_CHANNEL,
    WINDOW_CLOSE_CHANNEL,
    WINDOW_FULL_SCREEN_CHANGED_CHANNEL,
    WINDOW_HIDDEN_CHANGED_CHANNEL,
    WINDOW_IS_FULL_SCREEN_CHANNEL,
    WINDOW_IS_HIDDEN_CHANNEL,
    WINDOW_IS_MAXIMIZED_CHANNEL,
    WINDOW_MAXIMIZED_CHANGED_CHANNEL,
    WINDOW_MINIMIZE_CHANNEL,
    WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
    WINDOW_ZOOM_FACTOR_CHANNEL,
    NATIVE_MENU_ACTION_CHANNEL,
    NATIVE_MENU_PROJECT_STATE_CHANNEL,
    NATIVE_MENU_SAVE_RESULT_CHANNEL,
    RENDERER_SESSION_QUIESCE_CHANNEL,
    RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL,
    RENDERER_SESSION_QUIESCED_CHANNEL,
    RENDERER_SESSION_QUIESCE_STARTED_CHANNEL,
} from '../channels.js';
import { commandChannel, DENIED_COMMANDS } from '../commands.js';

type Fake = {
    readonly ipc: RendererIpc;
    readonly invoke: ReturnType<typeof vi.fn>;
    readonly push: (channel: string, ...args: readonly unknown[]) => void;
    readonly channelListeners: () => Map<string, number>;
};

const fakeIpc = (answer: (channel: string, args: readonly unknown[]) => unknown = () => undefined): Fake => {
    const listeners = new Map<string, ((event: unknown, ...args: readonly unknown[]) => void)[]>();
    const invoke = vi.fn(async (channel: string, ...args: readonly unknown[]) => answer(channel, args));
    return {
        invoke,
        ipc: {
            invoke,
            on: (channel, listener) => {
                const existing = listeners.get(channel) ?? [];
                listeners.set(channel, [...existing, listener]);
            },
        },
        push: (channel, ...args) => {
            for (const listener of listeners.get(channel) ?? []) {
                listener({}, ...args);
            }
        },
        channelListeners: () => {
            const entries = Array.from(listeners);
            return new Map(entries.map(([channel, list]) => [channel, list.length]));
        },
    };
};

describe('the published surface', () => {
    it('exposes exactly the members the renderer is given', () => {
        // Anything extra here is a capability the renderer gains for free, and
        // `contextBridge` publishes whatever it is handed.
        const bridge = createSourdawBridge(fakeIpc().ipc);

        expect(Object.keys(bridge).sort()).toEqual([
            'appUpdate',
            'detachedPanels',
            'diagnosticReport',
            'dialog',
            'display',
            'invoke',
            'invokeBinary',
            'invokeBinaryResponse',
            'listen',
            'nativeMenu',
            'paths',
            'platform',
            'pluginFolders',
            'pluginScan',
            'safeStart',
            'stream',
            'system',
            'voiceDictation',
            'windowControls',
        ]);
        expect(Object.keys(bridge.detachedPanels).sort()).toEqual(['close', 'focus', 'setTitle']);
        expect(Object.keys(bridge.dialog).sort()).toEqual(['message', 'open', 'save']);
        expect(Object.keys(bridge.diagnosticReport).sort()).toEqual(['collect', 'save']);
        expect(Object.keys(bridge.appUpdate).sort()).toEqual(['check', 'openReleasePage']);
        expect(Object.keys(bridge.paths).sort()).toEqual(['join', 'samplesBase']);
        expect(Object.keys(bridge.pluginFolders)).toEqual(['add']);
        expect(Object.keys(bridge.pluginScan ?? {})).toEqual(['cancel']);
        expect(Object.keys(bridge.system)).toEqual(['totalMemoryBytes', 'gpuMemoryBudgetBytes']);
        expect(Object.keys(bridge.display)).toEqual(['setZoomFactor']);
        expect(Object.keys(bridge.windowControls).sort()).toEqual([
            'close',
            'isFullScreen',
            'isHidden',
            'isMaximized',
            'listenFullScreen',
            'listenHidden',
            'listenMaximized',
            'minimize',
            'toggleMaximize',
        ]);
        expect(Object.keys(bridge.nativeMenu).sort()).toEqual([
            'listen',
            'listenSessionQuiesce',
            'listenSessionQuiesceCancel',
            'projectState',
            'saveResult',
            'sessionQuiesceStarted',
            'sessionQuiesced',
        ]);
        expect(Object.keys(bridge.safeStart).sort()).toEqual([
            'beginPluginLoad',
            'beginProjectOpen',
            'dismiss',
            'endPluginLoad',
            'endProjectOpen',
            'getLaunchState',
        ]);
    });

    it('publishes the platform synchronously, so chrome gating needs no round trip', () => {
        expect(createSourdawBridge(fakeIpc().ipc, 'epoch', undefined, 'linux').platform).toBe('linux');
    });

    it('routes display scaling through the preload-owned zoom capability', () => {
        const setZoomFactor = vi.fn();
        const bridge = createSourdawBridge(fakeIpc().ipc, 'epoch', undefined, 'linux', setZoomFactor);

        bridge.display.setZoomFactor(1.25);

        expect(setZoomFactor).toHaveBeenCalledWith(1.25);
    });

    it('tells main the zoom factor, so it can place the native window buttons', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        bridge.display.setZoomFactor(1.5);

        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_ZOOM_FACTOR_CHANNEL, 1.5);
    });

    it('registers one process-wide listener per push channel, not one per subscription', () => {
        // One `ipcRenderer.on` per `listen` call would grow with every hook
        // mount and trip the max-listener warning during ordinary use.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        for (let index = 0; index < 50; index += 1) {
            bridge.listen('midi-message', () => undefined);
        }

        expect(fake.channelListeners()).toEqual(
            new Map([
                [EVENT_CHANNEL, 1],
                [STREAM_CHANNEL, 1],
                [VOICE_DICTATION_TERMINAL_CHANNEL, 1],
                [WINDOW_HIDDEN_CHANGED_CHANNEL, 1],
                [WINDOW_MAXIMIZED_CHANGED_CHANNEL, 1],
                [WINDOW_FULL_SCREEN_CHANGED_CHANNEL, 1],
                [NATIVE_MENU_ACTION_CHANNEL, 1],
                [RENDERER_SESSION_QUIESCE_CHANNEL, 1],
                [RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL, 1],
            ])
        );
    });
});

describe('native menu transport', () => {
    it('forwards exact renderer-owned native menu payloads on their narrow channels', async () => {
        const fake = fakeIpc((channel) => (channel === RENDERER_SESSION_QUIESCE_STARTED_CHANNEL ? true : undefined));
        const bridge = createSourdawBridge(fake.ipc);
        const state = {
            title: 'Song',
            dirty: true,
            durabilityPending: false,
            projectKey: 'project-a',
            revision: 'revision-1',
            recentProjects: [{ key: 'project-a', name: 'Song' }],
        } as const;
        const result = {
            requestId: 7,
            saved: true,
            dirty: false,
            projectKey: 'project-a',
            revision: 'revision-2',
        } as const;

        await bridge.nativeMenu.projectState(state);
        await bridge.nativeMenu.saveResult(result);
        await bridge.nativeMenu.sessionQuiesced({ requestId: 3, outcome: 'success' });
        await bridge.nativeMenu.sessionQuiesceStarted(3);

        expect(fake.invoke).toHaveBeenNthCalledWith(1, NATIVE_MENU_PROJECT_STATE_CHANNEL, state);
        expect(fake.invoke).toHaveBeenNthCalledWith(2, NATIVE_MENU_SAVE_RESULT_CHANNEL, result);
        expect(fake.invoke).toHaveBeenNthCalledWith(3, RENDERER_SESSION_QUIESCED_CHANNEL, {
            requestId: 3,
            outcome: 'success',
        });
        expect(fake.invoke).toHaveBeenNthCalledWith(4, RENDERER_SESSION_QUIESCE_STARTED_CHANNEL, { requestId: 3 });
    });

    it.each([
        [true, true],
        [false, false],
    ])('preserves the exact boolean quiesce-start acknowledgement %s', async (answer, expected) => {
        const bridge = createSourdawBridge(
            fakeIpc((channel) => (channel === RENDERER_SESSION_QUIESCE_STARTED_CHANNEL ? answer : undefined)).ipc
        );

        await expect(bridge.nativeMenu.sessionQuiesceStarted(8)).resolves.toBe(expected);
    });

    it('rejects a non-boolean quiesce-start acknowledgement', async () => {
        const bridge = createSourdawBridge(fakeIpc(() => 'accepted').ipc);

        await expect(bridge.nativeMenu.sessionQuiesceStarted(8)).rejects.toThrow(/invalid acknowledgement/u);
    });

    it('delivers only validated intents from main', () => {
        const fake = fakeIpc();
        const listener = vi.fn();
        createSourdawBridge(fake.ipc).nativeMenu.listen(listener);

        fake.push(NATIVE_MENU_ACTION_CHANNEL, { action: 'edit:undo' });
        fake.push(NATIVE_MENU_ACTION_CHANNEL, { action: 'unknown' });
        fake.push(NATIVE_MENU_ACTION_CHANNEL, 'edit:undo');
        fake.push(NATIVE_MENU_ACTION_CHANNEL, {
            action: 'project:discard',
            projectId: 'legacy-canonical-id',
            revision: 'revision-1',
        });
        fake.push(NATIVE_MENU_ACTION_CHANNEL, {
            action: 'project:discard',
            requestId: 2,
            projectKey: 7,
            revision: 'revision-1',
        });
        fake.push(NATIVE_MENU_ACTION_CHANNEL, {
            action: 'project:discard',
            requestId: 2,
            projectKey: 'project',
            revision: 'revision-1',
        });

        expect(listener).toHaveBeenNthCalledWith(1, { action: 'edit:undo' });
        expect(listener).toHaveBeenNthCalledWith(2, {
            action: 'project:discard',
            requestId: 2,
            projectKey: 'project',
            revision: 'revision-1',
        });
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it('delivers only valid renderer-session quiesce requests from main', () => {
        const fake = fakeIpc();
        const listener = vi.fn();
        createSourdawBridge(fake.ipc).nativeMenu.listenSessionQuiesce(listener);

        fake.push(RENDERER_SESSION_QUIESCE_CHANNEL, 7);
        fake.push(RENDERER_SESSION_QUIESCE_CHANNEL, 1.5);
        fake.push(RENDERER_SESSION_QUIESCE_CHANNEL, 0);
        fake.push(RENDERER_SESSION_QUIESCE_CHANNEL, '7');

        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith(7);
    });

    it('delivers only valid renderer-session cancellation requests from main', () => {
        const fake = fakeIpc();
        const listener = vi.fn();
        createSourdawBridge(fake.ipc).nativeMenu.listenSessionQuiesceCancel(listener);

        fake.push(RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL, 7);
        fake.push(RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL, 0);
        fake.push(RENDERER_SESSION_QUIESCE_CANCEL_CHANNEL, '7');

        expect(listener).toHaveBeenCalledExactlyOnceWith(7);
    });
});

describe('command admission', () => {
    describe.each([
        'collab_apply_change',
        'collab_create_project',
        'collab_get_document_state',
        'collab_load_bundle',
        'collab_merge_bundle',
        'collab_save_bundle',
    ])('private native CRDT command %s', (command) => {
        it('refuses invoke before IPC', async () => {
            const fake = fakeIpc();
            const bridge = createSourdawBridge(fake.ipc);

            await expect(bridge.invoke(command, ['root'])).rejects.toThrow(/Unknown or denied/u);

            expect(fake.invoke).not.toHaveBeenCalled();
        });

        it.each([
            { kind: 'small', bytes: new Uint8Array([1, 2, 3]) },
            { kind: 'empty', bytes: new Uint8Array() },
            { kind: 'subarray', bytes: new Uint8Array([9, 1, 2, 9]).subarray(1, 3) },
        ])('refuses invokeBinary with $kind bytes before IPC', async ({ bytes }) => {
            const fake = fakeIpc();
            const bridge = createSourdawBridge(fake.ipc);

            await expect(bridge.invokeBinary(command, ['root'], bytes)).rejects.toThrow(/Unknown or denied/u);

            expect(fake.invoke).not.toHaveBeenCalled();
        });

        it('refuses invokeBinaryResponse before IPC', async () => {
            const fake = fakeIpc(() => new Uint8Array([1, 2, 3]));
            const bridge = createSourdawBridge(fake.ipc);

            await expect(bridge.invokeBinaryResponse(command, ['root'])).rejects.toThrow(/Unknown or denied/u);

            expect(fake.invoke).not.toHaveBeenCalled();
        });

        it('refuses stream before IPC or delivery', async () => {
            const fake = fakeIpc();
            const bridge = createSourdawBridge(fake.ipc);
            const onMessage = vi.fn();

            await expect(bridge.stream(command, ['root'], onMessage)).rejects.toThrow(/Unknown or denied/u);

            expect(fake.invoke).not.toHaveBeenCalled();
            expect(onMessage).not.toHaveBeenCalled();
        });
    });

    it('sends an exposed command down its own channel, with positional arguments', async () => {
        const fake = fakeIpc(() => 'ok');
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.invoke('load_plugin', ['id', 'instance'])).resolves.toBe('ok');
        expect(fake.invoke).toHaveBeenCalledWith(commandChannel('load_plugin'), ['id', 'instance']);
    });

    it('refuses every denied command before any IPC happens', async () => {
        // "No preload path" is the rule, and a call that reaches the
        // channel and is refused there is still a path.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        for (const command of DENIED_COMMANDS) {
            await expect(bridge.invoke(command)).rejects.toThrow(/Unknown or denied/u);
        }
        await expect(bridge.invoke('rm_rf')).rejects.toThrow(/Unknown or denied/u);
        await expect(bridge.stream('load_whisper_model', [], () => undefined)).rejects.toThrow(/Unknown or denied/u);
        await expect(bridge.invokeBinaryResponse('read_audio_file')).rejects.toThrow(/Unknown or denied/u);
        expect(fake.invoke).not.toHaveBeenCalled();
    });
});

describe('voice activation admission', () => {
    it('does not let a trusted stop click mint authority for a later start', async () => {
        let click: ((event: { readonly isTrusted: boolean; readonly target: unknown }) => void) | undefined;
        const voiceDocument = {
            addEventListener: vi.fn((_type, listener) => {
                click = listener;
            }),
        };
        const fake = fakeIpc((channel, args) => (channel === VOICE_DICTATION_START_CHANNEL ? args[0] : undefined));
        const bridge = createSourdawBridge(fake.ipc, 'bridge-test', voiceDocument);

        click?.({
            isTrusted: true,
            // This is a real voice control, but specifically its stop half:
            // it matched the old broad selector and must not arm a start.
            target: {
                closest: (selector: string) => (selector === '[data-voice-command-control="true"]' ? {} : null),
            },
        });

        await expect(bridge.voiceDictation.start('new-session')).rejects.toThrow(/activation/u);
        expect(fake.invoke).not.toHaveBeenCalledWith(VOICE_DICTATION_ARM_CHANNEL, expect.any(String));
        expect(fake.invoke).not.toHaveBeenCalledWith(VOICE_DICTATION_START_CHANNEL, 'new-session', expect.anything());
    });

    it('invalidates an already armed preload and main-process activation on stop', async () => {
        let click: ((event: { readonly isTrusted: boolean; readonly target: unknown }) => void) | undefined;
        const voiceDocument = {
            addEventListener: vi.fn((_type, listener) => {
                click = listener;
            }),
        };
        const fake = fakeIpc((channel, args) => (channel === VOICE_DICTATION_START_CHANNEL ? args[0] : undefined));
        const bridge = createSourdawBridge(fake.ipc, 'bridge-test', voiceDocument);

        click?.({
            isTrusted: true,
            target: { closest: (selector: string) => (selector.includes('start') ? {} : null) },
        });
        await bridge.voiceDictation.stop('active-session');

        await expect(bridge.voiceDictation.start('new-session')).rejects.toThrow(/activation/u);
        expect(fake.invoke).toHaveBeenCalledWith(VOICE_DICTATION_DISARM_CHANNEL);
        expect(fake.invoke).toHaveBeenCalledWith(VOICE_DICTATION_STOP_CHANNEL, 'active-session');
    });
});

describe('byte payloads', () => {
    it('refuses to carry bytes down the JSON path', async () => {
        // Structured clone would happily move a `Uint8Array`, but the addon's
        // JSON-taking methods would then receive a number array. Failing here
        // names the mistake instead of producing a corrupt argument.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.invoke('write_file_bytes', ['/tmp/x', new Uint8Array([1])])).rejects.toThrow(
            /use invokeBinary/u
        );
        expect(fake.invoke).not.toHaveBeenCalled();
    });

    it('puts the byte payload last, after the metadata arguments', async () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const bytes = new Uint8Array([1, 2, 3]);

        await bridge.invokeBinary('write_file_bytes', ['/tmp/x.wav'], bytes);

        expect(fake.invoke).toHaveBeenCalledWith(commandChannel('write_file_bytes'), ['/tmp/x.wav', bytes]);
    });

    it('refuses a second byte payload and a non-byte one', async () => {
        const bridge = createSourdawBridge(fakeIpc().ipc);

        await expect(
            bridge.invokeBinary('write_file_bytes', [new Uint8Array([1])], new Uint8Array([2]))
        ).rejects.toThrow(/only one byte payload/u);
        await expect(
            // The renderer is untyped at the boundary, so this is reachable.
            bridge.invokeBinary('write_file_bytes', ['/tmp/x'], [1, 2, 3] as unknown as Uint8Array)
        ).rejects.toThrow(/expects a Uint8Array/u);
    });

    it('hands back the bytes it was given, without copying them', async () => {
        // Structured clone turns the addon's Node `Buffer` into a plain
        // `Uint8Array` on the renderer side, which is already the wanted shape.
        // Copying it here would double the peak memory of every sample load.
        const bytes = new Uint8Array([4, 5, 6]);
        const bridge = createSourdawBridge(fakeIpc(() => bytes).ipc);

        await expect(bridge.invokeBinaryResponse('read_file_bytes', ['/tmp/x'])).resolves.toBe(bytes);
    });

    it('carries bytes out and hands back the answer in one call', async () => {
        // `register_timeline_sample(sample_id, sample_rate, channels, pcm)`
        // takes a buffer and answers with a result the caller reads. A bridge
        // that discarded the answer here would hand the call site `undefined`,
        // indistinguishable from a command that answers nothing, with nothing
        // logged anywhere. The byte payload has to arrive whole, so a
        // truncation or a re-encode fails as well as a dropped result.
        const rendered = new Uint8Array([9, 8, 7, 6]);
        const fake = fakeIpc((_channel, args) => (Array.isArray(args[0]) ? rendered : undefined));
        const bridge = createSourdawBridge(fake.ipc);
        const pcm = new Uint8Array([1, 2, 3, 4]);

        const answer = await bridge.invokeBinary('register_timeline_sample', ['sample-1', 48000, 2], pcm);

        expect(fake.invoke).toHaveBeenCalledWith(commandChannel('register_timeline_sample'), [
            'sample-1',
            48000,
            2,
            pcm,
        ]);
        expect(answer).toBe(rendered);
        expect([
            ...(await bridge.invokeBinaryResponse('register_timeline_sample', ['sample-1', 48000, 2, pcm])),
        ]).toEqual([9, 8, 7, 6]);
    });

    it('wraps a bare ArrayBuffer rather than refusing it', async () => {
        const bridge = createSourdawBridge(fakeIpc(() => new Uint8Array([4, 5, 6]).buffer).ipc);

        const result = await bridge.invokeBinaryResponse('read_file_bytes');

        expect(result).toBeInstanceOf(Uint8Array);
        expect([...result]).toEqual([4, 5, 6]);
    });

    it('fails loudly when a byte command answers with something else', async () => {
        // Silently handing back a number array here would be decoded as audio.
        const bridge = createSourdawBridge(fakeIpc(() => [4, 5, 6]).ipc);

        await expect(bridge.invokeBinaryResponse('read_file_bytes')).rejects.toThrow(/unsupported payload/u);
    });
});

describe('pushed event subscriptions', () => {
    it('keeps dictation terminals out of generic named-event listeners', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const generic = vi.fn();
        const terminal = vi.fn();

        bridge.listen('dictation-result', generic);
        bridge.voiceDictation.listenTerminal('session-1', terminal);
        fake.push(VOICE_DICTATION_TERMINAL_CHANNEL, 'dictation-result', {
            session_id: 'session-1',
            text: 'private transcript',
            duration_ms: 1,
        });

        expect(generic).not.toHaveBeenCalled();
        expect(terminal).toHaveBeenCalledWith('dictation-result', {
            session_id: 'session-1',
            text: 'private transcript',
            duration_ms: 1,
        });
    });

    it('delivers to every listener of the named event and to no other', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const first = vi.fn();
        const second = vi.fn();
        const other = vi.fn();

        bridge.listen('midi-message', first);
        bridge.listen('midi-message', second);
        bridge.listen('dictation-result', other);
        fake.push(EVENT_CHANNEL, 'midi-message', { note: 60 });

        expect(first).toHaveBeenCalledWith({ note: 60 });
        expect(second).toHaveBeenCalledWith({ note: 60 });
        expect(other).not.toHaveBeenCalled();
    });

    it('stops delivering once unsubscribed, without disturbing the others', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const kept = vi.fn();
        const dropped = vi.fn();

        bridge.listen('midi-message', kept);
        bridge.listen('midi-message', dropped)();
        fake.push(EVENT_CHANNEL, 'midi-message', { note: 60 });

        expect(kept).toHaveBeenCalledTimes(1);
        expect(dropped).not.toHaveBeenCalled();
    });

    it('survives a listener that unsubscribes itself while being called', () => {
        // The one-shot progress subscriptions do exactly this, and iterating the
        // live set would skip the listener after it.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const after = vi.fn();
        const unsubscribe = bridge.listen('pitch-analysis-progress', () => unsubscribe());
        bridge.listen('pitch-analysis-progress', after);

        expect(() => fake.push(EVENT_CHANNEL, 'pitch-analysis-progress', { progress: 1 })).not.toThrow();
        expect(after).toHaveBeenCalledTimes(1);
    });

    it('ignores a malformed push rather than throwing into the IPC listener', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        bridge.listen('midi-message', vi.fn());

        expect(() => fake.push(EVENT_CHANNEL, 7, {})).not.toThrow();
        expect(() => fake.push(STREAM_CHANNEL, undefined, {})).not.toThrow();
    });
});

describe('streaming commands', () => {
    it('correlates events to the caller that started the stream', async () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const first: unknown[] = [];
        const second: unknown[] = [];

        const firstCall = bridge.stream('provider_gateway_request', ['a'], (payload) => first.push(payload));
        const secondCall = bridge.stream('provider_gateway_request', ['b'], (payload) => second.push(payload));

        const streamIds = fake.invoke.mock.calls.map((call) => call[2]);
        expect(new Set(streamIds).size).toBe(2);
        for (const [index, streamId] of streamIds.entries()) {
            fake.push(STREAM_CHANNEL, streamId, { from: index });
        }
        await Promise.all([firstCall, secondCall]);

        expect(first).toEqual([{ from: 0 }]);
        expect(second).toEqual([{ from: 1 }]);
    });

    it('sends the stream id beside the arguments, never inside them', async () => {
        // The router appends its emitter to the argument array; a marker hidden
        // in the payload would make it search inside an opaque list.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        await bridge.stream('provider_gateway_request', ['req-1'], () => undefined);

        expect(fake.invoke).toHaveBeenCalledWith(
            commandChannel('provider_gateway_request'),
            ['req-1'],
            expect.any(String)
        );
    });

    it('does not reuse an id a previous preload instance handed out', async () => {
        // Main's in-flight streams survive a renderer crash and drain into the
        // recreated window, while the new preload's counter restarts at zero.
        // With a per-boot counter alone the pre-crash request's remaining chunks
        // land on the new request's correlation — two response bodies
        // interleaved into one, which is the corruption the bounded queue exists
        // to prevent, and pre-crash content surfacing after it.
        const beforeCrash = fakeIpc();
        const afterCrash = fakeIpc();
        void createSourdawBridge(beforeCrash.ipc).stream('provider_gateway_request', [], () => undefined);
        void createSourdawBridge(afterCrash.ipc).stream('provider_gateway_request', [], () => undefined);

        const [, , idBefore] = beforeCrash.invoke.mock.calls[0] ?? [];
        const [, , idAfter] = afterCrash.invoke.mock.calls[0] ?? [];

        expect(idBefore).not.toBe(idAfter);
    });

    it('ignores an event addressed to another preload instance', async () => {
        // The receiving half of the same property: a surviving stream draining
        // into the recreated window must not find a listener here.
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc, 'epoch-new');
        const received: unknown[] = [];

        const call = bridge.stream('provider_gateway_request', [], (payload) => received.push(payload));
        fake.push(STREAM_CHANNEL, 'epoch-old:0', { fromPreviousBoot: true });
        await call;

        expect(received).toEqual([]);
    });

    it('prefixes every id with the boot epoch, so ids are unique per instance', async () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc, 'epoch-1');

        await bridge.stream('provider_gateway_request', [], () => undefined);
        await bridge.stream('provider_gateway_request', [], () => undefined);

        expect(fake.invoke.mock.calls.map((call) => call[2])).toEqual(['epoch-1:0', 'epoch-1:1']);
    });

    it('releases the correlation on both the resolved and the rejected path', async () => {
        const failing = fakeIpc(() => {
            throw new Error('gateway refused');
        });
        const bridge = createSourdawBridge(failing.ipc);
        const events: unknown[] = [];

        await expect(bridge.stream('provider_gateway_request', [], (payload) => events.push(payload))).rejects.toThrow(
            /gateway refused/u
        );
        const [, , streamId] = failing.invoke.mock.calls[0] ?? [];
        failing.push(STREAM_CHANNEL, streamId, { late: true });

        expect(events).toEqual([]);
    });
});

describe('window controls', () => {
    it('sends minimize and close down their own channels', async () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);

        await bridge.windowControls.minimize();
        await bridge.windowControls.close();

        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_MINIMIZE_CHANNEL);
        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_CLOSE_CHANNEL);
    });

    it('answers toggle-maximize and is-maximized with the boolean main returned', async () => {
        const fake = fakeIpc(
            (channel) => channel === WINDOW_TOGGLE_MAXIMIZE_CHANNEL || channel === WINDOW_IS_MAXIMIZED_CHANNEL
        );
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.windowControls.toggleMaximize()).resolves.toBe(true);
        await expect(bridge.windowControls.isMaximized()).resolves.toBe(true);
        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_TOGGLE_MAXIMIZE_CHANNEL);
        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_IS_MAXIMIZED_CHANNEL);
    });

    it('answers is-hidden with the boolean main returned', async () => {
        const fake = fakeIpc((channel) => channel === WINDOW_IS_HIDDEN_CHANNEL);
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.windowControls.isHidden()).resolves.toBe(true);
        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_IS_HIDDEN_CHANNEL);
    });

    it('answers is-full-screen with the boolean main returned', async () => {
        const fake = fakeIpc((channel) => channel === WINDOW_IS_FULL_SCREEN_CHANNEL);
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.windowControls.isFullScreen()).resolves.toBe(true);
        expect(fake.invoke).toHaveBeenCalledWith(WINDOW_IS_FULL_SCREEN_CHANNEL);
    });

    it('delivers full-screen transitions until unsubscribed, and ignores malformed ones', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const kept = vi.fn();
        const dropped = vi.fn();

        bridge.windowControls.listenFullScreen(kept);
        bridge.windowControls.listenFullScreen(dropped)();
        fake.push(WINDOW_FULL_SCREEN_CHANGED_CHANNEL, true);
        fake.push(WINDOW_FULL_SCREEN_CHANGED_CHANNEL, 'full-screen');
        fake.push(WINDOW_FULL_SCREEN_CHANGED_CHANNEL, false);

        expect(kept.mock.calls).toEqual([[true], [false]]);
        expect(dropped).not.toHaveBeenCalled();
    });

    it('fails loudly when a window-control channel answers with a non-boolean', async () => {
        const bridge = createSourdawBridge(fakeIpc(() => 'yes').ipc);

        await expect(bridge.windowControls.isFullScreen()).rejects.toThrow(/non-boolean/u);
        await expect(bridge.windowControls.toggleMaximize()).rejects.toThrow(/non-boolean/u);
        await expect(bridge.windowControls.isMaximized()).rejects.toThrow(/non-boolean/u);
        await expect(bridge.windowControls.isHidden()).rejects.toThrow(/non-boolean/u);
    });

    it('delivers maximize transitions until unsubscribed, and ignores malformed ones', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const kept = vi.fn();
        const dropped = vi.fn();

        bridge.windowControls.listenMaximized(kept);
        bridge.windowControls.listenMaximized(dropped)();
        fake.push(WINDOW_MAXIMIZED_CHANGED_CHANNEL, true);
        fake.push(WINDOW_MAXIMIZED_CHANGED_CHANNEL, 'maximized');

        expect(kept).toHaveBeenCalledTimes(1);
        expect(kept).toHaveBeenCalledWith(true);
        expect(dropped).not.toHaveBeenCalled();
    });

    it('delivers hidden transitions until unsubscribed, and ignores malformed ones', () => {
        const fake = fakeIpc();
        const bridge = createSourdawBridge(fake.ipc);
        const kept = vi.fn();
        const dropped = vi.fn();

        bridge.windowControls.listenHidden(kept);
        bridge.windowControls.listenHidden(dropped)();
        fake.push(WINDOW_HIDDEN_CHANGED_CHANNEL, true);
        fake.push(WINDOW_HIDDEN_CHANGED_CHANNEL, 'hidden');

        expect(kept).toHaveBeenCalledTimes(1);
        expect(kept).toHaveBeenCalledWith(true);
        expect(dropped).not.toHaveBeenCalled();
    });
});

describe('the plugin folder picker', () => {
    it('asks main with no arguments and passes each answer shape through', async () => {
        const answers: readonly unknown[] = [
            { status: 'cancelled' },
            { status: 'granted', path: '/Users/me/Plugins' },
            { status: 'refused', reason: 'not a folder' },
        ];
        for (const answer of answers) {
            const fake = fakeIpc(() => answer);

            await expect(createSourdawBridge(fake.ipc).pluginFolders.add()).resolves.toEqual(answer);
            expect(fake.invoke.mock.calls).toEqual([[PLUGIN_FOLDER_ADD_CHANNEL]]);
        }
    });

    it.each([
        null,
        '/Users/me/Plugins',
        { status: 'granted' },
        { status: 'granted', path: 7 },
        { status: 'refused' },
        { status: 'unknown' },
    ])('refuses an answer outside the contract: %j', async (answer) => {
        await expect(createSourdawBridge(fakeIpc(() => answer).ipc).pluginFolders.add()).rejects.toThrow(
            /unsupported payload/u
        );
    });
});

describe('dialogs and paths', () => {
    it('passes the options through and returns a cancellation as null', async () => {
        const fake = fakeIpc(() => null);
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.dialog.open({ multiple: true })).resolves.toBeNull();
        await expect(bridge.dialog.save({ defaultPath: '/tmp/x.wav' })).resolves.toBeNull();
        expect(fake.invoke).toHaveBeenCalledWith(DIALOG_OPEN_CHANNEL, { multiple: true });
        expect(fake.invoke).toHaveBeenCalledWith(DIALOG_SAVE_CHANNEL, { defaultPath: '/tmp/x.wav' });
    });

    it('returns the picked path, or the list when multiple were asked for', async () => {
        await expect(createSourdawBridge(fakeIpc(() => '/a.wav').ipc).dialog.open()).resolves.toBe('/a.wav');
        await expect(
            createSourdawBridge(fakeIpc(() => ['/a.wav', '/b.wav']).ipc).dialog.open({ multiple: true })
        ).resolves.toEqual(['/a.wav', '/b.wav']);
    });

    it('refuses a dialog result that is neither a path nor a cancellation', async () => {
        const bridge = createSourdawBridge(fakeIpc(() => ({ canceled: false })).ipc);

        await expect(bridge.dialog.open()).rejects.toThrow(/unsupported payload/u);
        await expect(bridge.dialog.save()).rejects.toThrow(/unsupported payload/u);
    });

    it('resolves the message box to nothing rather than to a button index', async () => {
        const fake = fakeIpc(() => ({ response: 0 }));

        await expect(createSourdawBridge(fake.ipc).dialog.message({ message: 'Rendered' })).resolves.toBeUndefined();
        expect(fake.invoke).toHaveBeenCalledWith(DIALOG_MESSAGE_CHANNEL, { message: 'Rendered' });
    });

    it('joins path segments in main, where the host OS separator is known', async () => {
        const fake = fakeIpc(() => '/base/kick.wav');
        const bridge = createSourdawBridge(fake.ipc);

        await expect(bridge.paths.join('/base', 'kick.wav')).resolves.toBe('/base/kick.wav');
        expect(fake.invoke).toHaveBeenCalledWith(PATHS_JOIN_CHANNEL, ['/base', 'kick.wav']);
    });

    it('refuses a path answer that is not a string', async () => {
        const bridge = createSourdawBridge(fakeIpc(() => undefined).ipc);

        await expect(bridge.paths.samplesBase()).rejects.toThrow(/not a string/u);
        await expect(bridge.paths.join('a')).rejects.toThrow(/not a string/u);
    });

    it('asks main for the samples base rather than assuming one', async () => {
        const fake = fakeIpc(() => 'app://sourdaw/samples');

        await expect(createSourdawBridge(fake.ipc).paths.samplesBase()).resolves.toBe('app://sourdaw/samples');
        expect(fake.invoke).toHaveBeenCalledWith(PATHS_SAMPLES_BASE_CHANNEL);
    });

    it('asks main for the total memory and returns a positive integer byte count', async () => {
        const fake = fakeIpc(() => 17_179_869_184);

        await expect(createSourdawBridge(fake.ipc).system.totalMemoryBytes()).resolves.toBe(17_179_869_184);
        expect(fake.invoke).toHaveBeenCalledWith(SYSTEM_TOTAL_MEMORY_CHANNEL);
    });

    it.each([
        { label: 'zero', answer: 0 },
        { label: 'negative', answer: -1 },
        { label: 'fractional', answer: 8.5e9 + 0.5 },
        { label: 'above the safe integer range', answer: 2 ** 53 },
        { label: 'not finite', answer: Number.POSITIVE_INFINITY },
        { label: 'NaN', answer: Number.NaN },
        { label: 'a numeric string', answer: '17179869184' },
        { label: 'missing', answer: undefined },
    ])('refuses a total-memory answer that is $label', async ({ answer }) => {
        const bridge = createSourdawBridge(fakeIpc(() => answer).ipc);

        await expect(bridge.system.totalMemoryBytes()).rejects.toThrow(TypeError);
    });

    it.each([
        { label: 'known', answer: { state: 'known', bytes: 12_713_115_648 } },
        { label: 'unknown', answer: { state: 'unknown' } },
    ])('passes a $label GPU memory budget through', async ({ answer }) => {
        const fake = fakeIpc(() => answer);

        await expect(createSourdawBridge(fake.ipc).system.gpuMemoryBudgetBytes()).resolves.toEqual(answer);
        expect(fake.invoke).toHaveBeenCalledWith(SYSTEM_GPU_MEMORY_BUDGET_CHANNEL);
    });

    it.each([
        { label: 'known with zero bytes', answer: { state: 'known', bytes: 0 } },
        { label: 'known with negative bytes', answer: { state: 'known', bytes: -1 } },
        { label: 'known with fractional bytes', answer: { state: 'known', bytes: 8.5e9 + 0.5 } },
        { label: 'known above the safe integer range', answer: { state: 'known', bytes: 2 ** 53 } },
        { label: 'known with numeric-string bytes', answer: { state: 'known', bytes: '12713115648' } },
        { label: 'known without bytes', answer: { state: 'known' } },
        { label: 'an unrecognised state', answer: { state: 'partial', bytes: 1 } },
        { label: 'a bare number', answer: 12_713_115_648 },
        { label: 'null', answer: null },
        { label: 'missing', answer: undefined },
    ])('refuses a GPU memory budget answer that is $label', async ({ answer }) => {
        const bridge = createSourdawBridge(fakeIpc(() => answer).ipc);

        await expect(bridge.system.gpuMemoryBudgetBytes()).rejects.toThrow(TypeError);
    });
});

describe('plugin scan cancellation', () => {
    it('invokes PLUGIN_SCAN_CANCEL_CHANNEL and returns the boolean result', async () => {
        for (const answer of [true, false]) {
            const fake = fakeIpc(() => answer);
            const bridge = createSourdawBridge(fake.ipc);

            await expect(bridge.pluginScan?.cancel()).resolves.toBe(answer);
            expect(fake.invoke.mock.calls).toEqual([[PLUGIN_SCAN_CANCEL_CHANNEL]]);
        }
    });

    it.each([null, 'true', 1, undefined])('rejects a non-boolean answer: %j', async (answer) => {
        const bridge = createSourdawBridge(fakeIpc(() => answer).ipc);

        await expect(bridge.pluginScan?.cancel()).rejects.toThrow(/non-boolean/u);
    });
});
