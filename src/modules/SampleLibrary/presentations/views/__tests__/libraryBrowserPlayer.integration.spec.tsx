import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditionOutputStore } from '#/modules/ControlRoom/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { makeMusicalKey, toBpm, type SampleRecord } from '../../../models/LibraryTypes';
import { defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { LibraryBrowser } from '../LibraryBrowser';
import { type LibraryPreview } from '../libraryPreviewTypes';
import { LibrarySourceBpmDraftsProvider } from '../LibrarySourceBpmDrafts';

const engine = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    let availability = 'stereo';
    return {
        getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => AudioBuffer | null>(),
        executeUserAppAction: vi.fn(),
        readCueAvailability: () => availability,
        subscribeCueAvailability: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        setCueAvailability: (next: string) => {
            availability = next;
            for (const listener of listeners) {
                listener();
            }
        },
    };
});

vi.mock('#/modules/AudioEngine/useCases', () => ({
    readAudioEngine: () => ({
        subscribeCueAvailability: engine.subscribeCueAvailability,
        getCueAvailability: engine.readCueAvailability,
    }),
    cacheAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: engine.getCachedAudioBuffer,
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: engine.executeUserAppAction,
}));

// The map is drawn on a canvas, which these cases do not read.
vi.mock('../SpatialMapRenderer', () => ({ SpatialMapRenderer: () => <div /> }));

const SYNC_NAME = 'Sync to project tempo';

function createBuffer(): AudioBuffer {
    const samples = new Float32Array(1000).fill(0.5);
    return { duration: 1, numberOfChannels: 1, getChannelData: () => samples } as unknown as AudioBuffer;
}

function createSample(id: string, displayName: string, analysis: SampleRecord['analysis']): SampleRecord {
    return {
        id,
        libraryRootId: 'root1',
        relativePath: `${displayName}.wav`,
        displayName,
        ext: 'wav',
        folder: '',
        sync: { exists: true, status: 'indexed' },
        format: { durationSec: 1 },
        analysis,
        tags: [],
        favorite: false,
    };
}

function createPreview() {
    const play = vi.fn();
    const schedule = () => null;
    const preview: LibraryPreview = {
        playingId: null,
        gain: 0.7,
        setGain: vi.fn(),
        begin: () => ({
            signal: new AbortController().signal,
            isCurrent: () => true,
            play,
            playFile: vi.fn(),
            stop: vi.fn(),
        }),
        prepareSync: vi.fn(() => schedule),
        stop: vi.fn(),
        auditioned: null,
        playheadSeconds: () => null,
    };
    return { preview, play, schedule };
}

function renderLibrary(preview: LibraryPreview) {
    return render(<LibraryBrowser preview={preview} />, { wrapper: LibrarySourceBpmDraftsProvider });
}

function sourceBpmFigure(): HTMLElement {
    return screen.getByRole('button', { name: /^Source BPM .*, type to change$/ });
}

function enterSourceBpm(value: string, key: 'Enter' | 'Escape'): void {
    fireEvent.click(sourceBpmFigure());
    const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key });
}

function fitLine(): HTMLElement | null {
    return screen.getByRole('status').parentElement;
}

function openOutputMenu(): void {
    fireEvent.keyDown(screen.getByRole('button', { name: /^Audition output/ }), { key: 'Enter' });
}

