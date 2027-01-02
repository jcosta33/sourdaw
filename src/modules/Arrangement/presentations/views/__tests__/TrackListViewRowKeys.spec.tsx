import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { toggleFolderCollapse } from '../../../useCases/folder/toggleFolderCollapse';
import { setInputMonitoring } from '../../../useCases/setTrackGainPan/setInputMonitoring';
import { soloTrackExclusive } from '../../../useCases/toggleTrackState/soloTrackExclusive';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';
import { useTracks } from '../../hooks/useTracks';
import { TrackListView } from '../TrackListView';

// The real list, header and name field render beside the real shortcut layer, so a key goes where
// it goes in the app; only the use cases the controls end in are cut.
vi.unmock('#/components/ui/tooltip');

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(function useStoreMock<Value>(_store: unknown, defaultValue: Value): Value {
        return defaultValue;
    }),
}));

vi.mock('../../hooks/useTracks', () => ({
    useTracks: vi.fn(() => ({ tracks: [], selectedTrackId: null })),
}));

const toggleMute = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../../hooks/useTrackMuteToggle', () => ({ useTrackMuteToggle: () => toggleMute }));

vi.mock('../TrackHeader/ResizeHandle', () => ({ ResizeHandle: () => null }));
vi.mock('../TrackHeader/TrackLevelIndicator', () => ({ TrackLevelIndicator: () => null }));
vi.mock('../TrackHeader/LevainLoadingSpinner', () => ({ LevainLoadingSpinner: () => null }));

vi.mock('../../../useCases/toggleTrackState/selectTrack', () => ({ selectTrack: vi.fn() }));
vi.mock('../../../useCases/toggleTrackState/soloTrack', () => ({ soloTrack: vi.fn() }));
vi.mock('../../../useCases/toggleTrackState/soloTrackExclusive', () => ({ soloTrackExclusive: vi.fn() }));
vi.mock('../../../useCases/toggleTrackState/toggleVariationLanes', () => ({ toggleVariationLanes: vi.fn() }));
vi.mock('../../../useCases/folder/toggleFolderCollapse', () => ({ toggleFolderCollapse: vi.fn() }));
vi.mock('../../../useCases/setTrackGainPan/setInputMonitoring', () => ({ setInputMonitoring: vi.fn() }));
vi.mock('../../../useCases/getTrackTemplates', () => ({ getTrackTemplates: vi.fn(() => []) }));

vi.mock('../../../stores/timelineViewStore', () => ({
    timelineViewStore: {
        getSnapshot: () => ({ scrollX: 0, scrollY: 0, pixelsPerBeat: 12, autoScrollEnabled: true, viewportHeight: 0 }),
        subscribeReact: () => () => {},
    },
    setScrollY: vi.fn(),
    setTimelineViewportHeight: vi.fn(),
}));

vi.mock('#/modules/Preferences/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Preferences/useCases')>()),
    defaultPreferences: { trackHeight: 'normal' },
    onSoloModePreferenceApplied: vi.fn(),
    setTrackHeight: vi.fn(),
    updatePreferences: vi.fn(),
}));
vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    injectPromptDraft: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));
vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    setWorkspaceMode: vi.fn(),
}));

const audio = TrackDummy.create({
    id: 'audio',
    name: 'Audio One',
    kind: 'audio',
    height: 64,
    showVariationLanes: true,
});
const folder = TrackDummy.create({ id: 'folder', name: 'Folder One', kind: 'folder', height: 26 });

function ShortcutHost() {
    useGlobalKeyboardShortcuts();
    return null;
}

const getRow = (): HTMLElement => screen.getAllByRole('row')[0]!;
const getButton = (name: string): HTMLElement => screen.getByRole('button', { name });
const expectMenuHoldingFocus = (): void => {
    expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
};

/**
 * jsdom performs no default action for a key, so this presses the focused button as a browser
 * would: Enter on keydown and Space on keyup, unless something prevented the key.
 */
const press = (button: HTMLElement, key: 'Enter' | ' '): void => {
    const keyDownAllowed = fireEvent.keyDown(button, { key });
    const keyUpAllowed = fireEvent.keyUp(button, { key });
    if (keyDownAllowed && (key === 'Enter' || keyUpAllowed)) {
        fireEvent.click(button, { detail: 0 });
    }
};

const focusByScript = (element: HTMLElement): void => {
    act(() => element.focus());
};

const focusByMouse = (element: HTMLElement): void => {
    fireEvent.pointerDown(element);
    focusByScript(element);
};

const expectNoTransportOrClipView = (): void => {
    expect(setWorkspaceMode).not.toHaveBeenCalled();
    expect(stopPlayback).not.toHaveBeenCalled();
    expect(executeUserAppAction).not.toHaveBeenCalledWith({ type: 'togglePlayback' });
};

