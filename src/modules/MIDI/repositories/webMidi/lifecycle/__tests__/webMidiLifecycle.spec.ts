import { vi, describe, it, expect, beforeEach } from 'vitest';

type TestMidiInput = Pick<MIDIInput, 'removeEventListener'> & {
    onmidimessage: MIDIInput['onmidimessage'];
};

const getMidiAccessMock = vi.hoisted(() => vi.fn<() => unknown>());
const getActiveInputMock = vi.hoisted(() => vi.fn<() => TestMidiInput | null>());
const getStateMock = vi.hoisted(() =>
    vi.fn<
        () => {
            isSupported: boolean;
            inputs: unknown[];
            selectedInputId: string | null;
            enumerationError: string | null;
        }
    >(() => ({
        isSupported: true,
        inputs: [],
        selectedInputId: null,
        enumerationError: null,
    }))
);
const requestMidiAccessMock = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
const getPlatformCapabilitiesMock = vi.hoisted(() =>
    vi.fn(() => ({ webMidiApiPresent: true, hasMidiInput: true, isDesktopApp: false }))
);
const setActiveInputMock = vi.hoisted(() => vi.fn<(input: TestMidiInput | null) => void>());
const setMidiAccessMock = vi.hoisted(() => vi.fn<(access: MIDIAccess) => void>());
const setStateMock = vi.hoisted(() =>
    vi.fn<(next: Record<string, unknown>, options?: { persistSelection?: boolean; identityScheme?: string }) => void>()
);
const readPersistedInputIdMock = vi.hoisted(() => vi.fn<() => string | null>(() => null));
const setNativeModeMock = vi.hoisted(() => vi.fn<(enabled: boolean) => void>());
const onInputReset = vi.fn<() => void>();

// Must stub before importing the subject
vi.stubGlobal('navigator', {
    requestMIDIAccess: requestMidiAccessMock,
});

import { isDesktopRuntime, desktopInvoke } from '#/utils/desktopBridge';

import { type WebMidiInputMessage } from '../../../../models/WebMidiTypes';
import { WEB_MIDI_IDENTITY_SCHEME } from '../../selectedInputIdStorageKeys';
import { webMidiRuntime } from '../../state';
import { attachInput } from '../helpers';
import { initWebMidi } from '../initWebMidi';
import { selectMidiInputNative } from '../selectMidiInputNative';

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
    desktopInvoke: vi.fn(),
    desktopListen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('#/utils/platformCapabilities', () => ({
    getPlatformCapabilities: () => getPlatformCapabilitiesMock(),
}));

vi.mock('../../getMidiAccess', () => ({
    getMidiAccess: () => getMidiAccessMock(),
}));

vi.mock('../../getActiveInput', () => ({
    getActiveInput: () => getActiveInputMock(),
}));

vi.mock('../../getState', () => ({
    getState: () => getStateMock(),
}));

vi.mock('../../setActiveInput', () => ({
    setActiveInput: (input: TestMidiInput | null) => setActiveInputMock(input),
}));

vi.mock('../../setMidiAccess', () => ({
    setMidiAccess: (access: MIDIAccess) => setMidiAccessMock(access),
}));

vi.mock('../../setState', () => ({
    // Forward the options argument only when the caller supplied one, so the
    // single-argument assertions below stay readable.
    setState: (next: Record<string, unknown>, options?: { persistSelection?: boolean; identityScheme?: string }) => {
        if (options === undefined) {
            setStateMock(next);
            return;
        }
        setStateMock(next, options);
    },
}));

vi.mock('../../readPersistedInputId', () => ({
    readPersistedInputId: () => readPersistedInputIdMock(),
}));

vi.mock('../../persistInputId', () => ({
    persistInputId: vi.fn(),
}));

vi.mock('../../setNativeMode', () => ({
    setNativeMode: (enabled: boolean) => setNativeModeMock(enabled),
}));

vi.mock('../helpers', () => ({
    attachInput: vi.fn(),
}));

vi.mock('../selectMidiInputNative', () => ({
    selectMidiInputNative: vi.fn(),
}));

