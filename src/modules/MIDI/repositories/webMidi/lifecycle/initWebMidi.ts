import { logger } from '#/infra/logger/appLogger';
import { desktopListen } from '#/utils/desktopBridge';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { type MidiInputInfo, type WebMidiInputMessage } from '../../../models/WebMidiTypes';
import { connectStoreProjection } from '../connectStoreProjection';
import { getMidiAccess } from '../getMidiAccess';
import { getNativeEventUnlisten } from '../getNativeEventUnlisten';
import { getState } from '../getState';
import { persistInputId } from '../persistInputId';
import { readPersistedInputId } from '../readPersistedInputId';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';
import { NATIVE_IDENTITY_SCHEME, WEB_MIDI_IDENTITY_SCHEME } from '../selectedInputIdStorageKeys';
import { setMidiAccess } from '../setMidiAccess';
import { setNativeEventUnlisten } from '../setNativeEventUnlisten';
import { setNativeMode } from '../setNativeMode';
import { setState } from '../setState';
import { webMidiRuntime } from '../state';

import { detachActiveInput } from './detachActiveInput';
import { attachInput } from './helpers';
import { type NativeMidiPort } from './listNativeMidiInputs';
import { listNativeMidiInputs } from './listNativeMidiInputs';
import { resolveNativeMidiPort } from './resolveNativeMidiPort';
import { retireNativeMidiWork } from './retireNativeMidiWork';
import { selectMidiInputNative } from './selectMidiInputNative';

/**
 * Mirrors `MIDI_PORTS_CHANGED_EVENT` in
 * `crates/sourdaw-native/src/commands/midi_watcher.rs`. The event name is a
 * wire contract — never rename one side alone.
 */
const MIDI_PORTS_CHANGED_EVENT = 'midi-ports-changed';

type WebMidiMessageCallback = (event: WebMidiInputMessage) => void;

function enumerationFailureMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
        return error.message;
    }
    return String(error);
}

/**
 * Chromium rejects `requestMIDIAccess` with `NotAllowedError` when the user or site settings refuse the
 * permission; older builds used `SecurityError`. Classified by name, never by the localized message.
 */
function isPermissionDenial(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('name' in error)) {
        return false;
    }
    return error.name === 'NotAllowedError' || error.name === 'SecurityError';
}

function claimInitGeneration(): number {
    webMidiRuntime.initGeneration += 1;
    retireNativeMidiWork();
    pendingWatcherSelectionGeneration = null;
    const unlisten = getNativeEventUnlisten();
    if (unlisten) {
        unlisten();
        setNativeEventUnlisten(null);
    }
    return webMidiRuntime.initGeneration;
}

function isCurrentInit(generation: number): boolean {
    return webMidiRuntime.initGeneration === generation;
}

function readSupportedInitState(generation: number): ReturnType<typeof getState> | null {
    if (!isCurrentInit(generation)) {
        return null;
    }
    const state = getState();
    if (!state.isSupported) {
        logger.warn('[MIDI] MIDI not supported');
        return null;
    }
    return state;
}

function enumerateInputs(): MidiInputInfo[] {
    const access = getMidiAccess();
    if (!access) {
        return [];
    }
    const entries = Array.from(access.inputs.values());
    return entries.map((input) => ({
        id: input.id,
        name: input.name ?? 'Unknown Device',
        manufacturer: input.manufacturer ?? 'Unknown',
    }));
}

type OnStateChangeInput = {
    onMidiMessage: WebMidiMessageCallback;
};

