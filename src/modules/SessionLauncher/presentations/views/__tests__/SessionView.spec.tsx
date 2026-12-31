import { type ReactNode } from 'react';

import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

describe('SessionView', () => {
    beforeEach(() => {
        sessionLaunchStore.set({ activeSlots: {} });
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

        expect(launchedSlots()).toEqual({ 'track-1': 0 });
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
        sessionLaunchStore.set({ activeSlots: { 'track-1': 0 } });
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

        expect(launchedSlots()).toEqual({ 'track-1': 0, 'track-2': 0 });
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

    it.each<[string, Record<string, number>]>([
        ['one clip of the row is stopped', { 'track-1': 0 }],
        ['another clip is launched as well', { 'track-1': 1, 'track-2': 0 }],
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

        expect(launchedSlots()).toEqual({ 'track-1': 2, 'track-2': 2 });
        expect(screen.getByRole('button', { name: 'Launch scene 3' })).not.toHaveAttribute('aria-pressed');
    });

    it('stops every clip from the Stop all key above the scene keys', () => {
        sessionLaunchStore.set({ activeSlots: { 'track-1': 0, 'track-2': 0 } });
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
        sessionLaunchStore.set({ activeSlots: { 'track-1': 1, 'track-2': 3 } });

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

        expect(launchedSlots()).toEqual({ 'track-1': 0, 'bus-1': 0 });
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

        expect(launchedSlots()).toEqual({ 'track-1': 0 });
    });

    it('shows the empty project when only the master row exists', () => {
        showTracks([makeTrack({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' })]);

        render(<SessionView />);

        expect(screen.getByText('No session tracks yet')).toBeInTheDocument();
    });
});