describe('initWebMidi', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(desktopInvoke).mockReset();
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        getPlatformCapabilitiesMock.mockImplementation(() => {
            const webMidiApiPresent = typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator;
            const isDesktopApp = vi.mocked(isDesktopRuntime)();
            return { webMidiApiPresent, hasMidiInput: webMidiApiPresent || isDesktopApp, isDesktopApp };
        });
        webMidiRuntime.initGeneration = 0;
        getStateMock.mockReturnValue({ isSupported: true, inputs: [], selectedInputId: null, enumerationError: null });
        readPersistedInputIdMock.mockReturnValue(null);
    });

    it('should initialize via Web MIDI if supported', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'in-1', name: 'Keyboard' };
        const mockAccess = {
            inputs: new Map([['in-1', input]]),
            onstatechange: null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(true);
        expect(navigator.requestMIDIAccess).toHaveBeenCalled();
        expect(setMidiAccessMock).toHaveBeenCalledWith(mockAccess);
        expect(attachInput).toHaveBeenCalledWith({
            input,
            onMidiMessage,
            onInputReset,
        });
    });

    it('does not overwrite the saved preference when starting up with that device unplugged', async () => {
        // The saved id seeds `selectedInputId`, so the startup attach resolves
        // it, misses, and falls back to whatever enumerates first. Persisting
        // that stand-in rebinds the controller permanently — and the replug
        // restore above can never undo it, because it only fires while the
        // saved id differs from the selected one.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const standIn = { id: 'built-in', name: 'Built-in' };
        const mockAccess = { inputs: new Map([['built-in', standIn]]), onstatechange: null };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'launchkey',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('launchkey');

        await initWebMidi({ onMidiMessage, onInputReset });

        const persistedSelectionWrites = setStateMock.mock.calls.filter(
            ([next, options]) => 'selectedInputId' in next && options?.persistSelection !== false
        );
        expect(persistedSelectionWrites).toEqual([]);
        expect(attachInput).toHaveBeenCalledWith({ input: standIn, onMidiMessage, onInputReset });
    });

    it('attaches the saved device without rewriting the preference it came from', async () => {
        // Init never persists: whatever it resolves is either the saved device
        // (already remembered) or a stand-in (must not be). Only an explicit
        // selection writes the preference.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'launchkey', name: 'Launchkey' };
        const mockAccess = { inputs: new Map([['launchkey', input]]), onstatechange: null };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'launchkey',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('launchkey');

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(attachInput).toHaveBeenCalledWith({ input, onMidiMessage, onInputReset });
        expect(setStateMock).toHaveBeenCalledWith({ selectedInputId: 'launchkey' }, { persistSelection: false });
    });

    it('does not adopt an earlier fallback as the preference on a second init', async () => {
        // Boot with the saved device unplugged: init falls back to the
        // built-in and writes it into live session state. The picker mounting
        // (or Refresh) runs init again, which now reads that stand-in out of
        // live state. Resolving the target from live state instead of the
        // saved preference persisted the stand-in here — permanently
        // overwriting the user's device with one they never chose.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const standIn = { id: 'built-in', name: 'Built-in' };
        const mockAccess = { inputs: new Map([['built-in', standIn]]), onstatechange: null };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        readPersistedInputIdMock.mockReturnValue('launchkey');

        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'launchkey',
            enumerationError: null,
        });
        await initWebMidi({ onMidiMessage, onInputReset });

        // Second init sees the stand-in as the live selection.
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'built-in',
            enumerationError: null,
        });
        await initWebMidi({ onMidiMessage, onInputReset });

        const persistedSelectionWrites = setStateMock.mock.calls.filter(
            ([next, options]) => 'selectedInputId' in next && options?.persistSelection !== false
        );
        expect(persistedSelectionWrites).toEqual([]);
    });

    it('should fallback to the native bridge if Web MIDI fails', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        // Force failure of browser MIDI
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([{ index: 0, id: 'native-1', name: 'Native MIDI' }]);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(true);
        expect(setNativeModeMock).toHaveBeenCalledWith(true);
        expect(desktopInvoke).toHaveBeenCalledWith('list_midi_inputs');
        expect(selectMidiInputNative).toHaveBeenCalledWith({
            portIndex: 0,
            portName: 'Native MIDI',
            onMidiMessage,
            onInputReset,
        });
    });

    it('rejects a malformed list_midi_inputs payload instead of opening a NaN port', async () => {
        // The payload crosses IPC, so it is untrusted. A bare cast turned a
        // missing `index` into `id: "undefined"` and then `Number(...)` -> NaN,
        // which was handed straight to `open_midi_input`.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([{ name: 'Native MIDI' }]);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(false);
        expect(selectMidiInputNative).not.toHaveBeenCalled();
        expect(setStateMock).not.toHaveBeenCalledWith({ isSupported: false });
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({ isSupported: true, enumerationError: expect.any(String) })
        );
    });

    it('retains capability support when browser access is refused', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(false);
        expect(setStateMock).toHaveBeenCalledWith({
            isSupported: true,
            enumerationError: 'no access',
            accessDenied: false,
        });
    });

    it.each(['NotAllowedError', 'SecurityError'])('publishes a %s rejection as a denied permission', async (name) => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new DOMException('Permission denied', name));
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(setStateMock).toHaveBeenCalledWith({
            isSupported: true,
            enumerationError: 'Permission denied',
            accessDenied: true,
        });
    });

    it('does not classify a denial by its message text', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new DOMException('Permission denied', 'InvalidStateError'));
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(setStateMock).toHaveBeenCalledWith(expect.objectContaining({ accessDenied: false }));
    });

    it('does not publish a denial when the desktop native fallback lists the ports', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([]);

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(setStateMock).not.toHaveBeenCalledWith(expect.objectContaining({ accessDenied: true }));
        expect(setStateMock).toHaveBeenCalledWith(expect.objectContaining({ enumerationError: null }));
    });

    it('should remove the active event listener when the selected input disappears', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const activeInput = {
            onmidimessage: null,
            removeEventListener: vi.fn<(type: string, listener: EventListener) => void>(),
        };
        const activeListener = vi.fn<(event: Event) => void>();
        const mockAccess = {
            inputs: new Map(),
            onstatechange: null as (() => void) | null,
        };
        webMidiRuntime.midiMessageListener = activeListener;
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getActiveInputMock.mockReturnValue(activeInput);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'missing-input',
            enumerationError: null,
        });

        await initWebMidi({ onMidiMessage, onInputReset });
        expect(onInputReset).not.toHaveBeenCalled();
        mockAccess.onstatechange?.();

        expect(activeInput.removeEventListener).toHaveBeenCalledWith('midimessage', activeListener);
        expect(webMidiRuntime.midiMessageListener).toBeNull();
        expect(setActiveInputMock).toHaveBeenCalledWith(null);
        // The unplug resets the input, so the use case's answer runs.
        expect(onInputReset).toHaveBeenCalledOnce();
    });

    it('should auto-select the first available input when the selected one disappears but others remain', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'in-2', name: 'Keyboard' };
        const mockAccess = {
            inputs: new Map([['in-2', input]]),
            onstatechange: null as (() => void) | null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'gone-input',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('gone-input');
        vi.mocked(attachInput).mockClear();

        await initWebMidi({ onMidiMessage, onInputReset });
        mockAccess.onstatechange?.();

        expect(attachInput).toHaveBeenCalledWith({ input, onMidiMessage, onInputReset });
        expect(setStateMock).toHaveBeenCalledWith(
            {
                inputs: [expect.objectContaining({ id: 'in-2' })],
                selectedInputId: 'in-2',
                enumerationError: null,
                enumerationCompleted: true,
            },
            { persistSelection: false }
        );
    });

    it('does not overwrite the saved device preference when the selected input is unplugged', async () => {
        // Unplugging a controller for a second used to rewrite localStorage to
        // whatever enumerated first, and replugging did not restore it.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'in-2', name: 'Other Keyboard' };
        const mockAccess = {
            inputs: new Map([['in-2', input]]),
            onstatechange: null as (() => void) | null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'preferred-input',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('preferred-input');

        await initWebMidi({ onMidiMessage, onInputReset });
        setStateMock.mockClear();
        mockAccess.onstatechange?.();

        const persistedSelectionWrites = setStateMock.mock.calls.filter(
            ([next, options]) => 'selectedInputId' in next && options?.persistSelection !== false
        );
        expect(persistedSelectionWrites).toEqual([]);
    });

    it('restores the saved device when it reappears after a replug', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const preferred = { id: 'preferred-input', name: 'Keyboard' };
        const standIn = { id: 'in-2', name: 'Other Keyboard' };
        const mockAccess = {
            inputs: new Map<string, unknown>([['in-2', standIn]]),
            onstatechange: null as (() => void) | null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        // The session has fallen back to the stand-in; the saved preference is
        // still the device that was unplugged.
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'in-2',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('preferred-input');

        await initWebMidi({ onMidiMessage, onInputReset });
        vi.mocked(attachInput).mockClear();
        setStateMock.mockClear();

        // The preferred device comes back.
        mockAccess.inputs.set('preferred-input', preferred);
        mockAccess.onstatechange?.();

        expect(attachInput).toHaveBeenCalledWith({ input: preferred, onMidiMessage, onInputReset });
        // No `persistSelection: false` — restoring the saved device is a
        // legitimate write of the preference back to itself, into the Web MIDI
        // scheme's namespaced key (#4138).
        expect(setStateMock).toHaveBeenCalledWith(expect.objectContaining({ selectedInputId: 'preferred-input' }), {
            persistSelection: true,
            identityScheme: WEB_MIDI_IDENTITY_SCHEME,
        });
    });

    it('should keep the selected input attached when it still exists on state change', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'in-1', name: 'Keyboard' };
        const mockAccess = {
            inputs: new Map([['in-1', input]]),
            onstatechange: null as (() => void) | null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'in-1',
            enumerationError: null,
        });
        vi.mocked(attachInput).mockClear();

        await initWebMidi({ onMidiMessage, onInputReset });
        vi.mocked(attachInput).mockClear();
        mockAccess.onstatechange?.();

        // selected still exists -> no re-attach, selectedInputId retained
        expect(attachInput).not.toHaveBeenCalled();
        // The selection is unchanged, so this is a no-op re-statement rather
        // than a user choice: it must not rewrite the stored preference.
        expect(setStateMock).toHaveBeenLastCalledWith(
            {
                inputs: [expect.objectContaining({ id: 'in-1' })],
                selectedInputId: 'in-1',
                enumerationError: null,
                enumerationCompleted: true,
            },
            { persistSelection: false }
        );
    });

    it('should return false and warn when MIDI is reported unsupported', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        getStateMock.mockReturnValue({ isSupported: false, inputs: [], selectedInputId: null, enumerationError: null });

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(false);
        expect(requestMidiAccessMock).not.toHaveBeenCalled();
    });

    it('should fall straight through to the native bridge when Web MIDI is unavailable in navigator', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        vi.stubGlobal('navigator', {/* no requestMIDIAccess */});
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([{ index: 0, id: 'native-1', name: 'Native MIDI' }]);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(true);
        expect(setNativeModeMock).toHaveBeenCalledWith(true);

        // restore navigator stub for subsequent tests
        vi.stubGlobal('navigator', { requestMIDIAccess: requestMidiAccessMock });
    });

    it('should return true with no input selection when the native bridge lists zero devices', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([]);

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(true);
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({ inputs: [], isSupported: true, enumerationError: null })
        );
        expect(selectMidiInputNative).not.toHaveBeenCalled();
    });

    it('should report "Unknown Device" for an input whose name is null', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        const input = { id: 'in-1', name: null };
        const mockAccess = {
            inputs: new Map([['in-1', input]]),
            onstatechange: null as (() => void) | null,
        };
        requestMidiAccessMock.mockResolvedValue(mockAccess);
        getMidiAccessMock.mockReturnValue(mockAccess);
        getStateMock.mockReturnValue({ isSupported: true, inputs: [], selectedInputId: null, enumerationError: null });

        await initWebMidi({ onMidiMessage, onInputReset });

        // enumerateInputs defaults a null name to "Unknown Device" and a missing
        // manufacturer to "Unknown". The inputs list is published via its own setState.
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({
                inputs: [expect.objectContaining({ id: 'in-1', name: 'Unknown Device', manufacturer: 'Unknown' })],
                enumerationError: null,
            })
        );
        // Init resolves and attaches, but never writes the preference.
        expect(setStateMock).toHaveBeenCalledWith({ selectedInputId: 'in-1' }, { persistSelection: false });
    });

    it('does not overwrite the saved preference on the native path either', async () => {
        // The saved device is merely unplugged: init falls back to whatever
        // enumerates first but must not adopt the stand-in as the preference.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([{ index: 0, id: 'built-in-1', name: 'Built-in' }]);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'Launchkey 49',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('Launchkey 49');

        await initWebMidi({ onMidiMessage, onInputReset });

        const persistedSelectionWrites = setStateMock.mock.calls.filter(
            ([next, options]) => 'selectedInputId' in next && options?.persistSelection !== false
        );
        expect(persistedSelectionWrites).toEqual([]);
        expect(selectMidiInputNative).toHaveBeenCalledWith({
            portIndex: 0,
            portName: 'Built-in',
            onMidiMessage,
            onInputReset,
        });
    });

    it('re-opens the saved native device after the enumeration order changes', async () => {
        // A preference keyed on the enumeration position resolves to whichever
        // instrument now holds the slot; keyed on the port it follows the
        // device. A legacy name id resolves through the name fallback onto the
        // port's stable id.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([
            { index: 0, id: '100', name: 'Built-in' },
            { index: 1, id: '101', name: 'Launchkey' },
        ]);
        getStateMock.mockReturnValue({
            isSupported: true,
            inputs: [],
            selectedInputId: 'Launchkey',
            enumerationError: null,
        });
        readPersistedInputIdMock.mockReturnValue('Launchkey');

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(selectMidiInputNative).toHaveBeenCalledWith({
            portIndex: 1,
            portName: 'Launchkey',
            onMidiMessage,
            onInputReset,
        });
        expect(setStateMock).toHaveBeenCalledWith({ selectedInputId: '101' }, { persistSelection: false });
    });

    it('settles a persisted enumeration index onto the fallback port instead of grabbing that port', async () => {
        // Ids persisted before identity moved off the index are bare numbers.
        // Resolving one against the current list would hand the user a device
        // they never chose; it resolves to nothing, opens the fallback, and is
        // settled onto the fallback's id in exactly one write.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([
            { index: 0, id: '100', name: 'Built-in' },
            { index: 1, id: '101', name: 'Launchkey' },
        ]);
        getStateMock.mockReturnValue({ isSupported: true, inputs: [], selectedInputId: '1', enumerationError: null });
        readPersistedInputIdMock.mockReturnValue('1');

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(selectMidiInputNative).toHaveBeenCalledWith({
            portIndex: 0,
            portName: 'Built-in',
            onMidiMessage,
            onInputReset,
        });
        const persistedSelectionWrites = setStateMock.mock.calls.filter(
            ([next, options]) => 'selectedInputId' in next && options?.persistSelection !== false
        );
        expect(persistedSelectionWrites).toEqual([]);
    });

    it('keeps MIDI alive when the startup port refuses to open', async () => {
        // The enumeration succeeded and was published; one port failing to
        // open must not flip the whole surface to unsupported — that renders
        // "MIDI not supported" with no Refresh button and no recovery short of
        // an app restart.
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([{ index: 0, id: 'built-in-1', name: 'Built-in' }]);
        vi.mocked(selectMidiInputNative).mockRejectedValueOnce(new Error('device busy'));

        const result = await initWebMidi({ onMidiMessage, onInputReset });

        expect(result).toBe(true);
        expect(setStateMock).not.toHaveBeenCalledWith({ isSupported: false });
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({ isSupported: true, inputs: [expect.objectContaining({ id: 'built-in-1' })] })
        );
    });

    it('publishes native inputs under their stable ids', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([
            { index: 0, id: '817', name: 'MPK Mini' },
            { index: 1, id: '254', name: 'MPK Mini' },
        ]);

        await initWebMidi({ onMidiMessage, onInputReset });

        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({
                inputs: [
                    { id: '817', name: 'MPK Mini', manufacturer: 'System' },
                    { id: '254', name: 'MPK Mini', manufacturer: 'System' },
                ],
                isSupported: true,
                enumerationError: null,
            })
        );
    });

    it('keeps MIDI supported with a retryable enumeration error, then clears it on a successful retry', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);

        let currentState = {
            isSupported: true,
            inputs: [] as unknown[],
            selectedInputId: null as string | null,
            enumerationError: null as string | null,
        };
        getStateMock.mockImplementation(() => currentState);
        setStateMock.mockImplementation((next: Record<string, unknown>) => {
            currentState = { ...currentState, ...next };
        });

        vi.mocked(desktopInvoke).mockRejectedValueOnce(new Error('native port closed'));

        const firstResult = await initWebMidi({ onMidiMessage, onInputReset });

        expect(firstResult).toBe(false);
        expect(selectMidiInputNative).not.toHaveBeenCalled();
        expect(setStateMock).not.toHaveBeenCalledWith({ isSupported: false });
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({ isSupported: true, enumerationError: expect.any(String) })
        );
        expect(getStateMock()).toMatchObject({ isSupported: true, enumerationError: expect.any(String) });

        vi.mocked(desktopInvoke).mockResolvedValue([{ index: 0, id: 'native-1', name: 'Native MIDI' }]);

        const secondResult = await initWebMidi({ onMidiMessage, onInputReset });

        expect(secondResult).toBe(true);
        expect(setStateMock).toHaveBeenCalledWith(
            expect.objectContaining({
                inputs: [expect.objectContaining({ id: 'native-1', name: 'Native MIDI' })],
                isSupported: true,
                enumerationError: null,
            })
        );
    });

    it('ignores a stale native enumeration failure after a newer init succeeds', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);

        let currentState = {
            isSupported: true,
            inputs: [] as unknown[],
            selectedInputId: null as string | null,
            enumerationError: null as string | null,
        };
        getStateMock.mockImplementation(() => currentState);
        setStateMock.mockImplementation((next: Record<string, unknown>) => {
            currentState = { ...currentState, ...next };
        });

        let rejectFirst!: (reason: Error) => void;
        const firstInvoke = new Promise<never>((_resolve, reject) => {
            rejectFirst = reject;
        });
        vi.mocked(desktopInvoke)
            .mockImplementationOnce(() => firstInvoke)
            .mockResolvedValueOnce([{ index: 0, id: 'native-1', name: 'Native MIDI' }]);

        const firstInit = initWebMidi({ onMidiMessage, onInputReset });
        await vi.waitFor(() => {
            expect(desktopInvoke).toHaveBeenCalledWith('list_midi_inputs');
        });
        const secondResult = await initWebMidi({ onMidiMessage, onInputReset });

        expect(secondResult).toBe(true);
        expect(getStateMock()).toMatchObject({
            enumerationError: null,
            inputs: [expect.objectContaining({ id: 'native-1', name: 'Native MIDI' })],
        });

        rejectFirst(new Error('native port closed'));
        const firstResult = await firstInit;

        expect(firstResult).toBe(false);
        expect(getStateMock()).toMatchObject({
            isSupported: true,
            enumerationError: null,
            inputs: [expect.objectContaining({ id: 'native-1', name: 'Native MIDI' })],
        });
        expect(setStateMock).not.toHaveBeenCalledWith({ isSupported: false });
        expect(setStateMock).not.toHaveBeenCalledWith(
            expect.objectContaining({ enumerationError: expect.any(String) })
        );
    });

    it('does not overwrite selectedInputId when a stale native open completes after a newer init', async () => {
        const onMidiMessage = vi.fn<(event: WebMidiInputMessage) => void>();
        requestMidiAccessMock.mockRejectedValue(new Error('no access'));
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue([
            { index: 0, id: '100', name: 'Built-in' },
            { index: 1, id: '101', name: 'Launchkey' },
        ]);

        let currentState = {
            isSupported: true,
            inputs: [] as unknown[],
            selectedInputId: null as string | null,
            enumerationError: null as string | null,
        };
        getStateMock.mockImplementation(() => currentState);
        setStateMock.mockImplementation((next: Record<string, unknown>) => {
            currentState = { ...currentState, ...next };
        });

        let resolveFirstOpen!: () => void;
        const firstOpen = new Promise<void>((resolve) => {
            resolveFirstOpen = resolve;
        });
        vi.mocked(selectMidiInputNative).mockImplementation(({ portIndex }) => {
            if (portIndex === 0) {
                return firstOpen;
            }
            return Promise.resolve();
        });

        readPersistedInputIdMock.mockReturnValue(null);

        const firstInit = initWebMidi({ onMidiMessage, onInputReset });
        await vi.waitFor(() => {
            expect(selectMidiInputNative).toHaveBeenCalledWith(
                expect.objectContaining({ portIndex: 0, portName: 'Built-in', onMidiMessage, onInputReset })
            );
        });

        readPersistedInputIdMock.mockReturnValue('Launchkey');
        const secondResult = await initWebMidi({ onMidiMessage, onInputReset });

        expect(secondResult).toBe(true);
        expect(getStateMock()).toMatchObject({ selectedInputId: '101' });

        resolveFirstOpen();
        await firstInit;

        expect(getStateMock()).toMatchObject({ selectedInputId: '101' });
        expect(setStateMock).not.toHaveBeenCalledWith({ selectedInputId: 'built-in-1' }, { persistSelection: false });
    });
});
