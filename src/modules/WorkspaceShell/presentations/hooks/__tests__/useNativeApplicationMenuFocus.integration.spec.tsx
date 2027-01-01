import { useState, useSyncExternalStore } from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { TimelineClipNavigator } from '#/modules/Arrangement/presentations/views';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTrackState,
    trackStore,
} from '#/modules/Arrangement/stores';
import { copySelectedClip, getArrangementHandlers, pasteClip, setClipSelection } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import * as commandUseCases from '#/modules/Command/useCases';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { createApplicationMenuTemplate } from '../../../../../../electron/applicationMenu';
import { FloatingDevicePanel } from '../../components/FloatingDevicePanel';
import { useNativeApplicationMenu } from '../useNativeApplicationMenu';

import type { Clip, Track } from '#/modules/Arrangement/stores';
import type { NativeMenuIntent } from '../../../../../../electron/applicationMenu';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

vi.unmock('#/components/ui/tooltip');

const native = vi.hoisted(() => ({ listener: undefined as ((intent: NativeMenuIntent) => void) | undefined }));

vi.mock('../../../useCases/nativeApplicationMenu', () => ({
    nativeApplicationMenu: () => ({
        listen: (listener: (intent: NativeMenuIntent) => void) => {
            native.listener = listener;
            return () => {
                native.listener = undefined;
            };
        },
        projectState: async () => undefined,
        saveResult: async () => undefined,
        listenSessionQuiesce: () => () => undefined,
        listenSessionQuiesceCancel: () => () => undefined,
        sessionQuiesced: async () => undefined,
        sessionQuiesceStarted: async () => true,
    }),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let initialPlayheadBeat = 0;

function makeClip(id: string, startBeat: number): Clip {
    return {
        id,
        trackId: 'track-one',
        name: id,
        startBeat,
        endBeat: startBeat + 2,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function makeTrack(): Track {
    return {
        id: 'track-one',
        name: 'Track One',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [makeClip('clip-one', 0), makeClip('clip-two', 4)],
        devices: [],
        sends: [],
        midiFx: [],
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
        activeAlternativeId: 'alternative-one',
        alternatives: [{ id: 'alternative-one', name: 'Main', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function NativeMenuHost() {
    const [browseOpen, setBrowseOpen] = useState(true);
    const project = projectStore.value;
    if (project === null) {
        throw new Error('project required for native menu test');
    }
    useNativeApplicationMenu(project);
    return (
        <>
            <button>Arrangement</button>
            {browseOpen ? <TimelineClipNavigator onClose={() => setBrowseOpen(false)} /> : null}
        </>
    );
}

function DeviceHistoryHost() {
    const [expanded, setExpanded] = useState(false);
    const project = projectStore.value;
    if (!project) {
        throw new Error('Expected an open project');
    }
    useNativeApplicationMenu(project);
    useGlobalKeyboardShortcuts();
    return (
        <FloatingDevicePanel
            label="Sampler"
            labelColor="text-lit"
            geometry={null}
            setGeometry={() => {}}
            otherSurfaceOwnsEscape={() => false}
            onClose={() => {}}
        >
            <button aria-haspopup="listbox" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                Device control
            </button>
            {expanded ? (
                <div role="listbox" aria-label="Presets">
                    <div role="option" aria-selected="true">
                        Factory
                    </div>
                </div>
            ) : null}
            <input aria-label="Preset name" />
            <input type="range" aria-label="Gain" />
            <input type="checkbox" aria-label="Bypass" />
            <input type="radio" aria-label="Stereo" />
        </FloatingDevicePanel>
    );
}

const PRESET_GROUPS = [
    {
        category: 'Warm',
        presets: [
            { id: 'tape', name: 'Tape' },
            { id: 'tube', name: 'Tube' },
        ],
    },
    { category: 'Harsh', presets: [{ id: 'fold', name: 'Fold' }] },
    { category: 'Told', presets: [{ id: 'story', name: 'Story', description: 'A described row' }] },
];

function DevicePresetHistoryHost() {
    const project = projectStore.value;
    if (!project) {
        throw new Error('Expected an open project');
    }
    const currentName = useSyncExternalStore(
        trackStore.subscribeReact,
        () => trackStore.getSnapshot()?.tracks[0]?.name ?? 'Tape'
    );
    useNativeApplicationMenu(project);
    useGlobalKeyboardShortcuts();
    return (
        <TooltipProvider delayDuration={0}>
            <FloatingDevicePanel
                label="Sampler"
                labelColor="text-lit"
                geometry={null}
                setGeometry={() => {}}
                otherSurfaceOwnsEscape={() => false}
                onClose={() => {}}
            >
                <DevicePresetMenu
                    deviceName="Sample"
                    groups={PRESET_GROUPS}
                    currentName={currentName}
                    onChoose={(id) => {
                        const chosen = PRESET_GROUPS.flatMap((group) => group.presets).find(
                            (preset) => preset.id === id
                        );
                        if (chosen) {
                            void commandUseCases.executeUserAppAction({
                                type: 'renameTrack',
                                payload: { trackId: 'track-one', name: chosen.name },
                            });
                        }
                    }}
                />
            </FloatingDevicePanel>
        </TooltipProvider>
    );
}

function clipIds(): string[] {
    return trackStore.value?.tracks[0]?.clips.map((clip) => clip.id) ?? [];
}

describe('Edit command focus in the workspace', () => {
    beforeEach(() => {
        initialPlayheadBeat = playheadPositionRef.current;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('native focus integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        trackStore.set({ ...defaultTrackState, tracks: [makeTrack()], selectedTrackId: 'track-one' });
        setClipSelection(['clip-one']);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        act(() => {
            clipSelectionStore.set(defaultClipSelectionState);
            trackStore.set(defaultTrackState);
        });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        playheadPositionRef.current = initialPlayheadBeat;
        native.listener = undefined;
    });

    it.each(['keyboard', 'native menu'] as const)(
        'round-trips project history from a device control through the %s',
        async (source) => {
            await commandUseCases.executeUserAppAction({ type: 'cutClip' });
            expect(clipIds()).toEqual(['clip-two']);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            const undo = vi.spyOn(commandUseCases, 'executeUserUndo');
            const dispatch = vi.spyOn(commandUseCases, 'executeUserAppAction');
            render(<DeviceHistoryHost />);
            const control = screen.getByRole('button', { name: 'Device control' });
            const preset = screen.getByRole('textbox', { name: 'Preset name' });
            const menu = createApplicationMenuTemplate({
                appName: 'Sourdaw',
                send: (intent) => native.listener?.(intent),
            }).find((item) => item.label === 'Edit')?.submenu;
            function invoke(target: HTMLElement, action: 'Undo' | 'Redo' | 'Cut') {
                act(() => target.focus());
                expect(target).toHaveFocus();
                if (source === 'keyboard') {
                    const key = action === 'Cut' ? 'x' : 'z';
                    fireEvent.keyDown(target, { key, ctrlKey: true, shiftKey: action === 'Redo' });
                    return;
                }
                const click = menu?.find((candidate) => candidate.label === action)?.click;
                if (!click) {
                    throw new Error('Expected the native history command');
                }
                act(click);
            }
            invoke(preset, 'Undo');
            fireEvent.click(control);
            expect(screen.getByRole('listbox', { name: 'Presets' })).toBeInTheDocument();
            invoke(control, 'Undo');
            fireEvent.click(control);
            expect(undo).not.toHaveBeenCalled();
            setClipSelection(['clip-two']);
            invoke(control, 'Cut');
            expect(dispatch).not.toHaveBeenCalled();
            expect(clipIds()).toEqual(['clip-two']);
            const historyControls = [
                control,
                screen.getByRole('slider', { name: 'Gain' }),
                screen.getByRole('checkbox', { name: 'Bypass' }),
                screen.getByRole('radio', { name: 'Stereo' }),
            ];
            for (const target of historyControls) {
                invoke(target, 'Undo');
                await waitFor(() => expect(clipIds()).toEqual(['clip-one', 'clip-two']));
                expect(undoHistoryStore.value?.future).toHaveLength(1);
                invoke(target, 'Redo');
                await waitFor(() => expect(clipIds()).toEqual(['clip-two']));
                expect(undoHistoryStore.value?.future).toHaveLength(0);
            }
            expect(undo).toHaveBeenCalledTimes(historyControls.length);
        }
    );

    it.each(['keyboard', 'native menu'] as const)(
        'round-trips project history from non-text device preset list controls through the %s',
        async (source) => {
            trackStore.set({
                ...defaultTrackState,
                tracks: [{ ...makeTrack(), name: 'Tape' }],
                selectedTrackId: 'track-one',
            });
            render(<DevicePresetHistoryHost />);
            const menu = createApplicationMenuTemplate({
                appName: 'Sourdaw',
                send: (intent) => native.listener?.(intent),
            }).find((item) => item.label === 'Edit')?.submenu;
            function invoke(target: HTMLElement, action: 'Undo' | 'Redo' | 'Cut') {
                act(() => target.focus());
                expect(target).toHaveFocus();
                if (source === 'keyboard') {
                    const key = action === 'Cut' ? 'x' : 'z';
                    fireEvent.keyDown(target, { key, ctrlKey: true, shiftKey: action === 'Redo' });
                    return;
                }
                const click = menu?.find((candidate) => candidate.label === action)?.click;
                if (!click) {
                    throw new Error('Expected the native Edit command');
                }
                act(click);
            }

            fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
            const popover = screen.getByRole('dialog', { name: 'Sample presets' });
            expect(document.querySelectorAll('[data-device-editor]')).toHaveLength(1);

            const foldRow = within(popover).getByRole('button', { name: 'Fold' });
            fireEvent.click(foldRow);
            await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
            expect(foldRow).toHaveAttribute('aria-pressed', 'true');

            const undo = vi.spyOn(commandUseCases, 'executeUserUndo');
            const dispatch = vi.spyOn(commandUseCases, 'executeUserAppAction');
            const tapeRow = within(popover).getByRole('button', { name: 'Tape' });
            const describedRow = within(popover).getByRole('button', { name: 'Story' });
            const categoryKey = within(popover).getByRole('button', { name: 'Harsh' });

            for (const target of [foldRow, describedRow, categoryKey]) {
                undo.mockClear();
                invoke(target, 'Undo');
                await waitFor(() => expect(tapeRow).toHaveAttribute('aria-pressed', 'true'));
                expect(foldRow).toHaveAttribute('aria-pressed', 'false');
                expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
                expect(target).toHaveFocus();
                expect(undo).toHaveBeenCalledTimes(1);

                invoke(target, 'Redo');
                await waitFor(() => expect(foldRow).toHaveAttribute('aria-pressed', 'true'));
                expect(tapeRow).toHaveAttribute('aria-pressed', 'false');
                expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
                expect(target).toHaveFocus();
            }

            const searchbox = within(popover).getByRole('searchbox', { name: 'Search Sample presets' });
            expect(searchbox).toHaveValue('');
            undo.mockClear();
            invoke(searchbox, 'Undo');
            expect(undo).not.toHaveBeenCalled();
            expect(undoHistoryStore.value?.past).toHaveLength(1);

            const alertDialog = document.createElement('div');
            alertDialog.setAttribute('role', 'alertdialog');
            alertDialog.setAttribute('aria-label', 'Delete preset?');
            const deleteButton = document.createElement('button');
            deleteButton.type = 'button';
            deleteButton.textContent = 'Delete';
            alertDialog.appendChild(deleteButton);
            popover.appendChild(alertDialog);
            try {
                undo.mockClear();
                invoke(deleteButton, 'Undo');
                expect(undo).not.toHaveBeenCalled();
                expect(undoHistoryStore.value?.past).toHaveLength(1);
            } finally {
                alertDialog.remove();
            }

            dispatch.mockClear();
            invoke(foldRow, 'Cut');
            expect(dispatch).not.toHaveBeenCalled();
            expect(clipIds()).toEqual(['clip-one', 'clip-two']);
        }
    );

    it('keeps native Cut inside Browse, then cuts the selected clip after focus returns to arrangement', async () => {
        const dispatch = vi.spyOn(commandUseCases, 'executeUserAppAction');
        const template = createApplicationMenuTemplate({
            appName: 'Sourdaw',
            send: (intent) => native.listener?.(intent),
        });
        const edit = template.find((item) => item.label === 'Edit');
        const cut = edit?.submenu?.find((item) => item.label === 'Cut');
        const undo = edit?.submenu?.find((item) => item.label === 'Undo');
        expect(cut?.accelerator).toBe('CommandOrControl+X');
        expect(cut?.click).toBeTypeOf('function');
        expect(undo?.accelerator).toBe('CommandOrControl+Z');

        render(<NativeMenuHost />);
        const listbox = screen.getByRole('listbox', { name: 'Timeline clips' });
        expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search clips' }));
        act(() => listbox.focus());
        expect(listbox).not.toHaveAttribute('data-canvas-editor');
        fireEvent.keyDown(listbox, { key: 'ArrowDown' });
        expect(listbox.getAttribute('aria-activedescendant')).toContain('clip-two');
        expect(clipSelectionStore.value?.selectedClipIds).toEqual(['clip-one']);
        const historyBefore = structuredClone(undoHistoryStore.value);

        cut?.click?.();

        expect(dispatch).not.toHaveBeenCalled();
        expect(clipIds()).toEqual(['clip-one', 'clip-two']);
        expect(clipSelectionStore.value?.selectedClipIds).toEqual(['clip-one']);
        expect(undoHistoryStore.value).toEqual(historyBefore);
        expect(document.activeElement).toBe(listbox);

        fireEvent.keyDown(listbox, { key: 'Escape' });
        const arrangement = screen.getByRole('button', { name: 'Arrangement' });
        arrangement.focus();
        expect(document.activeElement).toBe(arrangement);
        cut?.click?.();

        await waitFor(() => expect(clipIds()).toEqual(['clip-two']));
        expect(dispatch).toHaveBeenCalledWith({ type: 'cutClip' });
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        act(() => undo?.click?.());
        await waitFor(() => expect(clipIds()).toEqual(['clip-one', 'clip-two']));
    });

    it('preserves the prior clip clipboard when native Cut targets Browse', () => {
        setClipSelection(['clip-two']);
        expect(copySelectedClip()).toBe(true);
        setClipSelection(['clip-one']);
        const dispatch = vi.spyOn(commandUseCases, 'executeUserAppAction');
        const template = createApplicationMenuTemplate({
            appName: 'Sourdaw',
            send: (intent) => native.listener?.(intent),
        });
        const cut = template.find((item) => item.label === 'Edit')?.submenu?.find((item) => item.label === 'Cut');
        expect(cut?.accelerator).toBe('CommandOrControl+X');

        render(<NativeMenuHost />);
        expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search clips' }));
        const listbox = screen.getByRole('listbox', { name: 'Timeline clips' });
        act(() => listbox.focus());
        expect(document.activeElement).toBe(listbox);
        cut?.click?.();

        expect(dispatch).not.toHaveBeenCalled();
        expect(clipIds()).toEqual(['clip-one', 'clip-two']);
        playheadPositionRef.current = 8;
        act(() => {
            expect(pasteClip()).toBe(true);
        });
        expect(trackStore.value?.tracks[0]?.clips.some((clip) => clip.name === 'clip-two (paste)')).toBe(true);
    });
});
