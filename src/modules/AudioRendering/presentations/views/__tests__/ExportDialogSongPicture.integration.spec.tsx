import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { defaultMarkerStoreState, defaultTrackState, markerStore, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack } from '#/modules/Arrangement/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { ExportDialog } from '../ExportDialog';

const exportSettingsKey = 'sourdaw:export-settings';

type TrackFixture = { name: string; startBeat: number; endBeat: number; muted?: boolean };

/** One audio track per fixture, each holding one clip. */
const seedTracks = (fixtures: readonly TrackFixture[]): void => {
    const tracks = fixtures.map((fixture) => ({
        ...createTrack({ name: fixture.name, kind: 'audio' }),
        muted: fixture.muted === true,
    }));
    trackStore.set({ ...defaultTrackState, tracks });
    for (const [position, fixture] of fixtures.entries()) {
        const track = tracks[position];
        if (!track) {
            throw new Error('Track fixture was not created');
        }
        const clip = addClip({
            trackId: track.id,
            name: fixture.name,
            type: 'audio',
            startBeat: fixture.startBeat,
            endBeat: fixture.endBeat,
        });
        expect(clip).not.toBeNull();
    }
};

const openPicture = (): HTMLElement => {
    render(<ExportDialog open onClose={() => {}} />);
    return screen.getByRole('img', { name: /^Song picture/ });
};

type Report = (entries: { contentRect: { width: number } }[]) => void;

/** Reports `width` for the picture's ground, which jsdom never lays out. */
const measurePictureAt = (width: number): void => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            report: Report;

            constructor(report: Report) {
                this.report = report;
            }

            observe(element: Element): void {
                if (element.querySelector(':scope > svg[role="img"]')) {
                    this.report([{ contentRect: { width } }]);
                }
            }

            unobserve(): void {}

            disconnect(): void {}
        }
    );
};

const linesIn = (picture: Element, layer: 'lit' | 'unlit'): string[] =>
    Array.from(picture.querySelectorAll(`[data-layer="${layer}"] path`), (line) => line.getAttribute('d') ?? '');

const drawnLinesIn = (picture: Element, layer: 'lit' | 'unlit'): number =>
    linesIn(picture, layer).filter((path) => path !== '').length;

