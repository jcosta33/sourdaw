/**
 * Loading the `sourdaw-native` addon, and the shape the rest of the shell sees.
 *
 * The addon is a compiled `.node` built from `crates/sourdaw-native` with the
 * `napi-addon` feature. It is not a JS package and has no type declarations, so
 * this file is the one place that faces an untyped module — and it validates
 * the shape it got instead of asserting it. A `require` that returned the wrong
 * thing (a stale build, a partially linked binary) must fail here, naming what
 * was missing, rather than at the first command a musician invokes.
 *
 * Everything below takes its loader as an argument. That is what lets the specs
 * exercise the validation and the resolution without a compiled binary present.
 */
import { join } from 'node:path';

import type { GpuMemoryBudget } from './channels.js';

/**
 * A command method on the addon.
 *
 * Positional and opaque: the router forwards the renderer's argument array
 * unchanged, so nothing in the shell declares what any command's parameters are
 * called. The addon's napi-rs deserialization is the boundary that rejects a
 * malformed payload, exactly as serde did under Tauri.
 */
export type NativeCommand = (...args: readonly unknown[]) => unknown;

/** Every pushed event, as the addon's threadsafe function delivers it. */
export type NativeEventCallback = (event: string, payload: unknown) => void;

/**
 * The live native host: one instance for the life of the process, holding every
 * managed singleton the command bodies address.
 */
/** What a file grant permits, in the addon's own wire vocabulary. */
export type FileGrantMode = 'read' | 'readwrite';

export type NativeHost = {
    /** Run the exit cascade. Synchronous today; see `shutdown.ts`. */
    readonly shutdown: () => unknown;
    /**
     * Grant the renderer access to one path the user picked.
     *
     * Declared here rather than reached through the generic command record
     * because it is main-process-only by design: it is withheld from
     * `EXPOSED_COMMANDS`, so the dialogs that mint grants are its only callers
     * and they call it with named, checked arguments.
     */
    readonly grantPath: (path: string, mode: FileGrantMode, recursive: boolean) => Promise<void>;
    /**
     * Grant one folder the user picked as an additional plugin scan root,
     * resolving its canonical path or rejecting with the user-readable reason
     * the native policy refused it.
     *
     * Main-process-only for the reason `grantPath` is: it widens what
     * `scan_plugins` will load code from, so it is withheld from
     * `EXPOSED_COMMANDS` and its only caller is the plugin-folder picker in
     * `appIpc.ts`, which passes the path its own dialog returned.
     */
    readonly grantPluginFolder: (path: string) => Promise<string>;
    /**
     * Begin a renderer session, answering the generation a retrospective arm
     * from that session must still match when it lands.
     *
     * Declared here rather than reached through the generic command record
     * because it is main-process-only by design (#4752): the shell calls it
     * the moment it creates a session window, and when a session window's
     * navigation commits — a same-window reload replaces its renderer —
     * and no renderer may name it, since a page that could bump the session
     * generation could strand another session's arm arbitrarily.
     */
    readonly beginRendererSession: () => number;
    /** Dedicated dictation controls stay outside generic renderer command routing. */
    readonly startDictation: (sessionId: string) => Promise<string>;
    readonly stopDictation: (sessionId: string) => void;
    readonly cancelDictation: (sessionId: string) => Promise<void>;
} & Record<string, NativeCommand>;

export type NativeAddon = {
    /**
     * The GPU memory budget in bytes, null when the OS does not report one. Absent on an addon built
     * before it existed, which the shell reads as unknown rather than refusing to load.
     */
    readonly gpuMemoryBudget?: () => unknown;
    // Runtime scope support is inspected before construction by the main-only factory.
    // Keeping this legacy constructor contract also admits unscoped older addons.
    readonly SourdawNative: new (onEvent: NativeEventCallback) => NativeHost;
};

/** Overrides the resolved addon path when running unpackaged. Ignored in packaged builds. */
export const NATIVE_ADDON_PATH_ENV = 'SOURDAW_NATIVE_ADDON';

export type ResolveNativeAddonPathInput = {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly isPackaged: boolean;
    /** `process.resourcesPath` — where an unpacked addon ships in a packaged app. */
    readonly resourcesPath: string;
    /** The repository root, used only when running unpackaged. */
    readonly repoRoot: string;
};

/** The addon file name, under the napi-rs convention of a `.node` beside its crate. */
export const NATIVE_ADDON_FILE = 'sourdaw-native.node';

/**
 * Where the addon binary is.
 *
 * Packaged, it always sits in `resources/` unpacked: a `.node` inside an asar
 * cannot be `dlopen`ed, so it has to be a real file on disk, and environment
 * overrides are ignored so an external environment cannot redirect a signed,
 * fuse-hardened app to untrusted native code. Unpackaged, the env override
 * lets a developer bisecting an addon change (or the forked scan worker taking
 * main's resolved path) point at a specific build before falling back to the
 * artifact beside its own crate.
 */
