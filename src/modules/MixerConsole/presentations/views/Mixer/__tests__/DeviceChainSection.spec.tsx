import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { DeviceChainSection } from '../DeviceChainSection';

import type { Device, Track } from '../../../../models/TrackViewTypes';

// Minimal local stand-in for Arrangement's PluginDescriptor — this module must not deep-import
// another module's models; only the fields the component reads.
type PluginStub = { id: string; name: string };

const mocks = vi.hoisted(() => ({
    selectTrack: vi.fn(),
    selectDevice: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAddDeviceAction: vi.fn(() => Promise.resolve({ status: 'applied', deviceId: 'device-added' })),
    executeRemoveDeviceAction: vi.fn(() => Promise.resolve({ status: 'applied' })),
    compileReorderDevicesAction: vi.fn(),
    getPlatformPlugins: vi.fn<() => PluginStub[]>(() => []),
    openInspector: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('#/modules/Arrangement/useCases', () => ({
    selectTrack: mocks.selectTrack,
    selectDevice: mocks.selectDevice,
    compileReorderDevicesAction: mocks.compileReorderDevicesAction,
    executeAddDeviceAction: mocks.executeAddDeviceAction,
    executeRemoveDeviceAction: mocks.executeRemoveDeviceAction,
    getPlatformPlugins: mocks.getPlatformPlugins,
    previewMidiFxParam: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    isAppActionCommittedError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    resetActionReplayAuthority: () => {
        throw new Error('Unexpected replay-authority reset in this device UI fixture');
    },
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: mocks.executeUserAppAction,
    pushUndoEntry: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    openInspector: mocks.openInspector,
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    midiFx: [],
};

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
    id: 'dev-1',
    name: 'Delay',
    type: 'delay',
    bypassed: false,
    parameterValues: {},
    ...overrides,
});

const threeDevices = (): Device[] => [
    makeDevice({ id: 'dev-1', name: 'Delay' }),
    makeDevice({ id: 'dev-2', name: 'Chorus' }),
    makeDevice({ id: 'dev-3', name: 'EQ' }),
];

const threeDevicesWithout = (...ids: string[]): Device[] => threeDevices().filter((device) => !ids.includes(device.id));

const arpeggiator: Track['midiFx'][number] = {
    id: 'fx1',
    name: 'Arpeggiator',
    type: 'arp',
    bypassed: false,
    parameterValues: {},
};

/** A MIDI track whose one device follows its MIDI effects in the list. */
const midiTrack = (midiFx: Track['midiFx']): Track => ({
    ...baseTrack,
    kind: 'midi',
    midiFx,
    devices: [makeDevice()],
});

const row = (name: string): HTMLElement => screen.getByRole('button', { name });

const openRowMenu = (name: string): void => {
    fireEvent.contextMenu(row(name));
};

const chooseInRowMenu = (name: string, entry: string): void => {
    openRowMenu(name);
    fireEvent.click(screen.getByRole('menuitem', { name: entry }));
};

const chooseInKeyboardRowMenu = (name: string, entry: string): void => {
    row(name).focus();
    fireEvent.keyDown(row(name), { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: entry }));
};

const openAddMenu = (trackName: string): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name: `Add effect to ${trackName}` }), {
        button: 0,
        ctrlKey: false,
    });
};

