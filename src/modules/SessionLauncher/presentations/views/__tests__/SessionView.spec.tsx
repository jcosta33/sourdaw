import { type ReactNode } from 'react';

import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { sessionLaunchStore } from '../../../stores/sessionLaunchStore';
import { useTracks } from '../../hooks/useTracks';
import { SessionView } from '../SessionView';

import type { Clip, Track } from '../../../models/TrackViewTypes';

vi.mock('../../hooks/useTracks', () => ({ useTracks: vi.fn() }));

// The clip's face belongs to Arrangement; what matters here is which clip it is asked to draw, and with what.
vi.mock('#/modules/Arrangement/presentations/views', () => ({
    ClipFace: ({ trackId, clipId, marker }: { trackId: string; clipId: string; marker?: ReactNode }) => (
        <span data-testid="clip-face" data-track={trackId} data-clip={clipId}>
            {marker}
        </span>
    ),
}));

const makeClip = (id: string, name: string): Clip => ({
    id,
    trackId: 'track-1',
    name,
    startBeat: 0,
    endBeat: 4,
    type: 'midi',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ff0000',
    locked: false,
    muted: false,
});

const makeTrack = (overrides: Partial<Track> = {}): Track => ({
    id: 'track-1',
    name: 'Audio 1',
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
    height: 64,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
    ...overrides,
});

const audio = makeTrack({ clips: [makeClip('clip-a', 'Intro'), makeClip('clip-b', 'Break')] });
const midi = makeTrack({ id: 'track-2', name: 'Midi 1', color: '#00ff00', clips: [makeClip('clip-c', 'Cells')] });

function showTracks(tracks: Track[]): void {
    vi.mocked(useTracks).mockReturnValue({ tracks, selectedTrackId: null });
}

const launchedSlots = () => sessionLaunchStore.value?.activeSlots;

const columnHeads = () => within(screen.getByRole('list', { name: 'Session tracks' })).getAllByRole('listitem');

function press(name: string): void {
    act(() => {
        fireEvent.click(screen.getByRole('button', { name }));
    });
}

type RectInit = { left: number; top: number; width: number; height: number };

type ScrollerBoxOptions = {
    rect: RectInit;
    offsetWidth?: number;
    offsetHeight?: number;
    clientWidth?: number;
    clientHeight?: number;
    clientLeft?: number;
    clientTop?: number;
    scrollLeft?: number;
    scrollTop?: number;
};

function makeDomRect({ left, top, width, height }: RectInit): DOMRect {
    return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
    };
}

function mockElementBox(element: HTMLElement, rect: RectInit): void {
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(makeDomRect(rect));
}

function mockScrollerBox(scroller: HTMLElement, options: ScrollerBoxOptions): void {
    mockElementBox(scroller, options.rect);
    const offsetWidth = options.offsetWidth ?? options.rect.width;
    const offsetHeight = options.offsetHeight ?? options.rect.height;
    const clientWidth = options.clientWidth ?? offsetWidth;
    const clientHeight = options.clientHeight ?? offsetHeight;
    Object.defineProperties(scroller, {
        offsetWidth: { configurable: true, value: offsetWidth },
        offsetHeight: { configurable: true, value: offsetHeight },
        clientWidth: { configurable: true, value: clientWidth },
        clientHeight: { configurable: true, value: clientHeight },
        clientLeft: { configurable: true, value: options.clientLeft ?? 0 },
        clientTop: { configurable: true, value: options.clientTop ?? 0 },
    });
    scroller.scrollLeft = options.scrollLeft ?? 0;
    scroller.scrollTop = options.scrollTop ?? 0;
}