function onStateChange({ onMidiMessage }: OnStateChangeInput): void {
    const inputs = enumerateInputs();
    const state = getState();
    const currentAccess = getMidiAccess();
    const preferredId = readPersistedInputId(WEB_MIDI_IDENTITY_SCHEME);

    // The saved device came back (replug, hub power cycle). Restore it rather
    // than leaving the session stuck on whatever stood in for it.
    if (preferredId !== null && preferredId !== state.selectedInputId && currentAccess) {
        const preferredInput = currentAccess.inputs.get(preferredId);
        if (preferredInput && inputs.some((entry) => entry.id === preferredId)) {
            detachActiveInput();
            attachInput({ input: preferredInput, onMidiMessage });
            setState(
                { inputs, selectedInputId: preferredId, enumerationError: null, enumerationCompleted: true },
                { persistSelection: true, identityScheme: WEB_MIDI_IDENTITY_SCHEME }
            );
            return;
        }
    }

    const selectedStillExists = inputs.some((index) => index.id === state.selectedInputId);

    if (!selectedStillExists) {
        detachActiveInput();
    }

    if (!selectedStillExists && inputs.length > 0 && currentAccess) {
        const first = inputs[0]!;
        const input = currentAccess.inputs.get(first.id);
        if (input) {
            attachInput({ input, onMidiMessage });
            // Session-only stand-in: the user still prefers the device that
            // was unplugged, so leave the persisted preference alone.
            setState(
                { inputs, selectedInputId: first.id, enumerationError: null, enumerationCompleted: true },
                { persistSelection: false }
            );
            return;
        }
    }

    setState(
        {
            inputs,
            selectedInputId: selectedStillExists ? state.selectedInputId : null,
            enumerationError: null,
            enumerationCompleted: true,
        },
        { persistSelection: false }
    );
}

// ── Native branch: stable ids, legacy cleanup, replug watching ────────────────

function toInputInfos(ports: readonly NativeMidiPort[]): MidiInputInfo[] {
    return ports.map((port) => ({
        id: port.id,
        name: port.name,
        manufacturer: 'System',
    }));
}

function isLegacyAllDigitsId(id: string): boolean {
    return /^\d+$/u.test(id);
}

/**
 * One-time settle of a persisted id written before ports had stable identity
 * (#2016). An all-digits value was an enumeration *index* then, so it names a
 * different device after every replug; when it resolves to nothing it is
 * dead, and the documented exception to "never persist from init" fires once:
 * overwrite it with the fallback target this init resolved to, in exactly one
 * write. The dead value was itself written by an old init that persisted from
 * init — leaving it in place would re-resolve to nothing on every launch.
 *
 * The rule is strictly "all digits AND resolves to nothing". On macOS the new
 * stable ids are CoreMIDI unique ids — also all digits — so a legacy "2" that
 * exactly matches a real port id binds to that real port and is left alone;
 * so is any id that resolves, including a name id whose device is merely
 * unplugged, which is the case "never persist from init" exists to protect.
 *
 * Only the persisted value is settled: a session `selectedInputId` dies with
 * the session that held it.
 */
function settleLegacyPersistedId(
    savedId: string | null,
    ports: readonly NativeMidiPort[],
    fallbackPort: NativeMidiPort
): void {
    if (savedId === null || !isLegacyAllDigitsId(savedId)) {
        return;
    }
    if (resolveNativeMidiPort(ports, savedId) !== undefined) {
        return;
    }
    persistInputId(fallbackPort.id, NATIVE_IDENTITY_SCHEME);
}

type PortsChangedTickInput = {
    generation: number;
    onMidiMessage: WebMidiMessageCallback;
};

let latestPortsTickSequence = 0;
let pendingWatcherSelectionGeneration: number | null = null;

function isCurrentPortsTick(generation: number, tickSequence: number): boolean {
    return generation === webMidiRuntime.portsListenerGeneration && tickSequence === latestPortsTickSequence;
}

type WatcherTickContext = {
    generation: number;
    tickSequence: number;
};

type ClearPendingWatcherInput = WatcherTickContext & {
    expectedSelectionGeneration: number;
    openedSelection: boolean;
};

function clearPendingWatcherSelection({
    generation,
    tickSequence,
    expectedSelectionGeneration,
    openedSelection,
}: ClearPendingWatcherInput): void {
    if (pendingWatcherSelectionGeneration !== expectedSelectionGeneration) {
        return;
    }
    if (
        openedSelection ||
        isCurrentPortsTick(generation, tickSequence) ||
        expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
    ) {
        pendingWatcherSelectionGeneration = null;
    }
}