describe('DeviceChainSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getPlatformPlugins.mockReturnValue([]);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('selects the track and opens the inspector when a device is clicked', () => {
        const track: Track = { ...baseTrack, id: 'track-5', devices: [makeDevice()] };
        render(<DeviceChainSection track={track} />);

        fireEvent.click(screen.getByText('Delay').closest('button')!);

        expect(mocks.selectTrack).toHaveBeenCalledWith('track-5');
        expect(mocks.openInspector).toHaveBeenCalledTimes(1);
    });

    it('selects the clicked device so the inspector shows it, not just the track', () => {
        const track: Track = {
            ...baseTrack,
            devices: [makeDevice({ id: 'dev-1', name: 'Delay' }), makeDevice({ id: 'dev-2', name: 'Chorus' })],
        };
        render(<DeviceChainSection track={track} />);

        fireEvent.click(screen.getByText('Chorus').closest('button')!);

        expect(mocks.selectDevice).toHaveBeenCalledExactlyOnceWith('dev-2');
    });

    it('toggles bypass on double-click through the action boundary', () => {
        const track: Track = { ...baseTrack, devices: [makeDevice({ id: 'dev-9', bypassed: false })] };
        render(<DeviceChainSection track={track} />);

        fireEvent.doubleClick(screen.getByText('Delay').closest('button')!);

        // The bypassDevice action is undoable; a raw use-case write would never
        // enter history.
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassDevice',
            payload: { deviceId: 'dev-9', bypassed: true },
        });
    });

    it('consumes the removeDevice outcome from its menu', () => {
        const track: Track = { ...baseTrack, devices: [makeDevice({ id: 'dev-9', name: 'Chorus' })] };
        render(<DeviceChainSection track={track} />);

        chooseInRowMenu('Chorus', 'Remove');

        expect(mocks.executeRemoveDeviceAction).toHaveBeenCalledWith('dev-9');
        expect(mocks.executeUserAppAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'removeDevice' }));
    });

    it('routes a device rack drag through the compiled reorder action', () => {
        const track: Track = {
            ...baseTrack,
            devices: [makeDevice({ id: 'dev-1', name: 'Delay' }), makeDevice({ id: 'dev-2', name: 'EQ' })],
        };
        const action = { type: 'reorderDevices', payload: { trackId: 'track-1' } };
        mocks.compileReorderDevicesAction.mockReturnValue(action);
        render(<DeviceChainSection track={track} />);

        const dragged = screen.getByText('Delay').closest('button');
        const target = screen.getByText('EQ').closest('button');
        if (!dragged || !target) {
            throw new Error('expected device rack buttons');
        }
        const dataTransfer = {
            effectAllowed: '',
            dropEffect: '',
            getData: vi.fn(() => 'dev-1'),
            setData: vi.fn(),
        };

        fireEvent.dragStart(dragged, { dataTransfer });
        fireEvent.drop(target, { dataTransfer });

        expect(mocks.compileReorderDevicesAction).toHaveBeenCalledWith('track-1', 'dev-1', 'dev-2');
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith(action);
    });

    it('lists built-in plugins and MIDI FX from the plus button, dispatches the addDevice action on choice, and closes on Escape without dispatching', () => {
        mocks.getPlatformPlugins.mockReturnValue([{ id: 'plug-1', name: 'Delay Line' }]);
        const track: Track = { ...baseTrack, id: 'track-7' };
        render(<DeviceChainSection track={track} />);

        expect(screen.queryByRole('menuitem', { name: 'Delay Line' })).not.toBeInTheDocument();
        openAddMenu('Track 1');

        expect(screen.getByRole('group', { name: 'Effects' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'MIDI effects' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Delay Line' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Chord Generator' })).toBeInTheDocument();

        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        expect(screen.queryByRole('menuitem', { name: 'Delay Line' })).not.toBeInTheDocument();
        expect(mocks.executeAddDeviceAction).not.toHaveBeenCalled();

        openAddMenu('Track 1');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delay Line' }));

        // By id, not by the label of the entry: `addDevice` matches on name
        // *or* id, and three catalog names are carried by two plugins each. The
        // guarded dispatch door consumes a committed-degraded runtime outcome
        // instead of leaking it as an unhandled rejection.
        expect(mocks.executeAddDeviceAction).toHaveBeenCalledWith('track-7', 'plug-1');
        expect(screen.queryByRole('menuitem', { name: 'Delay Line' })).not.toBeInTheDocument();

        // The MIDI FX entry passes the factory NAME (its id is not a catalog
        // device type), exactly as the raw call did.
        openAddMenu('Track 1');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Chord Generator' }));
        expect(mocks.executeAddDeviceAction).toHaveBeenLastCalledWith('track-7', 'Chord Generator');
    });

    it('adds a MIDI effect slot of the chosen type on a MIDI track', () => {
        const track: Track = { ...baseTrack, id: 'midi-7', kind: 'midi', midiFx: [] };
        render(<DeviceChainSection track={track} />);

        expect(screen.queryByRole('menuitem', { name: 'Velocity' })).not.toBeInTheDocument();
        openAddMenu('Track 1');
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();

        openAddMenu('Track 1');
        expect(screen.getByRole('menuitem', { name: 'Arpeggiator' })).toBeInTheDocument();
        expect(screen.getByRole('menuitem', { name: 'Probability' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Velocity' }));

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addMidiFx',
            payload: { trackId: 'midi-7', fxType: 'velocity', name: 'Velocity' },
        });
        expect(screen.queryByRole('menuitem', { name: 'Velocity' })).not.toBeInTheDocument();
    });

    it.each([
        {
            what: 'a reorder',
            change: () => chooseInRowMenu('Chorus', 'Move Up'),
            message: 'The device could not be moved in the project.',
        },
        {
            what: 'a device bypass',
            change: () => fireEvent.doubleClick(row('Chorus')),
            message: 'The device bypass could not be changed in the project.',
        },
        {
            what: 'adding a MIDI effect',
            change: () => {
                openAddMenu('Track 1');
                fireEvent.click(screen.getByRole('menuitem', { name: 'Velocity' }));
            },
            message: 'The MIDI effect could not be added to the project.',
        },
    ])('reports and logs $what that fails before it is committed', async ({ change, message }) => {
        const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
        const failure = new Error('The storage refused the write.');
        mocks.compileReorderDevicesAction.mockReturnValue({ type: 'reorderDevices', payload: { trackId: 'track-1' } });
        mocks.executeUserAppAction.mockRejectedValueOnce(failure);
        render(<DeviceChainSection track={{ ...baseTrack, kind: 'midi', devices: threeDevices() }} />);

        change();

        await vi.waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(message, 'error');
        });
        expect(errorLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cause: failure }));
        errorLog.mockRestore();
    });

    it('offers no MIDI effect slot types on a track that is not MIDI', () => {
        render(<DeviceChainSection track={baseTrack} />);

        openAddMenu('Track 1');

        expect(screen.queryByRole('menuitem', { name: 'Arpeggiator' })).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Velocity' })).not.toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Probability' })).not.toBeInTheDocument();
    });

    it('opens a device row menu with Shift+F10 and inspects the device from it', () => {
        const track: Track = { ...baseTrack, devices: [makeDevice({ id: 'dev-9', name: 'Chorus' })] };
        render(<DeviceChainSection track={track} />);

        row('Chorus').focus();
        fireEvent.keyDown(row('Chorus'), { key: 'F10', shiftKey: true });
        expect(screen.getByRole('menu', { name: 'Chorus actions' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Inspector' }));

        expect(mocks.selectDevice).toHaveBeenCalledWith('dev-9');
        expect(mocks.openInspector).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('menu', { name: 'Chorus actions' })).not.toBeInTheDocument();
        expect(row('Chorus')).toHaveFocus();
    });

    it('says that a bypassed device row is bypassed and offers to enable it', () => {
        const track: Track = { ...baseTrack, devices: [makeDevice({ id: 'dev-9', name: 'Chorus', bypassed: true })] };
        render(<DeviceChainSection track={track} />);

        expect(row('Chorus')).toHaveAccessibleDescription('Bypassed');
        chooseInRowMenu('Chorus', 'Enable');

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'bypassDevice',
            payload: { deviceId: 'dev-9', bypassed: false },
        });
    });

    it('moves a device up and down from its menu through the reorder action that dragging uses', async () => {
        const action = { type: 'reorderDevices', payload: { trackId: 'track-1' } };
        mocks.compileReorderDevicesAction.mockReturnValue(action);
        render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        chooseInRowMenu('Chorus', 'Move Up');
        expect(mocks.compileReorderDevicesAction).toHaveBeenLastCalledWith('track-1', 'dev-2', 'dev-1');
        await vi.waitFor(() => {
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });
        chooseInRowMenu('Chorus', 'Move Down');
        expect(mocks.compileReorderDevicesAction).toHaveBeenLastCalledWith('track-1', 'dev-2', 'dev-3');
        expect(mocks.executeUserAppAction).toHaveBeenCalledTimes(2);
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith(action);
    });

    it('disables the move that would leave the chain', () => {
        render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        openRowMenu('Delay');
        expect(screen.getByRole('menuitem', { name: 'Move Up' })).toBeDisabled();
        expect(screen.getByRole('menuitem', { name: 'Move Down' })).toBeEnabled();
        fireEvent.keyDown(document, { key: 'Escape' });

        openRowMenu('EQ');
        expect(screen.getByRole('menuitem', { name: 'Move Up' })).toBeEnabled();
        expect(screen.getByRole('menuitem', { name: 'Move Down' })).toBeDisabled();
    });

    it.each([
        { removed: 'Chorus', removedId: 'dev-2', focused: 'EQ' },
        { removed: 'EQ', removedId: 'dev-3', focused: 'Chorus' },
    ])('moves focus to $focused after removing $removed from the keyboard', ({ removed, removedId, focused }) => {
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        chooseInKeyboardRowMenu(removed, 'Remove');
        rerender(<DeviceChainSection track={{ ...baseTrack, devices: threeDevicesWithout(removedId) }} />);

        expect(row(focused)).toHaveFocus();
    });

    it('moves focus to the plus button after removing the only insert from the keyboard', () => {
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: [makeDevice()] }} />);

        chooseInKeyboardRowMenu('Delay', 'Remove');
        rerender(<DeviceChainSection track={baseTrack} />);

        expect(screen.getByRole('button', { name: 'Add effect to Track 1' })).toHaveFocus();
    });

    it('forgets a pointer removal that was refused when the row later leaves from outside', async () => {
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        chooseInRowMenu('Chorus', 'Remove');
        // The removal settles with the row still in place.
        await act(() => Promise.resolve());
        expect(row('Chorus')).toHaveFocus();
        rerender(<DeviceChainSection track={{ ...baseTrack, devices: threeDevicesWithout('dev-2') }} />);

        expect(row('EQ')).toHaveFocus();
    });

    it.each([
        { holder: 'the row', hold: () => row('Chorus').focus() },
        { holder: 'its menu', hold: () => openRowMenu('Chorus') },
    ])('hands the focus to the next row when a row leaves from outside while $holder holds it', ({ hold }) => {
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        hold();
        rerender(<DeviceChainSection track={{ ...baseTrack, devices: threeDevicesWithout('dev-2') }} />);

        expect(row('EQ')).toHaveFocus();
    });

    it('hands the focus past the rows that leave together with the focused one', () => {
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        row('Chorus').focus();
        rerender(<DeviceChainSection track={{ ...baseTrack, devices: threeDevicesWithout('dev-2', 'dev-3') }} />);

        expect(row('Delay')).toHaveFocus();
    });

    it('leaves the focus where it is when a row without it leaves', () => {
        const section = (devices: Device[]) => (
            <>
                <input aria-label="Elsewhere" />
                <DeviceChainSection track={{ ...baseTrack, devices }} />
            </>
        );
        const { rerender } = render(section(threeDevices()));

        screen.getByRole('textbox', { name: 'Elsewhere' }).focus();
        rerender(section(threeDevicesWithout('dev-2')));
        expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();

        row('EQ').focus();
        rerender(section(threeDevicesWithout('dev-1', 'dev-2')));
        expect(row('EQ')).toHaveFocus();
    });

    it.each([
        { holder: 'the row', hold: () => row('Arpeggiator').focus() },
        { holder: 'its menu', hold: () => openRowMenu('Arpeggiator') },
        {
            holder: 'its parameter editor',
            hold: () => {
                fireEvent.click(row('Arpeggiator'));
                screen.getByRole('slider', { name: /Arpeggiator 1 rate/i }).focus();
            },
        },
    ])('hands the focus on when a MIDI effect leaves from outside while $holder holds it', ({ hold }) => {
        vi.useFakeTimers();
        const { rerender } = render(<DeviceChainSection track={midiTrack([arpeggiator])} />);

        hold();
        rerender(<DeviceChainSection track={midiTrack([])} />);
        // The editor settles its own focus a timer later.
        act(() => {
            vi.runOnlyPendingTimers();
        });

        expect(row('Delay')).toHaveFocus();
    });

    it.each([
        {
            insert: 'a device',
            name: 'Delay',
            before: { ...baseTrack, devices: [makeDevice()] },
            after: { ...baseTrack, devices: [makeDevice({ bypassed: true })] },
        },
        {
            insert: 'a MIDI effect',
            name: 'Arpeggiator',
            before: midiTrack([arpeggiator]),
            after: midiTrack([{ ...arpeggiator, bypassed: true }]),
        },
    ])('keeps the focus in the menu of $insert that is bypassed from outside', ({ name, before, after }) => {
        const { rerender } = render(<DeviceChainSection track={before} />);

        openRowMenu(name);
        screen.getByRole('menuitem', { name: 'Bypass' }).focus();
        rerender(<DeviceChainSection track={after} />);

        expect(screen.getByRole('menuitem', { name: 'Enable' })).toHaveFocus();
    });

    it.each([
        { control: 'the plus button', reach: () => screen.getByRole('button', { name: 'Add effect to Track 1' }) },
        {
            control: 'a parameter editor',
            reach: () => {
                fireEvent.click(row('Arpeggiator'));
                return screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });
            },
        },
    ])('keeps a context menu asked for on $control from the strip around it', ({ reach }) => {
        const onStripContextMenu = vi.fn();
        const onStripKeyDown = vi.fn();
        render(
            <div onContextMenu={onStripContextMenu} onKeyDown={onStripKeyDown}>
                <DeviceChainSection track={midiTrack([arpeggiator])} />
            </div>
        );
        const control = reach();

        expect(fireEvent.contextMenu(control)).toBe(false);
        expect(fireEvent.keyDown(control, { key: 'ContextMenu' })).toBe(false);
        expect(fireEvent.keyDown(control, { key: 'F10', shiftKey: true })).toBe(false);
        expect(onStripContextMenu).not.toHaveBeenCalled();
        expect(onStripKeyDown).not.toHaveBeenCalled();

        fireEvent.keyDown(control, { key: 'a' });
        expect(onStripKeyDown).toHaveBeenCalledTimes(1);
    });

    it('tells a row has more actions, by right-click and by Shift+F10', () => {
        render(<DeviceChainSection track={{ ...baseTrack, devices: [makeDevice()] }} />);

        expect(row('Delay')).toHaveAttribute('aria-keyshortcuts', 'Shift+F10 Delete Backspace');
        expect(row('Delay')).toHaveAttribute(
            'title',
            'Delay — click to inspect, double-click to bypass, right-click for more actions'
        );
    });

    it('keeps the events of a row, its menu and the add menu away from the strip around them', () => {
        const onStripEvent = vi.fn();
        render(
            <div onClick={onStripEvent} onContextMenu={onStripEvent} onDoubleClick={onStripEvent}>
                <DeviceChainSection track={{ ...baseTrack, devices: [makeDevice()] }} />
            </div>
        );

        fireEvent.click(row('Delay'));
        fireEvent.doubleClick(row('Delay'));
        chooseInRowMenu('Delay', 'Bypass');
        openAddMenu('Track 1');
        fireEvent.click(screen.getByRole('menuitem', { name: 'Chord Generator' }));

        expect(onStripEvent).not.toHaveBeenCalled();
    });

    it('disambiguates duplicate devices by chain position while keeping unique names plain and visible text unchanged', () => {
        const devices: Device[] = [
            makeDevice({ id: 'dev-1', name: 'Gate', type: 'gate' }),
            makeDevice({ id: 'dev-2', name: 'Delay', type: 'delay' }),
            makeDevice({ id: 'dev-3', name: 'Chorus', type: 'chorus' }),
            makeDevice({ id: 'dev-4', name: 'Delay', type: 'delay' }),
        ];
        render(<DeviceChainSection track={{ ...baseTrack, devices }} />);

        expect(row('Gate')).toBeInTheDocument();
        expect(row('Chorus')).toBeInTheDocument();
        expect(row('Delay, insert 2')).toBeInTheDocument();
        expect(row('Delay, insert 4')).toBeInTheDocument();
        expect(screen.getAllByText('Delay')).toHaveLength(2);
        expect(row('Delay, insert 2').getAttribute('title')).toMatch(/^Delay, insert 2 — /);
        expect(row('Delay, insert 4').getAttribute('title')).toMatch(/^Delay, insert 4 — /);

        openRowMenu('Delay, insert 2');
        expect(screen.getByRole('menu', { name: 'Delay, insert 2 actions' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });

        openRowMenu('Delay, insert 4');
        expect(screen.getByRole('menu', { name: 'Delay, insert 4 actions' })).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });
    });

    it('targets the specific duplicate device on click, double-click bypass, and menu remove', () => {
        const devices: Device[] = [
            makeDevice({ id: 'dev-1', name: 'Gate', type: 'gate' }),
            makeDevice({ id: 'dev-2', name: 'Delay', type: 'delay' }),
            makeDevice({ id: 'dev-3', name: 'Chorus', type: 'chorus' }),
            makeDevice({ id: 'dev-4', name: 'Delay', type: 'delay' }),
        ];
        render(<DeviceChainSection track={{ ...baseTrack, devices }} />);

        const fourthRow = row('Delay, insert 4');
        fireEvent.click(fourthRow);
        expect(mocks.selectDevice).toHaveBeenLastCalledWith('dev-4');

        fireEvent.doubleClick(fourthRow);
        expect(mocks.executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'bypassDevice',
            payload: { deviceId: 'dev-4', bypassed: true },
        });

        chooseInRowMenu('Delay, insert 4', 'Remove');
        expect(mocks.executeRemoveDeviceAction).toHaveBeenLastCalledWith('dev-4');
    });

    it('keeps renamed devices plain without insert numbers', () => {
        const devices: Device[] = [
            makeDevice({ id: 'dev-1', name: 'Warm Delay', type: 'delay' }),
            makeDevice({ id: 'dev-2', name: 'Delay', type: 'delay' }),
        ];
        render(<DeviceChainSection track={{ ...baseTrack, devices }} />);

        expect(row('Warm Delay')).toBeInTheDocument();
        expect(row('Delay')).toBeInTheDocument();
    });

    it('updates duplicate device accessible names automatically when reordered', () => {
        const initial: Device[] = [
            makeDevice({ id: 'dev-1', name: 'Gate', type: 'gate' }),
            makeDevice({ id: 'dev-2', name: 'Delay', type: 'delay' }),
            makeDevice({ id: 'dev-3', name: 'Chorus', type: 'chorus' }),
            makeDevice({ id: 'dev-4', name: 'Delay', type: 'delay' }),
        ];
        const reordered: Device[] = [
            makeDevice({ id: 'dev-2', name: 'Delay', type: 'delay' }),
            makeDevice({ id: 'dev-1', name: 'Gate', type: 'gate' }),
            makeDevice({ id: 'dev-4', name: 'Delay', type: 'delay' }),
            makeDevice({ id: 'dev-3', name: 'Chorus', type: 'chorus' }),
        ];
        const { rerender } = render(<DeviceChainSection track={{ ...baseTrack, devices: initial }} />);
        expect(row('Delay, insert 2')).toBeInTheDocument();
        expect(row('Delay, insert 4')).toBeInTheDocument();

        rerender(<DeviceChainSection track={{ ...baseTrack, devices: reordered }} />);
        expect(row('Delay, insert 1')).toBeInTheDocument();
        expect(row('Delay, insert 3')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delay, insert 2' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delay, insert 4' })).not.toBeInTheDocument();
    });

    it('numbers duplicate MIDI effects separately from duplicate devices even when they share a name', () => {
        const track: Track = {
            ...baseTrack,
            kind: 'midi',
            midiFx: [
                { ...arpeggiator, id: 'fx-1', name: 'Arpeggiator' },
                { ...arpeggiator, id: 'fx-2', name: 'Arpeggiator' },
            ],
            devices: [
                makeDevice({ id: 'dev-1', name: 'Arpeggiator', type: 'arp' }),
                makeDevice({ id: 'dev-2', name: 'Arpeggiator', type: 'arp' }),
            ],
        };
        render(<DeviceChainSection track={track} />);

        expect(row('Arpeggiator, MIDI effect 1')).toBeInTheDocument();
        expect(row('Arpeggiator, MIDI effect 2')).toBeInTheDocument();
        expect(row('Arpeggiator, insert 1')).toBeInTheDocument();
        expect(row('Arpeggiator, insert 2')).toBeInTheDocument();
    });
});
