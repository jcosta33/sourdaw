import { logger } from '#/infra/logger/appLogger';
import { desktopListen } from '#/utils/desktopBridge';

import { type WebMidiInputMessage } from '../../../models/WebMidiTypes';
import { getNativeEventUnlisten } from '../getNativeEventUnlisten';
import { getState } from '../getState';
import { readPersistedInputId } from '../readPersistedInputId';
import { resetInputDeviceControllerState } from '../resetInputDeviceControllerState';
import { NATIVE_IDENTITY_SCHEME } from '../selectedInputIdStorageKeys';
import { setNativeEventUnlisten } from '../setNativeEventUnlisten';
import { setState } from '../setState';
import { webMidiRuntime } from '../state';

import { detachActiveInput } from './detachActiveInput';
import { listNativeMidiInputs, type NativeMidiPort } from './listNativeMidiInputs';
import { resolveNativeMidiPort } from './resolveNativeMidiPort';
import { selectMidiInputNative } from './selectMidiInputNative';
import { toNativeMidiInputInfos } from './toNativeMidiInputInfos';

/**
 * Mirrors `MIDI_PORTS_CHANGED_EVENT` in
 * `crates/sourdaw-native/src/commands/midi_watcher.rs`. The event name is a
 * wire contract — never rename one side alone.
 */
const MIDI_PORTS_CHANGED_EVENT = 'midi-ports-changed';

type WebMidiMessageCallback = (event: WebMidiInputMessage) => void;

type PortsChangedTickInput = {
    generation: number;
    onMidiMessage: WebMidiMessageCallback;
};

let latestPortsTickSequence = 0;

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
    if (webMidiRuntime.pendingWatcherSelectionGeneration !== expectedSelectionGeneration) {
        return;
    }
    if (
        openedSelection ||
        isCurrentPortsTick(generation, tickSequence) ||
        expectedSelectionGeneration !== webMidiRuntime.selectionGeneration
    ) {
        webMidiRuntime.pendingWatcherSelectionGeneration = null;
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
    setState({ inputs: toNativeMidiInputInfos(ports), enumerationError: null, enumerationCompleted: true });
    if (!isCurrentPortsTick(generation, tickSequence)) {
        return;
    }
    const selectPromise = selectMidiInputNative({
        portIndex: preferredPort.portIndex,
        portName: preferredPort.name,
        onMidiMessage,
    });
    const expectedSelectionGeneration = webMidiRuntime.selectionGeneration;
    webMidiRuntime.pendingWatcherSelectionGeneration = expectedSelectionGeneration;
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
    webMidiRuntime.pendingWatcherSelectionGeneration = null;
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
    webMidiRuntime.pendingWatcherSelectionGeneration = expectedSelectionGeneration;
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
                    inputs: toNativeMidiInputInfos(ports),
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
        setState({ inputs: toNativeMidiInputInfos(ports), enumerationError: null, enumerationCompleted: true });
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
        webMidiRuntime.pendingWatcherSelectionGeneration !== null &&
        webMidiRuntime.pendingWatcherSelectionGeneration === webMidiRuntime.selectionGeneration;
    const existingPort = ports.find((port) => port.id === state.selectedInputId);
    if (existingPort && !supersededWatcherOpen) {
        setState({ inputs: toNativeMidiInputInfos(ports), enumerationError: null, enumerationCompleted: true });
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
export async function registerPortsChangedListener(onMidiMessage: WebMidiMessageCallback): Promise<void> {
    webMidiRuntime.portsChangedUnlisten?.();
    webMidiRuntime.portsChangedUnlisten = null;
    webMidiRuntime.pendingWatcherSelectionGeneration = null;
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
