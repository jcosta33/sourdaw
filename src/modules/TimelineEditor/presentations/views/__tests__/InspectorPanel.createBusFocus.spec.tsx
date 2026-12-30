import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { appendTrack, trackStore } from '#/modules/Arrangement/stores';

import { InspectorPanel } from '../InspectorPanel';

import type { Track } from '../../../models/TrackViewTypes';
import type { AppAction } from '#/utils/handlerContract';

const mockExecuteUserAppAction = vi.fn<(action: AppAction) => Promise<void>>();

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: (action: AppAction) => mockExecuteUserAppAction(action),
}));
vi.mock('../Inspector/ClipInspector', () => ({ ClipInspector: () => null }));
vi.mock('../Inspector/DeviceInspector', () => ({ DeviceInspector: () => null }));
// The panel, its keyed track switch and the sends are real; the other sections are left out.
vi.mock('../Inspector/TrackInspector', async () => {
    const { SendsEditor } = await import('../Inspector/SendsEditor');
    return { TrackInspector: ({ track }: { track: Track }) => <SendsEditor track={track} /> };
});

const source: Track = {
    id: 'track-1',
    name: 'Kick',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 100,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};
const reverb: Track = { ...source, id: 'bus-reverb', name: 'Reverb', kind: 'bus' };

const writeProject = (tracks: Track[]): void => {
    trackStore.set({ tracks, selectedTrackId: source.id, ghostClips: [] });
};

/** What making a bus does to the project: the bus is added and selected. */
const makeBus = (busId: string): void => {
    appendTrack({ ...source, id: busId, name: 'Bus 1', kind: 'bus' });
};

const readBusId = (action: AppAction | undefined): string => {
    if (action?.type !== 'createBus' || action.payload.busId === undefined) {
        throw new TypeError('No bus id was dispatched');
    }
    return action.payload.busId;
};

/** Holds the bus back until the returned call, as a slow write does. */
const holdTheBus = (): (() => Promise<void>) => {
    let land: () => void = () => undefined;
    mockExecuteUserAppAction.mockImplementationOnce(
        (action) =>
            new Promise<void>((resolve) => {
                land = () => {
                    makeBus(readBusId(action));
                    resolve();
                };
            })
    );
    return () => act(async () => land());
};

const addKey = (): HTMLElement => screen.getByRole('button', { name: 'Add send' });

/** Lets a closed menu hand focus back, which it does on a timer. */
const settle = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const openAddMenu = (): void => {
    fireEvent.pointerDown(addKey(), { button: 0, ctrlKey: false });
};

/** A click counts no presses when a key made it, which is what `fireEvent` sends unless told otherwise. */
const createFromMenu = async (click?: MouseEventInit): Promise<void> => {
    openAddMenu();
    await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Create Bus' }), click);
    });
};

const createFromEmptyState = async (click?: MouseEventInit): Promise<void> => {
    const key = screen.getByRole('button', { name: 'Create Bus' });
    key.focus();
    await act(async () => {
        fireEvent.click(key, click);
    });
};

const places = [
    { place: 'the add menu', tracks: [source, reverb], create: createFromMenu },
    { place: 'the empty state', tracks: [source], create: createFromEmptyState },
];

describe('InspectorPanel focus after Create Bus', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockExecuteUserAppAction.mockResolvedValue(undefined);
    });

    it.each(places)('moves focus to the new bus add key from $place', async ({ tracks, create }) => {
        writeProject(tracks);
        mockExecuteUserAppAction.mockImplementationOnce((action) => {
            makeBus(readBusId(action));
            return Promise.resolve();
        });
        render(<InspectorPanel />);

        await create();
        await settle();

        expect(trackStore.value?.selectedTrackId).not.toBe(source.id);
        expect(addKey()).toHaveFocus();
    });

    it.each(places)('does the same when the bus from $place lands late', async ({ tracks, create }) => {
        writeProject(tracks);
        const land = holdTheBus();
        render(<InspectorPanel />);
        await create();
        await settle();
        const oldKey = screen.queryByRole('button', { name: 'Add send' });

        await land();

        expect(addKey()).not.toBe(oldKey);
        expect(addKey()).toHaveFocus();
    });

    it.each(places)('leaves no key focused after a mouse click in $place', async ({ tracks, create }) => {
        writeProject(tracks);
        mockExecuteUserAppAction.mockImplementationOnce((action) => {
            makeBus(readBusId(action));
            return Promise.resolve();
        });
        render(<InspectorPanel />);

        await create({ detail: 1 });
        await settle();

        expect(trackStore.value?.selectedTrackId).not.toBe(source.id);
        expect(document.body).toHaveFocus();
    });

    it('leaves no key focused when a press dragged from the add key is released on Create Bus', async () => {
        writeProject([source, reverb]);
        mockExecuteUserAppAction.mockImplementationOnce((action) => {
            makeBus(readBusId(action));
            return Promise.resolve();
        });
        render(<InspectorPanel />);
        openAddMenu();

        await act(async () => {
            fireEvent.pointerUp(screen.getByRole('menuitem', { name: 'Create Bus' }));
        });
        await settle();

        expect(trackStore.value?.selectedTrackId).not.toBe(source.id);
        expect(document.body).toHaveFocus();
    });

    it('moves focus for a key press that follows a right button released on Create Bus', async () => {
        writeProject([source, reverb]);
        mockExecuteUserAppAction.mockImplementationOnce((action) => {
            makeBus(readBusId(action));
            return Promise.resolve();
        });
        render(<InspectorPanel />);
        openAddMenu();
        const item = screen.getByRole('menuitem', { name: 'Create Bus' });
        fireEvent.pointerDown(item, { button: 2 });
        fireEvent.pointerUp(item, { button: 2 });

        await act(async () => {
            fireEvent.keyDown(item, { key: 'Enter' });
        });
        await settle();

        expect(trackStore.value?.selectedTrackId).not.toBe(source.id);
        expect(addKey()).toHaveFocus();
    });

    it('leaves a field the user has moved to alone', async () => {
        writeProject([source, reverb]);
        const land = holdTheBus();
        render(
            <>
                <input aria-label="Elsewhere" />
                <InspectorPanel />
            </>
        );
        await createFromMenu();
        await settle();
        const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
        act(() => elsewhere.focus());

        await land();

        expect(elsewhere).toHaveFocus();
    });

    it('takes no focus for a refused bus', async () => {
        writeProject([source, reverb]);
        render(<InspectorPanel />);
        await createFromMenu();
        await settle();
        const action = mockExecuteUserAppAction.mock.calls[0]?.[0];

        act(() => makeBus(readBusId(action)));

        expect(document.body).toHaveFocus();
    });

    it('takes no focus for a bus that appears without Create Bus here', () => {
        writeProject([source, reverb]);
        render(<InspectorPanel />);
        act(() => addKey().focus());

        act(() => makeBus('bus-from-elsewhere'));

        expect(document.body).toHaveFocus();
    });
});