async function enumerateWatcherPorts({
    generation,
    tickSequence,
}: WatcherTickContext): Promise<NativeMidiPort[] | null> {
    try {
        const ports = await listNativeMidiInputs();
        if (!isCurrentPortsTick(generation, tickSequence)) {
            return null;
        }
        return ports;
    } catch (error) {
        if (isCurrentPortsTick(generation, tickSequence)) {
            logger.warn('[MIDI] Failed to enumerate MIDI inputs on port change:', error);
        }
        return null;
    }
}

type RestorePreferredNativePortInput = WatcherTickContext & {
    ports: readonly NativeMidiPort[];
    preferredPort: NativeMidiPort;
    onMidiMessage: WebMidiMessageCallback;
};

async function restorePreferredNativePort({
    generation,
    tickSequence,
    ports,
    preferredPort,
    onMidiMessage,
}: RestorePreferredNativePortInput): Promise<void> {
    setState({ inputs: toInputInfos(ports), enumerationError: null, enumerationCompleted: true });
    if (!isCurrentPortsTick(generation, tickSequence)) {
        return;
    }
    const selectPromise = selectMidiInputNative({
        portIndex: preferredPort.portIndex,
        portName: preferredPort.name,
        onMidiMessage,
    });
    const expectedSelectionGeneration = webMidiRuntime.selectionGeneration;
    pendingWatcherSelectionGeneration = expectedSelectionGeneration;
    let openedSelection = false;
    try {
        await selectPromise;
        if (
            generation !== webMidiRuntime.portsListenerGeneration ||
            expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
        ) {
            return;
        }
        openedSelection = true;
        setState(
            { selectedInputId: preferredPort.id },
            { persistSelection: true, identityScheme: NATIVE_IDENTITY_SCHEME }
        );
    } catch (error) {
        if (
            !isCurrentPortsTick(generation, tickSequence) ||
            expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
        ) {
            return;
        }
        logger.warn('[MIDI] Failed to restore replugged MIDI input:', error);
    } finally {
        clearPendingWatcherSelection({
            generation,
            tickSequence,
            expectedSelectionGeneration,
            openedSelection,
        });
    }
}

function retireAllNativePorts(): void {
    webMidiRuntime.selectionGeneration += 1;
    webMidiRuntime.selectRequestGeneration += 1;
    pendingWatcherSelectionGeneration = null;
    const unlisten = getNativeEventUnlisten();
    if (unlisten) {
        unlisten();
        setNativeEventUnlisten(null);
    }
    // Native mode never sets an active input, so detaching reset nothing:
    // the lost device's wheel and pedals would stand for the on-screen keyboard.
    resetInputDeviceControllerState();
    setState(
        { inputs: [], selectedInputId: null, enumerationError: null, enumerationCompleted: true },
        { persistSelection: false }
    );
}

type OpenFallbackNativePortInput = WatcherTickContext & {
    ports: readonly NativeMidiPort[];
    fallbackTarget: NativeMidiPort;
    onMidiMessage: WebMidiMessageCallback;
};

async function openFallbackNativePort({
    generation,
    tickSequence,
    ports,
    fallbackTarget,
    onMidiMessage,
}: OpenFallbackNativePortInput): Promise<void> {
    const selectPromise = selectMidiInputNative({
        portIndex: fallbackTarget.portIndex,
        portName: fallbackTarget.name,
        onMidiMessage,
    });
    const expectedSelectionGeneration = webMidiRuntime.selectionGeneration;
    pendingWatcherSelectionGeneration = expectedSelectionGeneration;
    let openedSelection = false;
    try {
        await selectPromise;
        if (
            generation !== webMidiRuntime.portsListenerGeneration ||
            expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
        ) {
            return;
        }
        openedSelection = true;
        // Session-only stand-in: the user still prefers the device that was
        // unplugged, so leave the persisted preference alone.
        if (isCurrentPortsTick(generation, tickSequence)) {
            setState(
                {
                    inputs: toInputInfos(ports),
                    selectedInputId: fallbackTarget.id,
                    enumerationError: null,
                    enumerationCompleted: true,
                },
                { persistSelection: false }
            );
            return;
        }
        setState({ selectedInputId: fallbackTarget.id }, { persistSelection: false });
    } catch (error) {
        if (
            !isCurrentPortsTick(generation, tickSequence) ||
            expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
        ) {
            return;
        }
        // The fresh enumeration is still news the picker must show even when
        // the stand-in refused to open.
        setState({ inputs: toInputInfos(ports), enumerationError: null, enumerationCompleted: true });
        logger.warn('[MIDI] Failed to open stand-in MIDI input:', error);
    } finally {
        clearPendingWatcherSelection({
            generation,
            tickSequence,
            expectedSelectionGeneration,
            openedSelection,
        });
    }
}