describe('Library sample player', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        engine.setCueAvailability('stereo');
        engine.getCachedAudioBuffer.mockReturnValue(null);
        auditionOutputStore.set('main');
        projectStore.set({ ...structuredClone(defaultProjectStoreState), keyRoot: 0, scaleName: 'major' });
        transportStore.set({ ...defaultTransportState, tempo: 136 });
        tempoMapStore.set({ changes: [] });
        libraryStore.set({
            ...defaultLibraryState,
            roots: [
                {
                    id: 'root1',
                    name: 'Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 2,
                    settings: { recursive: true },
                },
            ],
            samples: [
                createSample('sample1', 'Loop', { bpm: toBpm(132), key: makeMusicalKey('A', 'minor') }),
                createSample('sample2', 'Shot', undefined),
            ],
            folderTrees: {},
            activeRootId: 'root1',
        });
    });

    afterEach(() => {
        libraryStore.set({ ...defaultLibraryState, roots: [], samples: [], folderTrees: {} });
        projectStore.set(structuredClone(defaultProjectStoreState));
        transportStore.set(structuredClone(defaultTransportState));
        tempoMapStore.set({ changes: [] });
        auditionOutputStore.set('main');
    });

    it('takes the place of the audition form for the sample at the cursor', () => {
        renderLibrary(createPreview().preview);

        expect(screen.getByRole('group', { name: 'Player, Loop' })).toBeInTheDocument();
        expect(screen.queryByRole('checkbox')).toBeNull();
        expect(screen.queryByRole('combobox')).toBeNull();
        expect(screen.queryByText('Audition level')).toBeNull();
        expect(sourceBpmFigure()).toHaveTextContent('132');
        expect(screen.getByText('A minor')).toBeInTheDocument();
        expect(screen.getByText('of 0:01.0')).toBeInTheDocument();
        expect(fitLine()).toHaveTextContent('Relative key, 4 BPM slower');
        expect(screen.getByText('136 BPM, +0.5 semitones')).toHaveAttribute('title', '136 BPM, +0.5 semitones');
    });

    it('gives the line under the screen room only when it has something to say', () => {
        renderLibrary(createPreview().preview);
        expect(fitLine()).not.toHaveClass('sr-only');

        fireEvent.keyDown(screen.getByRole('option', { name: /^Sample Loop/ }), { key: 'ArrowDown' });
        expect(fitLine()).toHaveClass('sr-only');
        expect(screen.getByRole('status')).toBeEmptyDOMElement();

        fireEvent.click(screen.getByRole('button', { name: SYNC_NAME }));
        expect(fitLine()).not.toHaveClass('sr-only');
    });

    it('latches Sync and plays the next audition on the schedule the preview prepares', () => {
        const { preview, play, schedule } = createPreview();
        const buffer = createBuffer();
        engine.getCachedAudioBuffer.mockReturnValue(buffer);
        renderLibrary(preview);
        const sync = screen.getByRole('button', { name: SYNC_NAME });
        expect(sync).toHaveAttribute('aria-pressed', 'false');
        expect(sync).toHaveAccessibleDescription(/one pass from the next available bar/);

        fireEvent.click(sync);
        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));

        expect(sync).toHaveAttribute('aria-pressed', 'true');
        expect(preview.stop).toHaveBeenCalled();
        expect(preview.prepareSync).toHaveBeenLastCalledWith(132);
        expect(play).toHaveBeenLastCalledWith('sample1', buffer, schedule);
    });

    it('keeps a typed source BPM on Enter or leaving, drops it on Escape, and returns focus to the figure', () => {
        renderLibrary(createPreview().preview);
        fireEvent.click(sourceBpmFigure());
        const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
        expect(input).toHaveFocus();
        expect(input).toHaveAttribute('min', '20');
        expect(input).toHaveAttribute('max', '400');
        expect(input).toHaveClass('[appearance:textfield]', '[&::-webkit-inner-spin-button]:appearance-none');
        fireEvent.keyDown(input, { key: 'Escape' });

        enterSourceBpm('120', 'Enter');
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM 120, type to change');
        expect(sourceBpmFigure()).toHaveFocus();

        enterSourceBpm('90', 'Escape');
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM 120, type to change');
        expect(sourceBpmFigure()).toHaveFocus();

        fireEvent.click(sourceBpmFigure());
        const left = screen.getByRole('spinbutton', { name: 'Source BPM' });
        fireEvent.change(left, { target: { value: '100' } });
        fireEvent.blur(left);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM 100, type to change');
    });

    it('asks for a source BPM when Sync is on without a usable one, and says why in full', () => {
        renderLibrary(createPreview().preview);
        fireEvent.keyDown(screen.getByRole('option', { name: /^Sample Loop/ }), { key: 'ArrowDown' });
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        expect(sourceBpmFigure()).toHaveTextContent('-');

        fireEvent.click(screen.getByRole('button', { name: SYNC_NAME }));
        expect(screen.getByText('Needs a source BPM')).toBeInTheDocument();
        expect(fitLine()).toHaveTextContent('Enter a source BPM, 20 to 400');
        expect(fitLine()).toHaveTextContent('Source BPM is unknown.');

        enterSourceBpm('401', 'Enter');
        expect(fitLine()).toHaveTextContent('Source BPM is invalid.');
    });

    it('keeps an unavailable Cue focusable, names it with its reason and does nothing with it', () => {
        renderLibrary(createPreview().preview);
        openOutputMenu();
        const cue = screen.getByRole('menuitemradio', { name: /Cue 3\/4.*at least four channels/ });

        act(() => cue.focus());
        fireEvent.click(cue);

        expect(cue).toHaveFocus();
        expect(cue).toHaveAttribute('aria-disabled', 'true');
        expect(cue).not.toHaveAttribute('data-disabled');
        expect(engine.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('chooses an available Cue from the output menu', () => {
        engine.setCueAvailability('available');
        engine.executeUserAppAction.mockResolvedValue(undefined);
        renderLibrary(createPreview().preview);
        openOutputMenu();

        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Cue 3/4' }));

        expect(engine.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setAuditionOutput',
            payload: { destination: 'cue' },
        });
    });

    it('says once why a chosen Cue stopped being available', () => {
        engine.setCueAvailability('available');
        auditionOutputStore.set('cue');
        renderLibrary(createPreview().preview);
        expect(screen.getByRole('status')).toBeEmptyDOMElement();

        act(() => engine.setCueAvailability('native'));
        expect(screen.getByRole('status')).toHaveTextContent(
            'Cue is unavailable while native playback owns the output.'
        );

        fireEvent.keyDown(screen.getByRole('option', { name: /^Sample Loop/ }), { key: 'ArrowDown' });
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
        fireEvent.keyDown(screen.getByRole('option', { name: 'Sample Shot' }), { key: 'ArrowUp' });
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('sends the level to the preview and reads it as a percentage or as silent', () => {
        const { preview } = createPreview();
        const view = renderLibrary(preview);
        const level = screen.getByRole('slider', { name: 'Audition level' });
        expect(level).toHaveAttribute('aria-valuetext', '70%');

        fireEvent.keyDown(level, { key: 'Home' });
        expect(preview.setGain).toHaveBeenLastCalledWith(0);

        view.rerender(<LibraryBrowser preview={{ ...preview, gain: 0 }} />);
        expect(level).toHaveAttribute('aria-valuetext', 'Silent');
    });

    it('stays when the sound map is open, and leaves when no folder is open', () => {
        renderLibrary(createPreview().preview);

        fireEvent.click(screen.getByRole('button', { name: 'Timbral spatial map' }));
        expect(screen.getByRole('group', { name: 'Player, Loop' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Back to Folders from Samples' }));
        expect(screen.queryByRole('group', { name: /^Player/ })).toBeNull();
    });

    it('shows the sounding sample and counts its play position on the readout and the waveform', async () => {
        const { preview } = createPreview();
        renderLibrary({
            ...preview,
            playingId: 'sample2',
            auditioned: { id: 'sample2', buffer: createBuffer() },
            playheadSeconds: () => 0.5,
        });

        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
        expect(await screen.findByText('0:00.5')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Shot, 0.5 of 1.0 seconds played' })).toBeInTheDocument();
    });

    it('draws no waveform until the sample has audio', () => {
        renderLibrary(createPreview().preview);

        expect(screen.queryByRole('img', { name: /seconds played/ })).toBeNull();
    });
});