export const resolveNativeAddonPath = ({
    env,
    isPackaged,
    resourcesPath,
    repoRoot,
}: ResolveNativeAddonPathInput): string => {
    if (isPackaged) {
        return join(resourcesPath, NATIVE_ADDON_FILE);
    }
    const override = env[NATIVE_ADDON_PATH_ENV];
    if (override !== undefined && override !== '') {
        return override;
    }
    return join(repoRoot, 'crates', 'sourdaw-native', NATIVE_ADDON_FILE);
};

/** Overrides the resolved plugin-scan leaf helper path when running unpackaged. Ignored in packaged builds. */
export const NATIVE_SCAN_HELPER_PATH_ENV = 'SOURDAW_PLUGIN_SCAN_HELPER';

/**
 * The plugin-scan leaf helper's file name for a platform.
 *
 * A function of `platform` rather than a bare constant so a spec can assert
 * the Windows suffix without running on Windows.
 */
export const NATIVE_SCAN_HELPER_FILE = (platform: NodeJS.Platform): string =>
    platform === 'win32' ? 'sourdaw-plugin-scan-helper.exe' : 'sourdaw-plugin-scan-helper';

export type ResolveScanHelperPathInput = {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly isPackaged: boolean;
    /** `process.resourcesPath` — where the helper ships in a packaged app. */
    readonly resourcesPath: string;
    /** The repository root, used only when running unpackaged. */
    readonly repoRoot: string;
    readonly platform: NodeJS.Platform;
};

/**
 * Where the plugin-scan leaf helper executable is.
 *
 * The same precedence as {@link resolveNativeAddonPath}, for the same reasons:
 * packaged, it always ships unpacked in `resources/` and ignores environment
 * overrides so an external environment cannot substitute the helper executable;
 * unpackaged, the env override lets a developer point at a specific build
 * before falling back to the artifact beside its own crate.
 */
export const resolveScanHelperPath = ({
    env,
    isPackaged,
    resourcesPath,
    repoRoot,
    platform,
}: ResolveScanHelperPathInput): string => {
    if (isPackaged) {
        return join(resourcesPath, NATIVE_SCAN_HELPER_FILE(platform));
    }
    const override = env[NATIVE_SCAN_HELPER_PATH_ENV];
    if (override !== undefined && override !== '') {
        return override;
    }
    return join(repoRoot, 'crates', 'sourdaw-native', NATIVE_SCAN_HELPER_FILE(platform));
};

/**
 * The entry points the shell dereferences by name, and the only ones validated
 * here.
 *
 * The command methods are not checked at load: they are checked as a set by
 * `commands.spec.ts`, against the addon's own Rust source, which catches a
 * missing method at test time rather than at the moment a user needs it.
 */
const REQUIRED_ADDON_EXPORTS = ['SourdawNative'] as const;

const missingAddonExports = (loaded: object): string[] =>
    REQUIRED_ADDON_EXPORTS.filter((name) => !(name in loaded && typeof Reflect.get(loaded, name) === 'function'));

const isNativeAddon = (loaded: object): loaded is NativeAddon => missingAddonExports(loaded).length === 0;

/** Validate a loaded module against the surface the shell depends on. */
export const asNativeAddon = (loaded: unknown, path: string): NativeAddon => {
    if (typeof loaded !== 'object' || loaded === null) {
        throw new TypeError(`The native addon at ${path} did not export an object`);
    }
    if (!isNativeAddon(loaded)) {
        throw new TypeError(`The native addon at ${path} is missing: ${missingAddonExports(loaded).join(', ')}`);
    }
    return loaded;
};

export type LoadNativeAddonInput = {
    readonly path: string;
    /** `createRequire(import.meta.url)` in production; a stub in the specs. */
    readonly load: (path: string) => unknown;
};

export const loadNativeAddon = ({ path, load }: LoadNativeAddonInput): NativeAddon => asNativeAddon(load(path), path);

/**
 * The GPU memory budget the addon reports. Anything but a positive safe integer is unknown: an older
 * addon without the export, a throw, or a malformed answer must never narrow or widen what is offered.
 */
export const readGpuMemoryBudget = (addon: NativeAddon | undefined): GpuMemoryBudget => {
    const read = addon?.gpuMemoryBudget;
    if (read === undefined) {
        return { state: 'unknown' };
    }
    try {
        const bytes: unknown = read();
        if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) {
            return { state: 'known', bytes };
        }
    } catch (error) {
        console.error(`[shell] the native addon could not read the GPU memory budget: ${String(error)}`);
    }
    return { state: 'unknown' };
};

export type FormatNativeAddonLoadErrorInput = {
    readonly addonPath: string;
    readonly error: unknown;
    readonly isPackaged: boolean;
};

/**
 * Format the console error logged when the native addon fails to load.
 * Packaged builds omit the `SOURDAW_NATIVE_ADDON` override hint because
 * packaged builds ignore that environment variable.
 */
export const formatNativeAddonLoadError = ({
    addonPath,
    error,
    isPackaged,
}: FormatNativeAddonLoadErrorInput): string =>
    isPackaged
        ? `[shell] the native addon at ${addonPath} did not load: ${String(error)}. Native commands are unavailable.`
        : `[shell] the native addon at ${addonPath} did not load: ${String(error)}. Set ${NATIVE_ADDON_PATH_ENV} to a built addon; native commands are unavailable until then.`;
