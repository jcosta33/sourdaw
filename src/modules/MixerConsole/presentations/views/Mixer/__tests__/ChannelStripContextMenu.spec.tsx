import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore, type Track as ProjectTrack } from '#/modules/Arrangement/stores';

import { ChannelStripContextMenu } from '../expandedChannelStrip/ChannelStripContextMenu';

import type { Track } from '../../../../models/TrackViewTypes';
import type { ChannelStripActions } from '../../../hooks/useChannelStripActions';

function createProjectTrack(overrides: Partial<ProjectTrack> = {}): ProjectTrack {
    return {
        id: 'track-1',
        name: 'Lead Synth',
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
        midiFx: [],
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
        ...overrides,
    };
}

function createActions(): ChannelStripActions {
    return {
        select: vi.fn(),
        toggleMute: vi.fn(),
        toggleSolo: vi.fn(),
        toggleArm: vi.fn(),
        toggleMonitoring: vi.fn(),
        toggleSoloSafeFlag: vi.fn(),
        setGain: vi.fn(),
        setGainFromMenu: vi.fn(),
        setPanFromMenu: vi.fn(),
        setPan: vi.fn(),
        setColor: vi.fn(),
        rename: vi.fn(),
        removeWithConfirm: vi.fn(),
        toggleVca: vi.fn(),
        createVcaAndAssign: vi.fn(),
        removeFromVca: vi.fn(),
        releaseGainAutomation: vi.fn(),
        releasePanAutomation: vi.fn(),
        displayGain: 0.8,
        displayPan: 0,
        isSettingGain: false,
        isSettingPan: false,
    };
}

const createViewTrack = (overrides: Partial<Track> = {}): Track => ({
    id: 'track-1',
    name: 'Lead Synth',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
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
    ...overrides,
});

describe('ChannelStripContextMenu', () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;

    beforeEach(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
        trackStore.set({ tracks: [createProjectTrack()], selectedTrackId: null, ghostClips: [] });
    });

    afterEach(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.clearAllMocks();
    });

    it('portals the menu to document.body instead of rendering inside a parent wrapper', () => {
        const track = createViewTrack();
        const actions = createActions();
        const onClose = vi.fn();
        const onRename = vi.fn();
        const menuRef = createRef<HTMLDivElement | null>();

        render(
            <div data-testid="wrapper">
                <ChannelStripContextMenu
                    track={track}
                    actions={actions}
                    position={{ x: 100, y: 100, keyboardOpen: false }}
                    menuRef={menuRef}
                    onClose={onClose}
                    onRename={onRename}
                />
            </div>
        );

        const menu = screen.getByRole('menu', { name: 'Lead Synth channel actions' });
        const wrapper = screen.getByTestId('wrapper');

        expect(menu.parentElement).toBe(document.body);
        expect(wrapper.contains(menu)).toBe(false);
        expect(menuRef.current).toBe(menu);
    });

    it('flips above the pointer when opened near the bottom of the viewport', () => {
        const track = createViewTrack();
        const actions = createActions();

        render(
            <ChannelStripContextMenu
                track={track}
                actions={actions}
                position={{ x: 120, y: 760, keyboardOpen: false }}
                menuRef={createRef<HTMLDivElement | null>()}
                onClose={vi.fn()}
                onRename={vi.fn()}
            />
        );

        const menu = screen.getByRole('menu', { name: 'Lead Synth channel actions' });

        expect(menu.style.bottom).toBe('40px');
        expect(menu.style.top).toBe('');
        expect(menu.style.maxHeight).not.toBe('');
        expect(menu.style.overflowY).toBe('auto');
    });

    it('clamps left inside the viewport when opened near the right edge', () => {
        const track = createViewTrack();
        const actions = createActions();

        render(
            <ChannelStripContextMenu
                track={track}
                actions={actions}
                position={{ x: 1180, y: 120, keyboardOpen: false }}
                menuRef={createRef<HTMLDivElement | null>()}
                onClose={vi.fn()}
                onRename={vi.fn()}
            />
        );

        const menu = screen.getByRole('menu', { name: 'Lead Synth channel actions' });

        expect(Number.parseFloat(menu.style.left)).toBeLessThanOrEqual(window.innerWidth - 200);
    });

    it('stops click and contextMenu event propagation from the menu surface', () => {
        const track = createViewTrack();
        const actions = createActions();
        const onParentClick = vi.fn();
        const onParentContextMenu = vi.fn();

        render(
            <div onClick={onParentClick} onContextMenu={onParentContextMenu}>
                <ChannelStripContextMenu
                    track={track}
                    actions={actions}
                    position={{ x: 120, y: 120, keyboardOpen: false }}
                    menuRef={createRef<HTMLDivElement | null>()}
                    onClose={vi.fn()}
                    onRename={vi.fn()}
                />
            </div>
        );

        const menu = screen.getByRole('menu', { name: 'Lead Synth channel actions' });
        fireEvent.click(menu);
        fireEvent.contextMenu(menu);

        expect(onParentClick).not.toHaveBeenCalled();
        expect(onParentContextMenu).not.toHaveBeenCalled();
    });

    it('invokes the option action and calls onClose when Mute or Rename is clicked', () => {
        const track = createViewTrack();
        const actions = createActions();
        const onClose = vi.fn();
        const onRename = vi.fn();

        render(
            <ChannelStripContextMenu
                track={track}
                actions={actions}
                position={{ x: 120, y: 120, keyboardOpen: false }}
                menuRef={createRef<HTMLDivElement | null>()}
                onClose={onClose}
                onRename={onRename}
            />
        );

        fireEvent.click(screen.getByRole('menuitem', { name: 'Mute' }));
        expect(actions.toggleMute).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
        expect(onRename).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('draws Remove from VCA in the shared row tone', () => {
        render(
            <ChannelStripContextMenu
                track={createViewTrack({ vcaGroupId: 'vca-1' })}
                actions={createActions()}
                position={{ x: 120, y: 120, keyboardOpen: false }}
                menuRef={createRef<HTMLDivElement | null>()}
                onClose={vi.fn()}
                onRename={vi.fn()}
            />
        );

        const row = screen.getByRole('menuitem', { name: 'Remove from VCA' });
        expect(row).toHaveClass('text-text-secondary', 'focus-visible:text-text-primary');
        expect(row).not.toHaveClass('text-muted-foreground');
    });

    it('names each colour chip after the colour it sets', () => {
        const actions = createActions();

        render(
            <ChannelStripContextMenu
                track={createViewTrack()}
                actions={actions}
                position={{ x: 120, y: 120, keyboardOpen: false }}
                menuRef={createRef<HTMLDivElement | null>()}
                onClose={vi.fn()}
                onRename={vi.fn()}
            />
        );

        const names = screen
            .getAllByRole('button', { name: /^Set color / })
            .map((chip) => chip.getAttribute('aria-label'));
        expect(new Set(names).size).toBe(12);

        fireEvent.click(screen.getByRole('button', { name: 'Set color muted coral' }));
        expect(actions.setColor).toHaveBeenCalledExactlyOnceWith('oklch(0.40 0.07 20)');
    });
});
