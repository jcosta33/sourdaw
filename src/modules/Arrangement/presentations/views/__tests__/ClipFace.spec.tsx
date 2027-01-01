import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { holdAudioBufferForSession } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';
import { CLIP_COLOR_PRESETS, TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { SECTION_COLORS, TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import { forEachMidiPreviewShape } from '../../../models/MidiPreviewGeometry';
import { type Clip, createTrack, type Device } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { readTimelinePalette } from '../../renderers/timelinePalette';
import { ClipFace } from '../ClipFace';

vi.mock('../../../models/MidiPreviewGeometry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../models/MidiPreviewGeometry')>();
    return { ...actual, forEachMidiPreviewShape: vi.fn(actual.forEachMidiPreviewShape) };
});

/** Every token the clip's inks are mixed from. */
const INK_TOKENS = [
    '--color-timeline-lane',
    '--color-timeline-folder-row',
    '--color-timeline-folder-lane',
    '--color-clip-body-top-ground',
    '--color-clip-body-bottom-ground',
    '--color-clip-note-ground',
    '--color-clip-name',
    '--color-clip-edge',
    '--color-clip-mark',
    '--color-clip-ring',
    '--color-lit',
    '--color-text-primary',
    '--timeline-clip-source',
    '--track-color-max-chroma',
    '--timeline-clip-edge-weight',
    '--timeline-clip-body-top-weight',
    '--timeline-clip-body-bottom-weight',
    '--timeline-clip-handle-alpha',
];

const STOCK_COLOURS = [...TRACK_COLOR_PALETTE, ...SECTION_COLORS, ...TRACK_COLOR_PRESETS, ...CLIP_COLOR_PRESETS];

const NOTES = [
    { id: 'n1', pitch: 48, startBeat: 0, duration: 1, velocity: 100 },
    { id: 'n2', pitch: 60, startBeat: 2, duration: 1, velocity: 100 },
];

const TOASTER: Device = { id: 'drums', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} };

function applyTheme(theme: Theme): void {
    for (const name of INK_TOKENS) {
        document.documentElement.style.setProperty(name, readThemeToken(theme, name));
    }
    resetResolvedTokenCache();
}

function showClip(clip: Partial<Clip> = {}, trackColor = '#3355aa', muted = false, devices: Device[] = []): void {
    const track = createTrack({ id: 'track-1', name: 'Keys', kind: 'midi', color: trackColor });
    trackStore.set({
        tracks: [
            {
                ...track,
                muted,
                devices,
                clips: [
                    {
                        id: 'clip-1',
                        trackId: 'track-1',
                        name: 'Intro',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '',
                        locked: false,
                        muted: false,
                        ...clip,
                    },
                ],
            },
        ],
        selectedTrackId: null,
    });
}

function setNotes(notes: typeof NOTES): void {
    midiStore.set({ notesByClipId: { 'clip-1': notes }, ccByClipId: {}, pitchBendByClipId: {} });
}

function twoSecondBuffer(level = 0.5, loudest = level): AudioBuffer {
    const samples = new Float32Array(96_000).fill(level);
    samples.fill(loudest, 48_000, 60_000);
    return {
        sampleRate: 48_000,
        length: 96_000,
        duration: 2,
        numberOfChannels: 1,
        getChannelData: () => samples,
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
    };
}

const face = (marker?: string) => <ClipFace trackId="track-1" clipId="clip-1" marker={marker} />;

function parts(container: HTMLElement) {
    const body = container.querySelector<HTMLElement>('[data-slot="clip-body"]');
    return {
        top: body?.style.getPropertyValue('--clip-top') ?? '',
        bottom: body?.style.getPropertyValue('--clip-bottom') ?? '',
        body,
        preview: container.querySelector('svg'),
        path: container.querySelector('svg path')?.getAttribute('d') ?? '',
    };
}

/** A hex or `rgb()` colour as six-digit hex. */
function toHex(colour: string): string {
    if (colour.startsWith('#')) {
        return colour;
    }
    const channels = (colour.match(/[\d.]+/gu) ?? []).slice(0, 3);
    return `#${channels.map((channel) => Math.round(Number(channel)).toString(16).padStart(2, '0')).join('')}`;
}