/**
 * One `midi-ports-changed` tick. The event carries no payload — it is a tick,
 * so this re-enumerates rather than trusting anything pushed with it.
 */
async function onPortsChangedTick({ generation, onMidiMessage }: PortsChangedTickInput): Promise<void> {
    latestPortsTickSequence += 1;
    const tickSequence = latestPortsTickSequence;

    const ports = await enumerateWatcherPorts({ generation, tickSequence });
    if (!ports) {
        return;
    }

    const state = getState();
    const preferredId = readPersistedInputId(NATIVE_IDENTITY_SCHEME);

    // The saved device came back (replug, hub power cycle). Re-open it through
    // the same sequence an explicit selection takes, rather than leaving the
    // session stuck on whatever stood in for it.
    if (preferredId !== null && preferredId !== state.selectedInputId) {
        const preferredPort = resolveNativeMidiPort(ports, preferredId);
        if (preferredPort) {
            await restorePreferredNativePort({ generation, tickSequence, ports, preferredPort, onMidiMessage });
            return;
        }
    }

    const supersededWatcherOpen =
        pendingWatcherSelectionGeneration !== null &&
        pendingWatcherSelectionGeneration === webMidiRuntime.selectionGeneration;
    const existingPort = ports.find((port) => port.id === state.selectedInputId);
    if (existingPort && !supersededWatcherOpen) {
        setState({ inputs: toInputInfos(ports), enumerationError: null, enumerationCompleted: true });
        return;
    }

    detachActiveInput();

    const fallbackTarget = existingPort ?? ports[0];
    if (!fallbackTarget) {
        retireAllNativePorts();
        return;
    }

    await openFallbackNativePort({ generation, tickSequence, ports, fallbackTarget, onMidiMessage });
}

/**
 * Register the native replug listener for this init, superseding any listener
 * an earlier init left behind. A registration failure must not take MIDI init
 * down with it — the replug restore is a recovery path, not the device path.
 */
async function registerPortsChangedListener(onMidiMessage: WebMidiMessageCallback): Promise<void> {
    webMidiRuntime.portsChangedUnlisten?.();
    webMidiRuntime.portsChangedUnlisten = null;
    pendingWatcherSelectionGeneration = null;
    webMidiRuntime.portsListenerGeneration += 1;
    const generation = webMidiRuntime.portsListenerGeneration;

    try {
        const unlisten = await desktopListen(MIDI_PORTS_CHANGED_EVENT, () => {
            if (generation !== webMidiRuntime.portsListenerGeneration) {
                return;
            }
            void onPortsChangedTick({ generation, onMidiMessage });
        });
        if (generation !== webMidiRuntime.portsListenerGeneration) {
            // A newer init or teardown retired this registration while it opened.
            unlisten();
            return;
        }
        webMidiRuntime.portsChangedUnlisten = unlisten;
    } catch (error) {
        if (generation !== webMidiRuntime.portsListenerGeneration) {
            return;
        }
        logger.warn('[MIDI] MIDI replug watching is unavailable:', error);
    }
}

type CommitStartupNativeSelectionInput = {
    portId: string;
    expectedSelectionGeneration: number;
};

