import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    selectTrack: mocks.selectTrack,
    selectDevice: mocks.selectDevice,
    compileReorderDevicesAction: mocks.compileReorderDevicesAction,
    executeAddDeviceAction: mocks.executeAddDeviceAction,
    executeRemoveDeviceAction: mocks.executeRemoveDeviceAction,
    getPlatformPlugins: mocks.getPlatformPlugins,
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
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

const row = (name: string): HTMLElement => screen.getByRole('button', { name });

const openRowMenu = (name: string): void => {
    fireEvent.contextMenu(row(name));
};

const chooseInRowMenu = (name: string, entry: string): void => {
    openRowMenu(name);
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

    it('moves a device up and down from its menu through the reorder action that dragging uses', () => {
        const action = { type: 'reorderDevices', payload: { trackId: 'track-1' } };
        mocks.compileReorderDevicesAction.mockReturnValue(action);
        render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        chooseInRowMenu('Chorus', 'Move Up');
        expect(mocks.compileReorderDevicesAction).toHaveBeenLastCalledWith('track-1', 'dev-2', 'dev-1');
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
        { removed: 'Chorus', focused: 'EQ' },
        { removed: 'EQ', focused: 'Chorus' },
    ])('moves focus to $focused after removing $removed', ({ removed, focused }) => {
        render(<DeviceChainSection track={{ ...baseTrack, devices: threeDevices() }} />);

        chooseInRowMenu(removed, 'Remove');

        expect(row(focused)).toHaveFocus();
    });

    it('moves focus to the plus button after removing the only insert', () => {
        render(<DeviceChainSection track={{ ...baseTrack, devices: [makeDevice()] }} />);

        chooseInRowMenu('Delay', 'Remove');

        expect(screen.getByRole('button', { name: 'Add effect to Track 1' })).toHaveFocus();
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
});
