import { createPluginWindowHost } from './pluginWindowHost.js';
import { createIntervalRunLoopPump, needsEditorRunLoopPump } from './runLoop.js';

import type { EditorRunLoopPump, EditorSize, PluginWindowHost, PluginWindowHostDeps } from './types.js';

/** The addon's `PluginWindowHostCallbacks`: the shell's window callbacks, by name. */
export type PluginWindowHostCallbacks = {
    readonly createEditorWindow: PluginWindowHost['create'];
    readonly editorWindowExists: PluginWindowHost['exists'];
    readonly setEditorWindowSize: PluginWindowHost['setSize'];
    readonly setEditorWindowResizable: PluginWindowHost['setResizable'];
    readonly setEditorWindowAspectRatio: PluginWindowHost['setAspectRatio'];
    readonly showAndFocusEditorWindow: PluginWindowHost['showAndFocus'];
    readonly destroyEditorWindow: PluginWindowHost['destroy'];
    readonly hideEditorWindow: PluginWindowHost['hide'];
    readonly showEditorWindow: PluginWindowHost['show'];
};

/** The addon methods this module drives; a stale addon may lack them. */
export type PluginWindowNative = {
    readonly registerPluginWindowHost: (callbacks: PluginWindowHostCallbacks) => void;
    /** Async on the addon side; typed loosely because the router-facing addon type is untyped. */
    readonly notifyPluginWindowClosed: (instanceId: string, label: string) => unknown;
    /** Both async on the addon side, and both answer the size the plugin granted. */
    readonly resizePluginGui: (instanceId: string, width: number, height: number) => unknown;
    readonly applyPluginGuiScale: (instanceId: string, scaleFactor: number) => unknown;
    /** One pass over every open editor's run loop. Returns how many callbacks ran. */
    readonly servicePluginEditorRunLoops: () => number;
};

/**
 * Whether a loaded addon carries this seam.
 *
 * A predicate rather than a `Partial<PluginWindowNative>` parameter, and the
 * same shape `native.ts` uses to validate the addon it loaded. The caller
 * passes the live `NativeHost`, whose only declared members are `shutdown` and
 * an index signature of positional `NativeCommand`s — nothing that structurally
 * matches these two typed signatures, so a `Partial` parameter cannot accept it
 * and the assignability error it raises is real rather than pedantic. Narrowing
 * here states what is actually true: the members are checked at runtime,
 * because whether the compiled addon has them is a property of the binary on
 * disk and of nothing the compiler can see.
 */
const hasPluginWindowHost = (native: object): native is PluginWindowNative =>
    typeof Reflect.get(native, 'registerPluginWindowHost') === 'function' &&
    typeof Reflect.get(native, 'notifyPluginWindowClosed') === 'function' &&
    typeof Reflect.get(native, 'servicePluginEditorRunLoops') === 'function' &&
    typeof Reflect.get(native, 'resizePluginGui') === 'function' &&
    typeof Reflect.get(native, 'applyPluginGuiScale') === 'function';

/**
 * The size in the addon's answer, checked rather than trusted: it crosses a
 * JSON boundary, and a window sized from a malformed one is a window the user
 * cannot use.
 */
const editorSizeFrom = async (answer: unknown): Promise<EditorSize> => {
    const resolved: unknown = await Promise.resolve(answer);
    if (typeof resolved !== 'object' || resolved === null) {
        throw new Error(`the plugin answered with no editor size: ${String(resolved)}`);
    }
    const width = Number(Reflect.get(resolved, 'width'));
    const height = Number(Reflect.get(resolved, 'height'));
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error(`the plugin answered with no usable editor size: ${JSON.stringify(resolved)}`);
    }
    return { width, height };
};

/**
 * Register the shell's window callbacks with the addon.
 *
 * Survives an addon built before this packet — the rest of the native surface
 * works and plugin editors keep refusing to open, exactly the pre-T-4 state —
 * rather than turning a stale binary into a startup crash.
 */
export const registerPluginWindowHost = (
    native: object,
    deps: Omit<PluginWindowHostDeps, 'notifyClosed' | 'runLoopPump' | 'requestEditorSize' | 'applyEditorScale'>
): PluginWindowHost | undefined => {
    if (!hasPluginWindowHost(native)) {
        console.error(
            '[shell] the native addon predates the plugin window host; plugin editors are unavailable until it is rebuilt'
        );
        return undefined;
    }
    const {
        registerPluginWindowHost: register,
        notifyPluginWindowClosed: notifyClosed,
        servicePluginEditorRunLoops: serviceRunLoops,
        resizePluginGui: resizeGui,
        applyPluginGuiScale: applyScale,
    } = native;

    let runLoopPump: EditorRunLoopPump | undefined;
    if (needsEditorRunLoopPump()) {
        runLoopPump = createIntervalRunLoopPump(() => {
            serviceRunLoops.call(native);
        });
    }

    const host = createPluginWindowHost({
        ...deps,
        runLoopPump,
        requestEditorSize: (instanceId, width, height) =>
            editorSizeFrom(resizeGui.call(native, instanceId, width, height)),
        applyEditorScale: (instanceId, scaleFactor) => editorSizeFrom(applyScale.call(native, instanceId, scaleFactor)),
        notifyClosed: async (instanceId, label) => {
            // The napi method is async, so the call itself only schedules the
            // reset on the addon's executor; awaiting it is how the caller knows
            // the plugin is out of the window.
            await Promise.resolve(notifyClosed.call(native, instanceId, label));
        },
    });
    register.call(native, {
        createEditorWindow: host.create,
        editorWindowExists: host.exists,
        setEditorWindowSize: host.setSize,
        setEditorWindowResizable: host.setResizable,
        setEditorWindowAspectRatio: host.setAspectRatio,
        showAndFocusEditorWindow: host.showAndFocus,
        destroyEditorWindow: host.destroy,
        hideEditorWindow: host.hide,
        showEditorWindow: host.show,
    });
    return host;
};