const controls: readonly (readonly [string, () => void])[] = [
    ['More actions for Audio One', expectMenuHoldingFocus],
    ['Mute Audio One', () => expect(toggleMute).toHaveBeenCalledTimes(1)],
    ['Solo Audio One', () => expect(soloTrackExclusive).toHaveBeenCalledExactlyOnceWith('audio')],
    [
        'Arm Audio One',
        () =>
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'armTrack',
                payload: { trackId: 'audio', armed: true },
            }),
    ],
    [
        'Input monitoring for Audio One: Auto',
        () => expect(setInputMonitoring).toHaveBeenCalledExactlyOnceWith('audio', expect.any(String)),
    ],
    ['Variation lanes for Audio One', () => expect(toggleVariationLanes).toHaveBeenCalledExactlyOnceWith('audio')],
    ['Collapse folder Folder One', () => expect(toggleFolderCollapse).toHaveBeenCalledExactlyOnceWith('folder')],
];

describe('TrackListView keys inside a row, with the shortcut layer listening', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        clearHandlerRegistry();
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: () => {},
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        vi.mocked(useTracks).mockReturnValue({ tracks: [audio, folder], selectedTrackId: 'audio' });
        render(
            <TooltipProvider>
                <ShortcutHost />
                <TrackListView />
            </TooltipProvider>
        );
    });

    // Focus that arrives without a mouse press on the button, as from the keyboard.
    describe.each([
        ['Enter', 'Enter'],
        ['Space', ' '],
    ] as const)('%s on a button focused by keyboard', (_keyName, key) => {
        it.each(controls)('presses "%s" and nothing else', (name, expectPressed) => {
            const button = getButton(name);
            focusByScript(button);

            press(button, key);

            expectPressed();
            expect(setWorkspaceMode).not.toHaveBeenCalled();
            expect(stopPlayback).not.toHaveBeenCalled();
            expect(executeUserAppAction).not.toHaveBeenCalledWith({ type: 'togglePlayback' });
        });
    });

    it('commits a rename on Enter and stays in the arrangement', () => {
        fireEvent.doubleClick(within(getRow()).getByText('Audio One'));
        const field = screen.getByRole('textbox', { name: 'Rename track Audio One' });
        fireEvent.change(field, { target: { value: 'Lead' } });

        fireEvent.keyDown(field, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameTrack',
            payload: { trackId: 'audio', name: 'Lead' },
        });
        expectNoTransportOrClipView();
    });

    it('opens the clip view on Enter on the row itself', () => {
        focusByScript(getRow());

        fireEvent.keyDown(getRow(), { key: 'Enter' });

        expect(setWorkspaceMode).toHaveBeenCalledExactlyOnceWith('clip');
        expect(stopPlayback).not.toHaveBeenCalled();
    });

    it('gives Enter on a button focused by the mouse to the shortcuts without pressing it again', () => {
        const mute = getButton('Mute Audio One');
        focusByMouse(mute);

        press(mute, 'Enter');

        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(toggleMute).not.toHaveBeenCalled();
        expect(setWorkspaceMode).not.toHaveBeenCalled();
    });

    it('opens the clip view on Enter once Escape closes the menu of a mouse-clicked More', () => {
        const more = getButton('More actions for Audio One');
        focusByMouse(more);
        fireEvent.click(more, { detail: 1 });
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(getRow());
        vi.clearAllMocks();

        fireEvent.keyDown(getRow(), { key: 'Enter' });

        expect(setWorkspaceMode).toHaveBeenCalledExactlyOnceWith('clip');
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens the menu again on Enter once Escape hands focus back to a More pressed by keyboard', () => {
        const more = getButton('More actions for Audio One');
        focusByScript(more);
        press(more, 'Enter');
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(more);
        vi.clearAllMocks();

        press(more, 'Enter');

        expectMenuHoldingFocus();
        expectNoTransportOrClipView();
    });
});

describe('TrackListView after the variation key hides its own lanes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        [
            'Enter',
            (button: HTMLElement) => {
                focusByScript(button);
                press(button, 'Enter');
            },
        ],
        [
            'a click',
            (button: HTMLElement) => {
                focusByMouse(button);
                fireEvent.click(button, { detail: 1 });
            },
        ],
    ])('leaves the keyboard on the row after %s', (_case, pressKey) => {
        let tracks = [audio];
        vi.mocked(useTracks).mockImplementation(() => ({ tracks, selectedTrackId: null }));
        vi.mocked(toggleVariationLanes).mockImplementation(() => {
            tracks = [{ ...audio, showVariationLanes: false }];
        });
        const list = (
            <TooltipProvider>
                <TrackListView />
            </TooltipProvider>
        );
        const view = render(list);
        expect(screen.getByTestId('variation-lanes-audio')).toBeInTheDocument();

        pressKey(getButton('Variation lanes for Audio One'));
        view.rerender(
            <TooltipProvider>
                <TrackListView />
            </TooltipProvider>
        );

        expect(screen.queryByTestId('variation-lanes-audio')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(getRow());
    });
});