const alphaOf = (colour: string): number => Number(/^rgba\(.*,\s*([\d.]+)\)$/u.exec(colour)?.[1] ?? 1);

/** What a body colour paints: the colour itself, or its wash over the lane. */
function painted(colour: string, theme: Theme): string {
    const wash = /^color-mix\(in srgb, (.+) ([\d.]+)%, var\(--color-timeline-lane\)\)$/u.exec(colour);
    if (!wash) {
        return toHex(colour);
    }
    return mix(toHex(wash[1] ?? ''), readThemeToken(theme, '--color-timeline-lane'), Number(wash[2]) / 100);
}

describe('ClipFace', () => {
    beforeEach(() => {
        applyTheme('dark');
        setNotes(NOTES);
        showClip();
        vi.mocked(forEachMidiPreviewShape).mockClear();
    });

    afterEach(() => {
        for (const name of INK_TOKENS) {
            document.documentElement.style.removeProperty(name);
        }
        resetResolvedTokenCache();
    });

    it('shows the clip name, whole in its tooltip', () => {
        render(face());

        expect(screen.getByText('Intro')).toHaveAttribute('title', 'Intro');
    });

    it('takes its body from the arrangement inks of the track colour', () => {
        const { container } = render(face());

        const ink = readTimelinePalette().clipInk('#3355aa', 'rest');
        expect(parts(container).top).toBe(ink.bodyTop.css);
        expect(parts(container).bottom).toBe(ink.bodyBottom.css);
        expect(parts(container).preview).toHaveAttribute('fill', ink.content.css);
    });

    it('prefers the clip’s own colour to the track’s', () => {
        showClip({ color: '#aa3355' });

        const { container } = render(face());

        expect(parts(container).top).toBe(readTimelinePalette().clipInk('#aa3355', 'rest').bodyTop.css);
    });

    it.each([
        ['its own mute', { muted: true }, false],
        ['its track’s mute', {}, true],
    ])('washes the clip into the lane for %s', (_case, clip, trackMuted) => {
        showClip(clip, '#3355aa', trackMuted);

        const { container } = render(face());

        const palette = readTimelinePalette();
        const ink = palette.clipInk('#3355aa', 'muted');
        expect(parts(container).top).toBe(`color-mix(in srgb, ${ink.bodyTop.css} 38%, var(--color-timeline-lane))`);
        expect(parts(container).preview).toHaveAttribute('fill', ink.content.css);
        expect(alphaOf(screen.getByText('Intro').style.color)).toBeCloseTo(alphaOf(palette.clipNameInk(true).css), 2);
    });

    it('draws the notes as one path', () => {
        const { container } = render(face());

        expect(container.querySelectorAll('svg path')).toHaveLength(1);
        expect(parts(container).path.match(/M/gu)).toHaveLength(2);
    });

    it('leaves a pixel of floor between back-to-back notes of one pitch', () => {
        setNotes(
            [0, 1, 2, 3].map((beat) => ({ id: `n${beat}`, pitch: 60, startBeat: beat, duration: 1, velocity: 100 }))
        );

        const { container } = render(face());

        expect(parts(container).path).toBe(
            'M0 6h21.5v6h-21.5zM22.5 6h21.5v6h-21.5zM45 6h21.5v6h-21.5zM67.5 6h22.5v6h-22.5z'
        );
    });

    it('draws fewer strokes than notes in a run closer than two pixels', () => {
        // Eight sixty-fourth notes, which start about 1.4 px apart.
        setNotes(
            Array.from({ length: 8 }, (_, step) => ({
                id: `n${step}`,
                pitch: 60,
                startBeat: step / 16,
                duration: 1 / 16,
                velocity: 100,
            }))
        );

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 6h1v6h-1zM3 6h0.5v6h-0.5zM5.5 6h1v6h-1zM8.5 6h1v6h-1zM10.5 6h1v6h-1z');
    });

    it('keeps a fast run that starts right after a note', () => {
        // The run's notes start under a pixel apart, so they arrive as one wide stroke.
        const run = Array.from({ length: 32 }, (_, step) => ({
            id: `run${step}`,
            pitch: 60,
            startBeat: 1 / 16 + step / 32,
            duration: 1 / 32,
            velocity: 100,
        }));
        setNotes([{ id: 'n0', pitch: 60, startBeat: 0, duration: 1 / 16, velocity: 100 }, ...run]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 6h1v6h-1zM2 6h22.5v6h-22.5z');
    });

    it('keeps a held note whole when a shorter one of its pitch starts just inside it', () => {
        setNotes([
            { id: 'long', pitch: 60, startBeat: 0, duration: 2, velocity: 100 },
            { id: 'short', pitch: 60, startBeat: 1 / 16, duration: 1 / 2, velocity: 100 },
        ]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 6h45v6h-45z');
    });

    it('keeps a held note whole when a shorter one of its pitch starts well inside it', () => {
        setNotes([
            { id: 'long', pitch: 60, startBeat: 0, duration: 2, velocity: 100 },
            { id: 'short', pitch: 60, startBeat: 1, duration: 1 / 2, velocity: 100 },
        ]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 6h45v6h-45z');
    });

    it('keeps a held note whole when a shorter one of another pitch shares its pixel row', () => {
        // Over the three octaves from C2 to C5 the rows are under a pixel, so B3 and C4 stand on one foot.
        setNotes([
            { id: 'low', pitch: 36, startBeat: 0, duration: 1, velocity: 100 },
            { id: 'held', pitch: 59, startBeat: 0, duration: 4, velocity: 100 },
            { id: 'short', pitch: 60, startBeat: 2, duration: 1, velocity: 100 },
            { id: 'high', pitch: 72, startBeat: 0, duration: 1, velocity: 100 },
        ]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 11.5h22.5v0.5h-22.5zM0 4h90v0.5h-90zM0 0h22.5v0.5h-22.5z');
    });

    it('draws a loud drum hit in the place of a softer one that crowds it', () => {
        showClip({}, '#3355aa', false, [TOASTER]);
        // A flam: the accent starts 1 px after the soft hit.
        setNotes([
            { id: 'soft', pitch: 36, startBeat: 0, duration: 1 / 16, velocity: 64 },
            { id: 'loud', pitch: 36, startBeat: 1 / 20, duration: 1 / 16, velocity: 127 },
        ]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 0h2.5v12h-2.5z');
    });

    it('thins drum hits of different velocity against one another', () => {
        showClip({}, '#3355aa', false, [TOASTER]);
        // Loud and soft in turn, about 1.4 px apart.
        setNotes(
            [127, 64, 127, 64].map((velocity, step) => ({
                id: `hit${step}`,
                pitch: 36,
                startBeat: step / 16,
                duration: 1 / 16,
                velocity,
            }))
        );

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 0h1v12h-1zM3 0h0.5v12h-0.5z');
    });

    it('thins and trims each pitch row without regard to the others', () => {
        setNotes(
            [48, 60].flatMap((pitch) =>
                [0, 1].map((beat) => ({
                    id: `n${pitch}-${beat}`,
                    pitch,
                    startBeat: beat,
                    duration: 1,
                    velocity: 100,
                }))
            )
        );

        const { container } = render(face());

        expect(parts(container).path).toBe(
            'M0 11h21.5v1h-21.5zM22.5 11h22.5v1h-22.5zM0 0h21.5v1h-21.5zM22.5 0h22.5v1h-22.5z'
        );
    });

    it('pictures only the first four bars of a long note clip', () => {
        showClip({ endBeat: 64 });
        setNotes([...NOTES, { id: 'n3', pitch: 55, startBeat: 40, duration: 1, velocity: 100 }]);

        const { container } = render(face());

        expect(parts(container).path.match(/M/gu)).toHaveLength(2);
    });

    it('pictures the first later four bars that hold notes when a clip opens on silence', () => {
        showClip({ endBeat: 64 });
        setNotes([{ id: 'n3', pitch: 55, startBeat: 40, duration: 1, velocity: 100 }]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M45 6h5.5v6h-5.5z');
    });

    it('pictures a note on the first beat of a later four bars in those bars', () => {
        showClip({ endBeat: 64 });
        setNotes([{ id: 'n3', pitch: 55, startBeat: 16, duration: 1, velocity: 100 }]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M0 6h5.5v6h-5.5z');
    });

    it('spaces the hits after a long silence as a clip of four bars spaces them', () => {
        const hits = (firstBeat: number, count: number) =>
            Array.from({ length: count }, (_, step) => ({
                id: `hit${step}`,
                pitch: 36,
                startBeat: firstBeat + step,
                duration: 1,
                velocity: 100,
            }));
        showClip({ endBeat: 16 }, '#3355aa', false, [TOASTER]);
        setNotes(hits(0, 16));
        const short = render(face());
        const fourBars = parts(short.container).path;
        short.unmount();

        showClip({ endBeat: 400 }, '#3355aa', false, [TOASTER]);
        setNotes(hits(64, 336));
        const { container } = render(face());

        expect(fourBars.match(/M/gu)).toHaveLength(16);
        expect(parts(container).path).toBe(fourBars);
    });

    it('finds the notes of a clip that does not start at beat 0', () => {
        showClip({ startBeat: 32, endBeat: 96 });
        setNotes([{ id: 'n3', pitch: 55, startBeat: 40, duration: 1, velocity: 100 }]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M45 6h5.5v6h-5.5z');
    });

    it('keeps the last four bars it pictures inside the clip', () => {
        showClip({ endBeat: 20 });
        setNotes([{ id: 'n3', pitch: 55, startBeat: 18, duration: 1, velocity: 100 }]);

        const { container } = render(face());

        expect(parts(container).path).toBe('M79 6h5.5v6h-5.5z');
    });

    it('keeps the loop a long note clip implies when it pictures only the opening', () => {
        // The offset sends the first note round to the end of a loop as long as the clip.
        showClip({ endBeat: 64, loopEnabled: true, midiOffsetBeats: 2 });

        const { container } = render(face());

        expect(parts(container).path.match(/M/gu)).toHaveLength(1);
    });

    it('draws no picture for a clip with no notes', () => {
        setNotes([]);

        const { container } = render(face());

        expect(parts(container).preview).toBeNull();
    });

    it('draws no waveform while the audio is not loaded', () => {
        showClip({ type: 'audio', audioBufferId: 'take-1' });

        const { container } = render(face());

        expect(parts(container).preview).toBeNull();
    });

    it('draws the waveform of an audio clip from its cached peaks', () => {
        showClip({ type: 'audio', audioBufferId: 'take-2' });
        holdAudioBufferForSession({ bufferId: 'take-2', buffer: twoSecondBuffer() });

        const { container } = render(face());

        expect(parts(container).path).toMatch(/^M0 6L0 3/u);
    });

    it('draws the waveform when its audio reaches the cache after the face is drawn', () => {
        showClip({ type: 'audio', audioBufferId: 'late-take' });
        const { container } = render(face());
        expect(parts(container).preview).toBeNull();

        act(() => {
            holdAudioBufferForSession({ bufferId: 'late-take', buffer: twoSecondBuffer() });
        });

        expect(parts(container).path).toMatch(/^M0 6L0 3L/u);
    });

    it('draws the waveform again when its audio is replaced', () => {
        showClip({ type: 'audio', audioBufferId: 'replaced-take' });
        holdAudioBufferForSession({ bufferId: 'replaced-take', buffer: twoSecondBuffer(0.25) });
        const { container } = render(face());
        expect(parts(container).path).toMatch(/^M0 6L0 4\.5L/u);

        act(() => {
            holdAudioBufferForSession({ bufferId: 'replaced-take', buffer: twoSecondBuffer() });
        });

        expect(parts(container).path).toMatch(/^M0 6L0 3L/u);
    });

    it.each([
        ['ending on a whole pass', 256, '1.41'],
        ['ending on a part of a pass narrower than a bin', 357, '1.01'],
    ])('draws every pass of a looped audio clip %s', (_case, endBeat, firstPassEnd) => {
        showClip({ type: 'audio', audioBufferId: `loop-${endBeat}`, endBeat, loopEnabled: true, loopLength: 4 });
        holdAudioBufferForSession({ bufferId: `loop-${endBeat}`, buffer: twoSecondBuffer() });

        const { container } = render(face());

        const { path } = parts(container);
        const firstPass = `M0 6L0 3L${firstPassEnd} 3L${firstPassEnd} 9L0 9z`;
        expect(path.slice(0, firstPass.length)).toBe(firstPass);
        expect(path.match(/M/gu)).toHaveLength(Math.ceil(endBeat / 4));
        expect(path).toContain('L90 3L90 9');
    });

    it.each([364, 512])(
        'draws a loop with more passes than pixels as one band at its peak, %i beats long',
        (endBeat) => {
            showClip({ type: 'audio', audioBufferId: `band-${endBeat}`, endBeat, loopEnabled: true, loopLength: 4 });
            holdAudioBufferForSession({ bufferId: `band-${endBeat}`, buffer: twoSecondBuffer(0.25, 0.75) });

            const { container } = render(face());

            expect(parts(container).path).toBe('M0 1.5h90v9h-90z');
        }
    );

    it('builds the path again only when the clip’s content changes', () => {
        const view = render(face());
        const first = parts(view.container).path;

        view.rerender(face('lamp'));
        view.rerender(face());

        expect(forEachMidiPreviewShape).toHaveBeenCalledTimes(1);

        act(() => {
            setNotes([...NOTES, { id: 'n3', pitch: 72, startBeat: 3, duration: 1, velocity: 100 }]);
        });

        expect(forEachMidiPreviewShape).toHaveBeenCalledTimes(2);
        expect(parts(view.container).path).not.toBe(first);
    });

    it('gives the preview way to a marker at the start of its row', () => {
        const view = render(face());
        expect(parts(view.container).preview).toHaveClass('w-[90px]');

        view.rerender(face('lamp'));

        expect(screen.getByText('lamp')).toBeInTheDocument();
        expect(parts(view.container).preview).toHaveClass('w-[73px]');
    });

    it('keeps an edge in forced colours, where its gradient is dropped', () => {
        const { container } = render(face());

        expect(parts(container).body).toHaveClass('forced-colors:border', 'forced-colors:bg-none');
    });

    it('follows a change of theme', async () => {
        const { container } = render(face());
        const dark = parts(container).top;

        applyTheme('light');

        await waitFor(() => {
            expect(parts(container).top).not.toBe(dark);
        });
        expect(parts(container).top).toBe(readTimelinePalette().clipInk('#3355aa', 'rest').bodyTop.css);
    });

    it.each(THEMES.flatMap((theme) => STOCK_COLOURS.map((colour) => [theme, colour] as const)))(
        'reads in the %s theme on %s, muted or not: name 4.5:1, notes and lamp 3:1',
        (theme, colour) => {
            applyTheme(theme);
            // In light the lamp's amber is carried by the dark ring round it; dark draws no ring.
            const seat = readThemeToken(theme, '--color-lamp-seat');
            let lamp = seat;
            if (seat === 'transparent') {
                lamp = readThemeToken(theme, '--color-lamp');
            }

            for (const muted of [false, true]) {
                showClip({ muted }, colour);
                const { container, unmount } = render(face());
                const bodies = [painted(parts(container).top, theme), painted(parts(container).bottom, theme)];
                const nameInk = screen.getByText('Intro').style.color;
                const notes = toHex(parts(container).preview?.getAttribute('fill') ?? '');

                for (const body of bodies) {
                    const name = mix(toHex(nameInk), body, alphaOf(nameInk));
                    expect(contrastRatio(name, body)).toBeGreaterThanOrEqual(4.5);
                    expect(contrastRatio(notes, body)).toBeGreaterThanOrEqual(3);
                    expect(contrastRatio(lamp, body)).toBeGreaterThanOrEqual(3);
                }
                unmount();
            }
        }
    );
});