function getSessionGridElements(): {
    scroller: HTMLElement;
    grid: HTMLElement;
    floor: HTMLElement;
    shadow: HTMLElement;
} {
    const headerList = screen.getByRole('list', { name: 'Session tracks' });
    const grid = headerList.parentElement;
    const scroller = grid?.parentElement;
    const floor = scroller?.previousElementSibling;
    const shadow = scroller?.nextElementSibling;
    if (!grid || !scroller || !(floor instanceof HTMLElement) || !(shadow instanceof HTMLElement)) {
        throw new Error('Expected Session grid, scroller, floor, and shadow elements');
    }
    return { scroller, grid, floor, shadow };
}

describe('SessionView', () => {
    beforeEach(() => {
        sessionLaunchStore.set({ activeSlots: {} });
        timelineEditingStore.set(defaultTimelineEditingState);
        showTracks([audio, midi]);
    });

    it('draws a column head for each track, with no title band or scene header', () => {
        render(<SessionView />);

        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1', 'Midi 1']);
        expect(screen.queryByText('Session')).not.toBeInTheDocument();
        expect(screen.queryByText('Scene')).not.toBeInTheDocument();
    });

    it('numbers eight scene keys', () => {
        render(<SessionView />);

        const keys = screen.getAllByRole('button', { name: /^Launch scene \d$/u });

        expect(keys.map((key) => key.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    });

    it('names each clip by track, scene and clip, placed by its position in the track', () => {
        render(<SessionView />);

        expect(screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Audio 1 scene 2 - Break' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Midi 1 scene 1 - Cells' })).toBeInTheDocument();
    });

    it('asks for the face of the clip in each slot', () => {
        render(<SessionView />);

        const faces = screen.getAllByTestId('clip-face');

        expect(faces.map((face) => [face.dataset.track, face.dataset.clip])).toEqual([
            ['track-1', 'clip-a'],
            ['track-1', 'clip-b'],
            ['track-2', 'clip-c'],
        ]);
    });

    it('leaves an empty slot as bare floor, with no control', () => {
        render(<SessionView />);

        expect(screen.queryByRole('button', { name: /^Midi 1 scene 2/u })).not.toBeInTheDocument();
        // Stop all, eight scene keys and the three clips.
        expect(screen.getAllByRole('button')).toHaveLength(12);
    });

    it('launches a clip and shows it launched with a lamp', () => {
        render(<SessionView />);
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        expect(clip).toHaveAttribute('aria-pressed', 'false');
        expect(clip.querySelector('.daw-led')).toBeNull();

        press('Audio 1 scene 1 - Intro');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a' });
        expect(clip).toHaveAttribute('aria-pressed', 'true');
        expect(clip.querySelector('.daw-led')).not.toBeNull();
        expect(clip).toHaveClass('daw-forced-on');
    });

    it('draws a hover edge on a clip over its face, leaving the focus line to the key', () => {
        render(<SessionView />);

        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });

        expect(clip).toHaveClass(
            'before:absolute',
            'before:inset-0',
            'hover:before:inset-ring-1',
            'hover:before:inset-ring-foreground/30',
            'focus-visible:outline-ring'
        );
    });

    it('stops a launched clip when it is pressed again', () => {
        sessionLaunchStore.set({ activeSlots: { 'track-1': 'clip-a' } });
        render(<SessionView />);

        press('Audio 1 scene 1 - Intro');

        expect(launchedSlots()).toEqual({});
        expect(screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' })).toHaveAttribute(
            'aria-pressed',
            'false'
        );
    });

    it('launches every column in a scene from its key', () => {
        render(<SessionView />);

        press('Launch scene 1');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a', 'track-2': 'clip-c' });
    });

    it('presses a scene key and lights its lamp while its whole row is launched', () => {
        render(<SessionView />);

        press('Launch scene 1');

        const key = screen.getByRole('button', { name: 'Launch scene 1' });
        expect(key).toHaveAttribute('aria-pressed', 'true');
        expect(key.querySelector('.daw-led')).not.toBeNull();
        expect(screen.getByRole('button', { name: 'Launch scene 2' })).not.toHaveAttribute('aria-pressed');
    });

    it('counts an empty slot of a launched row as no gap in it', () => {
        render(<SessionView />);

        press('Launch scene 2');

        expect(screen.getByRole('button', { name: 'Launch scene 2' })).toHaveAttribute('aria-pressed', 'true');
    });

    it.each<[string, Record<string, string>]>([
        ['one clip of the row is stopped', { 'track-1': 'clip-a' }],
        ['another clip is launched as well', { 'track-1': 'clip-b', 'track-2': 'clip-c' }],
        ['nothing in the row is launched', {}],
    ])('leaves the key of scene 1 up when %s', (_case, activeSlots) => {
        sessionLaunchStore.set({ activeSlots });

        render(<SessionView />);

        const key = screen.getByRole('button', { name: 'Launch scene 1' });
        expect(key).not.toHaveAttribute('aria-pressed');
        expect(key.querySelector('.daw-led')).toBeNull();
    });

    it('leaves the key of a scene with no clips up after launching it', () => {
        render(<SessionView />);

        press('Launch scene 3');

        expect(launchedSlots()).toEqual({});
        expect(screen.getByRole('button', { name: 'Launch scene 3' })).not.toHaveAttribute('aria-pressed');
    });

    it('stops every clip from the Stop all key above the scene keys', () => {
        sessionLaunchStore.set({ activeSlots: { 'track-1': 'clip-a', 'track-2': 'clip-c' } });
        render(<SessionView />);
        expect(screen.getByRole('button', { name: 'Stop all clips' })).toHaveTextContent('Stop all');

        press('Stop all clips');

        expect(launchedSlots()).toEqual({});
    });

    it('shows Stop all as unavailable while there are no session tracks', () => {
        showTracks([]);

        render(<SessionView />);

        expect(screen.getByRole('button', { name: 'Stop all clips' })).toBeDisabled();
    });

    it('offers Stop all once there is a session track', () => {
        showTracks([audio]);

        render(<SessionView />);

        expect(screen.getByRole('button', { name: 'Stop all clips' })).toBeEnabled();
    });

    it('dims the head of a track while it has no clip launched', () => {
        sessionLaunchStore.set({ activeSlots: { 'track-1': 'clip-b', 'track-2': 'missing-clip' } });

        render(<SessionView />);

        const [playing, silent] = columnHeads();
        expect(playing).toHaveClass('text-text-primary');
        expect(silent).toHaveClass('text-choice-idle');
    });

    it('gives each head the track colour its strip is mixed from', () => {
        render(<SessionView />);

        const [head] = columnHeads();

        expect(head?.style.getPropertyValue('--track-color')).toBe('#ff0000');
        expect(head?.querySelector('.track-row-strip')).not.toBeNull();
        const rule = stylesheetRules().find((candidate) => candidate.selector === '.session-track-head');
        expect(head?.matches('.session-track-head')).toBe(true);
        expect(rule?.declarations.map((declaration) => declaration.property)).toContain('--track-color-shown');
    });

    it('keeps the empty project to its sentence, with no scene keys', () => {
        showTracks([]);

        render(<SessionView />);

        expect(screen.getByText('No session tracks yet')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Launch scene/u })).not.toBeInTheDocument();
    });

    it('gives a bus that holds a clip a column, launched with its scene', () => {
        const bus = makeTrack({ id: 'bus-1', name: 'Reverb Bus', kind: 'bus', clips: [makeClip('clip-d', 'Tail')] });
        showTracks([audio, bus]);
        render(<SessionView />);
        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1', 'Reverb Bus']);
        expect(screen.getByRole('button', { name: 'Reverb Bus scene 1 - Tail' })).toBeInTheDocument();

        press('Launch scene 1');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a', 'bus-1': 'clip-d' });
        expect(screen.getByRole('button', { name: 'Launch scene 1' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('shows the empty project when the only other tracks are an empty bus and a VCA fader', () => {
        showTracks([
            makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            makeTrack({ id: 'bus-1', name: 'Reverb Bus', kind: 'bus' }),
            makeTrack({ id: 'vca-1', name: 'Drum VCA', kind: 'vca' }),
        ]);

        render(<SessionView />);

        expect(screen.getByText('No session tracks yet')).toBeInTheDocument();
    });

    it('gives the master, folders, empty buses and VCA faders no column', () => {
        showTracks([
            makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            makeTrack({ id: 'folder-1', name: 'Drums Folder', kind: 'folder' }),
            makeTrack({ id: 'bus-1', name: 'Reverb Bus', kind: 'bus' }),
            makeTrack({ id: 'vca-1', name: 'Drum VCA', kind: 'vca' }),
            audio,
        ]);
        render(<SessionView />);
        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1']);

        press('Launch scene 1');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a' });
    });

    it('shows the empty project when only the master row exists', () => {
        showTracks([makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' })]);

        render(<SessionView />);

        expect(screen.getByText('No session tracks yet')).toBeInTheDocument();
    });

    it('keeps the lamp on the launched clip, its scene key, and its track head when an earlier clip is deleted', () => {
        showTracks([audio]);
        const { rerender } = render(<SessionView />);

        press('Audio 1 scene 2 - Break');
        expect(launchedSlots()).toEqual({ 'track-1': 'clip-b' });

        showTracks([makeTrack({ clips: [makeClip('clip-b', 'Break')] })]);
        rerender(<SessionView />);

        const shiftedClip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Break' });
        expect(shiftedClip).toHaveAttribute('aria-pressed', 'true');
        expect(shiftedClip.querySelector('.daw-led')).not.toBeNull();

        const scene1Key = screen.getByRole('button', { name: 'Launch scene 1' });
        expect(scene1Key).toHaveAttribute('aria-pressed', 'true');
        expect(scene1Key.querySelector('.daw-led')).not.toBeNull();
        expect(screen.getByRole('button', { name: 'Launch scene 2' })).not.toHaveAttribute('aria-pressed');
        expect(columnHeads()[0]).toHaveClass('text-text-primary');
    });

    it('keeps the lamp on the launched clip when clips are reordered', () => {
        showTracks([audio]);
        const { rerender } = render(<SessionView />);

        press('Audio 1 scene 2 - Break');

        showTracks([makeTrack({ clips: [makeClip('clip-b', 'Break'), makeClip('clip-a', 'Intro')] })]);
        rerender(<SessionView />);

        const clipB = screen.getByRole('button', { name: 'Audio 1 scene 1 - Break' });
        const clipA = screen.getByRole('button', { name: 'Audio 1 scene 2 - Intro' });
        expect(clipB).toHaveAttribute('aria-pressed', 'true');
        expect(clipB.querySelector('.daw-led')).not.toBeNull();
        expect(clipA).toHaveAttribute('aria-pressed', 'false');
        expect(clipA.querySelector('.daw-led')).toBeNull();
    });

    it('leaves nothing lit and dims the track head when the launched clip is deleted', () => {
        showTracks([audio]);
        const { rerender } = render(<SessionView />);

        press('Audio 1 scene 2 - Break');

        showTracks([makeTrack({ clips: [makeClip('clip-a', 'Intro')] })]);
        rerender(<SessionView />);

        const remainingClip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        expect(remainingClip).toHaveAttribute('aria-pressed', 'false');
        expect(remainingClip.querySelector('.daw-led')).toBeNull();
        expect(screen.getByRole('button', { name: 'Launch scene 1' })).not.toHaveAttribute('aria-pressed');
        expect(screen.getByRole('button', { name: 'Launch scene 2' })).not.toHaveAttribute('aria-pressed');
        expect(columnHeads()[0]).toHaveClass('text-choice-idle');
    });

    it('resolves the clip at the scene position when launching after an earlier clip is deleted', () => {
        showTracks([makeTrack({ clips: [makeClip('clip-b', 'Break')] }), midi]);
        render(<SessionView />);

        press('Launch scene 1');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-b', 'track-2': 'clip-c' });
    });

    it('renders enough scrollable rows with sticky track headers to reach clips past scene 8', () => {
        const tenClips = Array.from({ length: 10 }, (_, index) => makeClip(`clip-${index + 1}`, `Clip ${index + 1}`));
        showTracks([makeTrack({ clips: tenClips })]);
        const { container } = render(<SessionView />);

        const keys = screen.getAllByRole('button', { name: /^Launch scene \d+$/u });
        expect(keys).toHaveLength(10);

        const clip9 = screen.getByRole('button', { name: 'Audio 1 scene 9 - Clip 9' });
        const clip10 = screen.getByRole('button', { name: 'Audio 1 scene 10 - Clip 10' });
        expect(clip9).toBeInTheDocument();
        expect(clip10).toBeInTheDocument();

        press('Audio 1 scene 10 - Clip 10');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-10' });
        expect(clip10).toHaveAttribute('aria-pressed', 'true');
        expect(clip10.querySelector('.daw-led')).not.toBeNull();

        const scene10Key = screen.getByRole('button', { name: 'Launch scene 10' });
        expect(scene10Key.querySelector('b')).toHaveClass('tabular-nums', 'text-base');
        expect(scene10Key.querySelector('.daw-led')).toHaveClass('shrink-0');
        expect(screen.getByRole('button', { name: 'Launch scene 1' }).querySelector('b')).toHaveClass('text-xl');

        const slotsGrid = container.querySelector<HTMLElement>('.session-lines');
        expect(slotsGrid?.style.gridTemplateRows).toBe('repeat(10, 44px)');

        const headerList = screen.getByRole('list', { name: 'Session tracks' });
        expect(headerList).toHaveClass('sticky', 'top-0');
        expect(headerList.closest('.overflow-auto')).not.toBeNull();
    });

    it('still renders 8 scene keys when tracks have fewer than 8 clips', () => {
        showTracks([makeTrack({ clips: [makeClip('clip-a', 'Intro')] })]);
        render(<SessionView />);

        expect(screen.getAllByRole('button', { name: /^Launch scene \d+$/u })).toHaveLength(8);
    });

    it('sizes scene rows from visible session tracks only unless showHiddenTracks is enabled', () => {
        const tenClips = Array.from({ length: 10 }, (_, index) =>
            makeClip(`hidden-clip-${index + 1}`, `Hidden ${index + 1}`)
        );
        const hiddenTenClipTrack = makeTrack({
            id: 'track-hidden',
            name: 'Hidden 10',
            hidden: true,
            clips: tenClips,
        });
        showTracks([audio, hiddenTenClipTrack]);

        render(<SessionView />);
        expect(screen.getAllByRole('button', { name: /^Launch scene \d+$/u })).toHaveLength(8);

        act(() => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        });
        expect(screen.getAllByRole('button', { name: /^Launch scene \d+$/u })).toHaveLength(10);
    });

    it('omits hidden tracks and descendants of hidden folders unless showHiddenTracks is enabled', () => {
        const hiddenTrack = makeTrack({
            id: 'track-hidden',
            name: 'Hidden Track',
            hidden: true,
            clips: [makeClip('clip-h', 'Secret')],
        });
        const hiddenFolder = makeTrack({
            id: 'folder-hidden',
            name: 'Hidden Folder',
            kind: 'folder',
            hidden: true,
        });
        const childOfHiddenFolder = makeTrack({
            id: 'track-child',
            name: 'Folder Child',
            parentId: 'folder-hidden',
            clips: [makeClip('clip-child', 'Inside')],
        });
        showTracks([audio, hiddenTrack, hiddenFolder, childOfHiddenFolder]);

        render(<SessionView />);

        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1']);
        expect(screen.queryByRole('button', { name: /Hidden Track/u })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Folder Child/u })).not.toBeInTheDocument();

        act(() => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        });

        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1', 'Hidden Track', 'Folder Child']);
        expect(screen.getByRole('button', { name: 'Hidden Track scene 1 - Secret' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Folder Child scene 1 - Inside' })).toBeInTheDocument();
    });

    it('preserves activeSlots for a playing track when hidden and shows it lit again when revealed', () => {
        const { rerender } = render(<SessionView />);

        press('Audio 1 scene 1 - Intro');
        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a' });

        showTracks([
            makeTrack({ hidden: true, clips: [makeClip('clip-a', 'Intro'), makeClip('clip-b', 'Break')] }),
            midi,
        ]);
        rerender(<SessionView />);

        expect(columnHeads().map((head) => head.textContent)).toEqual(['Midi 1']);
        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a' });

        act(() => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        });

        expect(columnHeads().map((head) => head.textContent)).toEqual(['Audio 1', 'Midi 1']);
        const restoredClip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        expect(restoredClip).toHaveAttribute('aria-pressed', 'true');
        expect(restoredClip.querySelector('.daw-led')).not.toBeNull();
    });

    it('keeps a hidden track active slot when launching a visible scene and shows both lit when revealed', () => {
        const hiddenTrack = makeTrack({
            id: 'track-hidden',
            name: 'Hidden Track',
            hidden: true,
            clips: [makeClip('clip-h', 'Secret')],
        });
        sessionLaunchStore.set({ activeSlots: { 'track-hidden': 'clip-h' } });
        showTracks([audio, hiddenTrack]);

        render(<SessionView />);

        press('Launch scene 1');

        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a', 'track-hidden': 'clip-h' });

        act(() => {
            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
        });

        const visibleClip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        expect(visibleClip).toHaveAttribute('aria-pressed', 'true');
        const hiddenClip = screen.getByRole('button', { name: 'Hidden Track scene 1 - Secret' });
        expect(hiddenClip).toHaveAttribute('aria-pressed', 'true');
        expect(hiddenClip.querySelector('.daw-led')).not.toBeNull();
    });

    it('shows empty state, disables Stop all, and keeps activeSlots when all tracks are hidden', () => {
        sessionLaunchStore.set({ activeSlots: { 'track-1': 'clip-a' } });
        showTracks([makeTrack({ hidden: true, clips: [makeClip('clip-a', 'Intro')] })]);

        render(<SessionView />);

        expect(screen.getByText('No session tracks yet')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Stop all clips' })).toBeDisabled();
        expect(launchedSlots()).toEqual({ 'track-1': 'clip-a' });
    });

    it('binds the shared sticky rail and track-head geometry constants across the session grid and empty state', () => {
        const { rerender } = render(<SessionView />);

        const { scroller, grid, floor, shadow } = getSessionGridElements();
        expect(scroller.style.scrollPaddingLeft).toBe('81px');
        expect(scroller.style.scrollPaddingTop).toBe('30px');
        expect(grid.style.gridTemplateColumns).toBe('81px auto');
        expect(grid.style.gridTemplateRows).toBe('30px auto');
        expect(columnHeads().map((head) => head.style.height)).toEqual(['30px', '30px']);
        expect(floor.style.top).toBe('30px');
        expect(floor.style.left).toBe('80px');
        expect(shadow.style.top).toBe('30px');
        expect(shadow.style.left).toBe('80px');
        expect(screen.getByRole('button', { name: 'Launch scene 1' }).style.scrollMarginLeft).toBe('-81px');

        showTracks([]);
        rerender(<SessionView />);

        const emptyContainer = screen.getByText('No session tracks yet').closest<HTMLElement>('.daw-recess');
        expect(emptyContainer?.style.top).toBe('30px');
    });

    it('scrolls a left-occluded focused clip clear of the sticky scene rail', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 240, top: 0, width: 250, height: 200 },
            offsetWidth: 250,
            clientWidth: 250,
            scrollLeft: 40,
        });
        mockElementBox(clip, { left: 283, top: 33, width: 102, height: 40 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(2);
    });

    it('scales viewport coordinates under 200% CSS zoom before adjusting scrollLeft and scrollTop', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 480, top: 0, width: 500, height: 400 },
            offsetWidth: 250,
            offsetHeight: 200,
            clientWidth: 250,
            clientHeight: 200,
            scrollLeft: 40,
            scrollTop: 30,
        });
        mockElementBox(clip, { left: 566, top: 6, width: 204, height: 80 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(2);
        expect(scroller.scrollTop).toBe(3);
    });

    it('scrolls a right-clipped focused clip left into view while staying clear of the scene rail', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 0, top: 0, width: 250, height: 200 },
            offsetWidth: 250,
            clientWidth: 250,
            scrollLeft: 0,
        });
        mockElementBox(clip, { left: 188, top: 33, width: 102, height: 40 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(40);
    });

    it('keeps the start edge of a wide focused clip clear of the sticky scene rail', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 0, top: 0, width: 150, height: 200 },
            offsetWidth: 150,
            clientWidth: 150,
            scrollLeft: 0,
        });
        mockElementBox(clip, { left: 83, top: 33, width: 102, height: 40 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(2);
    });

    it('leaves scrollLeft and scrollTop unchanged when a focused clip is already unobstructed', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 0, top: 0, width: 250, height: 200 },
            offsetWidth: 250,
            offsetHeight: 200,
            clientWidth: 250,
            clientHeight: 200,
            scrollLeft: 12,
            scrollTop: 18,
        });
        mockElementBox(clip, { left: 81, top: 30, width: 102, height: 40 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(12);
        expect(scroller.scrollTop).toBe(18);
    });

    it('scrolls a vertically occluded or bottom-clipped focused clip clear of heads and bottom', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });

        mockScrollerBox(scroller, {
            rect: { left: 0, top: 0, width: 250, height: 251 },
            offsetWidth: 250,
            offsetHeight: 251,
            clientWidth: 250,
            clientHeight: 251,
            scrollTop: 30,
        });
        mockElementBox(clip, { left: 81, top: 3, width: 102, height: 40 });
        fireEvent.focus(clip);
        expect(scroller.scrollTop).toBe(3);

        mockScrollerBox(scroller, {
            rect: { left: 0, top: 0, width: 250, height: 100 },
            offsetWidth: 250,
            offsetHeight: 100,
            clientWidth: 250,
            clientHeight: 100,
            scrollTop: 0,
        });
        mockElementBox(clip, { left: 81, top: 75, width: 102, height: 40 });
        fireEvent.focus(clip);
        expect(scroller.scrollTop).toBe(15);
    });

    it('does not scroll horizontally when focusing a scene key', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const sceneKey = screen.getByRole('button', { name: 'Launch scene 1' });
        mockScrollerBox(scroller, {
            rect: { left: 240, top: 0, width: 250, height: 200 },
            offsetWidth: 250,
            clientWidth: 250,
            scrollLeft: 40,
        });
        mockElementBox(sceneKey, { left: 241, top: 33, width: 74, height: 40 });

        fireEvent.focus(sceneKey);

        expect(scroller.scrollLeft).toBe(40);
    });

    it('accounts for non-zero clientLeft and clientTop border offsets when scrolling a focused clip', () => {
        render(<SessionView />);
        const { scroller } = getSessionGridElements();
        const clip = screen.getByRole('button', { name: 'Audio 1 scene 1 - Intro' });
        mockScrollerBox(scroller, {
            rect: { left: 100, top: 50, width: 252, height: 204 },
            offsetWidth: 252,
            offsetHeight: 204,
            clientWidth: 250,
            clientHeight: 200,
            clientLeft: 1,
            clientTop: 2,
            scrollLeft: 40,
            scrollTop: 30,
        });
        mockElementBox(clip, { left: 144, top: 55, width: 102, height: 40 });

        fireEvent.focus(clip);

        expect(scroller.scrollLeft).toBe(2);
        expect(scroller.scrollTop).toBe(3);
    });
});
