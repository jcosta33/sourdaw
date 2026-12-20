/**
 * Internal mutable state for the Web MIDI repository.
 * Singleton module — shared across all split files via imports.
 */
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import {
    type WebMidiState,
    type MidiLearnState,
    type ActiveNoteData,
    type WebMidiNoteKey,
} from '../../models/WebMidiTypes';

export type WebMidiSubscriber = () => void;

export const activeNotes = new Map<WebMidiNoteKey, ActiveNoteData>();
export const channelToNote = new Map<number, WebMidiNoteKey>();

export const midiLearn: MidiLearnState = {
    active: false,
    callback: null,
};

export const webMidiRuntime = {
    midiAccess: null as MIDIAccess | null,
    activeInput: null as MIDIInput | null,
    midiMessageListener: null as EventListener | null,
    targetTrackId: null as string | null,
    targetTrackOwnerId: null as string | null,
    targetTrackRevision: 0,
    mpeEnabled: false,
    nativeMode: false,
    nativeEventUnlisten: null as (() => void) | null,
    /**
     * Milliseconds to add to a native MIDI stamp to express it on the
     * `performance.now()` clock. Null until the first message on a port teaches
     * it; see `mapNativeMidiTimestamp`.
     */
    nativeMidiTimeAnchorMs: null as number | null,
    initGeneration: 0,
    storeProjectionDispose: null as (() => void) | null,
    portsListenerGeneration: 0,
    portsChangedUnlisten: null as (() => void) | null,
    selectionGeneration: 0,
    selectRequestGeneration: 0,
    pendingWatcherSelectionGeneration: null as number | null,
};

export const webMidiState: { current: WebMidiState } = {
    current: {
        isSupported: getPlatformCapabilities().hasMidiInput,
        inputs: [],
        // Seeded null: which identity scheme owns the persisted id is not
        // known until a transport branch runs, so no storage read may happen
        // here — an untagged read would resolve an id across schemes (#4138).
        // `initWebMidi` re-reads with the active scheme before first use.
        selectedInputId: null,
        enumerationError: null,
        accessDenied: false,
        enumerationCompleted: false,
    },
};

export const webMidiSubscribers = new Set<WebMidiSubscriber>();