function commitStartupNativeSelection({
    portId,
    expectedSelectionGeneration,
}: CommitStartupNativeSelectionInput): void {
    if (expectedSelectionGeneration === webMidiRuntime.selectionGeneration) {
        // Never persist from init — same rule as the Web MIDI path.
        // The one exception is `settleLegacyPersistedId` in `initWebMidi`: a
        // dead all-digits value was written by an old init that persisted from
        // init, and only settling it stops it from re-resolving to nothing on
        // every launch after this one.
        setState({ selectedInputId: portId }, { persistSelection: false });
    }
}

type LogStartupNativeOpenErrorInput = {
    initGeneration: number;
    expectedSelectionGeneration: number;
    error: unknown;
};

function logStartupNativeOpenError({
    initGeneration,
    expectedSelectionGeneration,
    error,
}: LogStartupNativeOpenErrorInput): void {
    if (isCurrentInit(initGeneration) && expectedSelectionGeneration === webMidiRuntime.selectionGeneration) {
        // The enumeration succeeded and is already published; one port that
        // refused to open must not take the whole MIDI surface down with it.
        logger.warn('[MIDI] Failed to open startup MIDI input:', error);
    }
}

type AttachStartupWebMidiInput = {
    access: MIDIAccess;
    inputs: readonly MidiInputInfo[];
    selectedInputId: string | null;
    onMidiMessage: WebMidiMessageCallback;
};

function attachStartupWebMidiInput({
    access,
    inputs,
    selectedInputId,
    onMidiMessage,
}: AttachStartupWebMidiInput): void {
    const firstInput = inputs[0];
    if (!firstInput) {
        return;
    }
    // Always (re-)attach: covers first load AND re-init after page
    // navigation where selectedInputId may already be set but
    // the onmidimessage handler was never wired to this access object.
    //
    // The saved preference outranks live session state here: the
    // live id can be a stand-in from an earlier init that fell back
    // while the preferred device was unplugged, and resolving from
    // it would adopt the stand-in as the target on every init after
    // the first.
    const targetId = readPersistedInputId(WEB_MIDI_IDENTITY_SCHEME) ?? selectedInputId ?? firstInput.id;
    const input = access.inputs.get(targetId) ?? access.inputs.get(firstInput.id);
    if (!input) {
        return;
    }
    attachInput({ input, onMidiMessage });
    // Never persist from init. Only an explicit selection is a
    // user choice; whatever init resolves — the saved device or
    // a session stand-in for it — is already remembered or must
    // not be.
    setState({ selectedInputId: input.id }, { persistSelection: false });
}

type BrowserWebMidiInitInput = {
    initGeneration: number;
    selectedInputId: string | null;
    onMidiMessage: WebMidiMessageCallback;
};

type BrowserWebMidiInitResult =
    { status: 'ready' } | { status: 'superseded' } | { status: 'failed'; failure: string; denied: boolean };

async function initBrowserWebMidi({
    initGeneration,
    selectedInputId,
    onMidiMessage,
}: BrowserWebMidiInitInput): Promise<BrowserWebMidiInitResult> {
    try {
        const access = await navigator.requestMIDIAccess({ sysex: false });
        if (!isCurrentInit(initGeneration)) {
            return { status: 'superseded' };
        }
        setMidiAccess(access);
        access.onstatechange = () => onStateChange({ onMidiMessage });

        const inputs = enumerateInputs();
        setState({ inputs, enumerationError: null, enumerationCompleted: true });
        attachStartupWebMidiInput({ access, inputs, selectedInputId, onMidiMessage });

        return { status: 'ready' };
    } catch (error) {
        if (!isCurrentInit(initGeneration)) {
            return { status: 'superseded' };
        }
        logger.warn('[MIDI] Web MIDI failed, trying native fallback:', error);
        return {
            status: 'failed',
            failure: enumerationFailureMessage(error),
            denied: isPermissionDenial(error),
        };
    }
}

type OpenStartupNativePortInput = {
    initGeneration: number;
    ports: readonly NativeMidiPort[];
    selectedInputId: string | null;
    onMidiMessage: WebMidiMessageCallback;
};