describe('the Export audio song picture', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        localStorage.removeItem(exportSettingsKey);
        // At 120 BPM two beats last one second.
        transportStore.set({ ...defaultTransportState, tempo: 120, loopStart: 8, loopEnd: 16 });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        trackStore.set(defaultTrackState);
        markerStore.set(defaultMarkerStoreState);
        transportStore.set(defaultTransportState);
        localStorage.removeItem(exportSettingsKey);
    });

    it('lights the whole project and names its sections', () => {
        seedTracks([
            { name: 'Keys', startBeat: 0, endBeat: 8 },
            { name: 'Bass', startBeat: 8, endBeat: 16 },
        ]);
        markerStore.set({
            markers: [],
            sections: [
                { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 8, color: '#446688' },
                { id: 'chorus', name: 'Chorus', startBeat: 8, endBeat: 16, color: '#884466' },
            ],
        });

        const picture = openPicture();

        expect(picture).toHaveAccessibleName(
            'Song picture. The export covers 0:00.0 to 0:08.0 with a 2.00 s tail. ' +
                'Tracks with clips that sound in it: 2 of 2. Parts: Intro, Chorus.'
        );
        expect(within(screen.getByRole('dialog')).getByText('Chorus')).toBeInTheDocument();
        expect(drawnLinesIn(picture, 'lit')).toBe(2);
        expect(picture.querySelectorAll('[data-edge]')).toHaveLength(0);
    });

    it('draws to its measured width and leaves out a name its part has no room for', () => {
        measurePictureAt(200);
        seedTracks([{ name: 'Keys', startBeat: 0, endBeat: 16 }]);
        markerStore.set({
            markers: [],
            sections: [
                { id: 'intro', name: 'Intro', startBeat: 0, endBeat: 8, color: '#446688' },
                { id: 'rebuild', name: 'Breakdown and rebuild', startBeat: 8, endBeat: 16, color: '#884466' },
            ],
        });

        const picture = openPicture();

        expect(picture).toHaveAttribute('viewBox', '0 1 200 102');
        expect(within(screen.getByRole('dialog')).getByText('Intro')).toBeInTheDocument();
        expect(screen.queryByText('Breakdown and rebuild')).not.toBeInTheDocument();
        expect(picture).toHaveAccessibleName(/Parts: Intro, Breakdown and rebuild\./);
    });

    it('follows the chosen render range', () => {
        seedTracks([
            { name: 'Keys', startBeat: 0, endBeat: 8 },
            { name: 'Bass', startBeat: 8, endBeat: 24 },
        ]);
        const picture = openPicture();

        fireEvent.click(screen.getByRole('radio', { name: /^Loop region/ }));

        expect(picture).toHaveAccessibleName(
            'Song picture. The export covers 0:04.0 to 0:08.0 with a 2.00 s tail. ' +
                'Tracks with clips that sound in it: 1 of 2.'
        );
        expect(drawnLinesIn(picture, 'lit')).toBe(1);
        expect(drawnLinesIn(picture, 'unlit')).toBe(2);
        expect(picture.querySelectorAll('[data-edge]')).toHaveLength(2);
    });

    it('leaves a muted track unlit in a mixdown and lights it in stems', () => {
        seedTracks([
            { name: 'Keys', startBeat: 0, endBeat: 8 },
            { name: 'Old print', startBeat: 0, endBeat: 32, muted: true },
        ]);
        const picture = openPicture();

        expect(picture).toHaveAccessibleName(
            'Song picture. The export covers 0:00.0 to 0:04.0 with a 2.00 s tail. ' +
                'Tracks with clips that sound in it: 1 of 2.'
        );
        expect(drawnLinesIn(picture, 'lit')).toBe(1);

        fireEvent.click(screen.getByTestId('export-mode-stems'));

        expect(picture).toHaveAccessibleName(
            'Song picture. The export covers 0:00.0 to 0:16.0 with a 2.00 s tail. ' +
                'Tracks with clips that sound in it: 2 of 2.'
        );
        expect(drawnLinesIn(picture, 'lit')).toBe(2);
    });

    it('takes the tail length set by hand', () => {
        seedTracks([{ name: 'Keys', startBeat: 0, endBeat: 8 }]);
        const picture = openPicture();
        const detected = picture.querySelector('[data-part="tail"]')?.getAttribute('d');

        fireEvent.click(screen.getByLabelText('Auto-detect'));
        fireEvent.change(screen.getByLabelText('Tail seconds'), { target: { value: '6' } });

        expect(picture).toHaveAccessibleName(/with a 6\.00 s tail\./);
        expect(picture.querySelector('[data-part="tail"]')?.getAttribute('d')).not.toBe(detected);
    });

    it('says an empty project has no clips and still shows what would be exported', () => {
        const picture = openPicture();

        expect(picture).toHaveAccessibleName(
            'Song picture: no clips in the project. The export covers 0:00.0 to 0:08.0 with a 2.00 s tail.'
        );
        expect(screen.getByText('No clips yet')).toBeInTheDocument();
        expect(linesIn(picture, 'lit')).toEqual([]);
    });

    it('shares lines between neighbouring tracks once there are more than fit', () => {
        seedTracks(Array.from({ length: 70 }, (_, index) => ({ name: `Take ${index}`, startBeat: 0, endBeat: 8 })));

        const picture = openPicture();

        expect(linesIn(picture, 'lit')).toHaveLength(35);
        expect(picture).toHaveAccessibleName(/Tracks with clips that sound in it: 70 of 70\./);
    });
});