async function openStartupNativePort({
    initGeneration,
    ports,
    selectedInputId,
    onMidiMessage,
}: OpenStartupNativePortInput): Promise<void> {
    const fallbackPort = ports[0];
    if (!fallbackPort) {
        return;
    }
    // Always (re-)open: covers first load AND re-init after app
    // restart where selectedInputId is persisted in localStorage but
    // the native IPC port has NOT been opened yet for this session.
    //
    // Saved preference first, for the same reason as the Web MIDI
    // branch: live state can hold an earlier init's stand-in.
    const savedId = readPersistedInputId(NATIVE_IDENTITY_SCHEME);
    // A saved id matching no present port is absent, whether the
    // device is unplugged or the id predates stable identity and is
    // still a bare enumeration index. Either way it resolves to
    // nothing rather than to whoever holds that slot now.
    const targetId = savedId ?? selectedInputId ?? fallbackPort.id;
    const targetPort = resolveNativeMidiPort(ports, targetId) ?? fallbackPort;
    settleLegacyPersistedId(savedId, ports, fallbackPort);
    const selectPromise = selectMidiInputNative({
        portIndex: targetPort.portIndex,
        portName: targetPort.name,
        onMidiMessage,
    });
    const expectedSelectionGeneration = webMidiRuntime.selectionGeneration;
    try {
        await selectPromise;
        if (!isCurrentInit(initGeneration)) {
            return;
        }
        commitStartupNativeSelection({ portId: targetPort.id, expectedSelectionGeneration });
    } catch (error) {
        logStartupNativeOpenError({ initGeneration, expectedSelectionGeneration, error });
    }
}

type NativeMidiInitInput = {
    initGeneration: number;
    selectedInputId: string | null;
    onMidiMessage: WebMidiMessageCallback;
};

async function initNativeMidi({
    initGeneration,
    selectedInputId,
    onMidiMessage,
}: NativeMidiInitInput): Promise<boolean> {
    try {
        setNativeMode(true);
        const ports = await listNativeMidiInputs();
        if (!isCurrentInit(initGeneration)) {
            return false;
        }
        setState({
            inputs: toInputInfos(ports),
            isSupported: true,
            enumerationError: null,
            enumerationCompleted: true,
        });
        if (!isCurrentInit(initGeneration)) {
            return false;
        }
        void registerPortsChangedListener(onMidiMessage);

        await openStartupNativePort({
            initGeneration,
            ports,
            selectedInputId,
            onMidiMessage,
        });

        return isCurrentInit(initGeneration);
    } catch (error) {
        if (!isCurrentInit(initGeneration)) {
            return false;
        }
        logger.warn('[MIDI] Native MIDI init failed:', error);
        setState({
            isSupported: true,
            enumerationError: enumerationFailureMessage(error),
        });
        return false;
    }
}

type InitWebMidiInput = {
    onMidiMessage: WebMidiMessageCallback;
};

export async function initWebMidi({ onMidiMessage }: InitWebMidiInput): Promise<boolean> {
    const initGeneration = claimInitGeneration();
    connectStoreProjection();
    const state = readSupportedInitState(initGeneration);
    if (state === null) {
        return false;
    }
    const capabilities = getPlatformCapabilities();

    let webMidiFailure: string | null = null;
    let webMidiDenied = false;

    if (capabilities.webMidiApiPresent) {
        const browserResult = await initBrowserWebMidi({
            initGeneration,
            selectedInputId: state.selectedInputId,
            onMidiMessage,
        });
        if (browserResult.status === 'ready') {
            return true;
        }
        if (browserResult.status === 'superseded') {
            return false;
        }
        webMidiFailure = browserResult.failure;
        webMidiDenied = browserResult.denied;
    }

    if (capabilities.isDesktopApp) {
        return initNativeMidi({
            initGeneration,
            selectedInputId: state.selectedInputId,
            onMidiMessage,
        });
    }

    setState({
        isSupported: capabilities.webMidiApiPresent,
        enumerationError: webMidiFailure,
        accessDenied: webMidiDenied,
    });
    return false;
}
