import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditionOutputStore } from '#/modules/ControlRoom/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type SampleOutline } from '#/utils/sampleOutline';

import { makeMusicalKey, toBpm, type SampleRecord } from '../../../models/LibraryTypes';
import {
    defaultLibraryState,
    libraryStore,
    removeLibraryRoot,
    setActiveRoot,
    setCurrentFolder,
    setSearchQuery,
} from '../../../stores/libraryStore';
import { LibraryBrowser } from '../LibraryBrowser';
import { type LibraryPreview } from '../libraryPreviewTypes';
import { LibrarySourceBpmDraftsProvider } from '../LibrarySourceBpmDrafts';

const engine = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    let availability = 'stereo';
    return {
        getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => AudioBuffer | null>(),
        executeUserAppAction: vi.fn(),
        notifyUser: vi.fn<(message: string, level: string) => void>(),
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
    holdAudioBufferForSession: vi.fn(),
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: engine.executeUserAppAction,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: engine.notifyUser }));

// The map is drawn on a canvas; buttons stand in for the dots of a listed sample and of one in a folder.
vi.mock('../SpatialMapRenderer', () => ({
    SpatialMapRenderer: ({ onSampleClick }: { onSampleClick?: (id: string) => void }) => (
        <>
            <button type="button" onClick={() => onSampleClick?.('sample2')}>
                Map dot
            </button>
            <button type="button" onClick={() => onSampleClick?.('sample3')}>
                Map dot in a folder
            </button>
        </>
    ),
}));

const SYNC_NAME = 'Sync to project tempo';
const PROMPT = 'Enter a source BPM, 20 to 400';
const SHORT_PROMPT = 'Enter a BPM, 20 to 400';
const STEREO_REASON = 'Cue needs an output with at least four channels.';
const NATIVE_REASON = 'Cue is unavailable while native playback owns the output.';

function createOutline(id: string): SampleOutline {
    return { id, durationSec: 1, peaks: Array.from({ length: 200 }, () => 0.5) };
}

function row(name: string): HTMLElement {
    return screen.getByRole('option', { name: new RegExp(`^Sample ${name}`) });
}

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
    /** Every notice a case should raise, as `notifyUser` receives it; none unless the case says so. */
    let expectedNotices: [message: string, level: string][] = [];

    beforeEach(() => {
        vi.clearAllMocks();
        expectedNotices = [];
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
                { ...createSample('sample3', 'Tail', undefined), folder: 'Kits', relativePath: 'Kits/Tail.wav' },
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
        expect(engine.notifyUser.mock.calls).toEqual(expectedNotices);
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

    it.each([
        ['a change to another tempo', 'instant'],
        ['a ramp', 'linear'],
    ] as const)('states no Sync figure once the song holds %s', (_what, curve) => {
        renderLibrary(createPreview().preview);

        act(() =>
            tempoMapStore.set({
                changes: [
                    { id: 'start', beat: 0, tempo: 136, curve },
                    { id: 'later', beat: 64, tempo: 100, curve: 'instant' },
                ],
            })
        );

        expect(screen.getByText('Follows the tempo map')).toBeInTheDocument();
        expect(screen.queryByText(/semitones/)).toBeNull();
        expect(fitLine()).toHaveTextContent('Relative key, 4 BPM slower');
    });

    it('keeps the Sync figure while every tempo change holds the same tempo', () => {
        tempoMapStore.set({
            changes: [
                { id: 'start', beat: 0, tempo: 136, curve: 'linear' },
                { id: 'later', beat: 64, tempo: 136, curve: 'instant' },
            ],
        });

        renderLibrary(createPreview().preview);

        expect(screen.getByText('136 BPM, +0.5 semitones')).toBeInTheDocument();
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

    it('narrows the open source BPM editor, and sets the key aside for it in a narrow player', () => {
        renderLibrary(createPreview().preview);
        const key = screen.getByText('Key').parentElement;

        fireEvent.click(sourceBpmFigure());

        expect(screen.getByRole('spinbutton', { name: 'Source BPM' })).toHaveClass('w-13');
        expect(key).toHaveClass('@max-[188px]:group-has-[input]/figures:sr-only');
        expect(key?.parentElement).toHaveClass('group/figures');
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

    it.each<[string, (input: HTMLElement) => void]>([
        ['Enter', (input) => fireEvent.keyDown(input, { key: 'Enter' })],
        ['leaving', (input) => fireEvent.blur(input)],
    ])('keeps the source BPM when %s finds text the field rejects, and asks for one', (_way, finish) => {
        renderLibrary(createPreview().preview);
        fireEvent.click(sourceBpmFigure());
        const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
        // A browser reads rejected text such as "12e" as empty and flags it here; this DOM never raises the flag.
        Object.defineProperty(input, 'validity', { value: { badInput: true } });
        fireEvent.change(input, { target: { value: '' } });

        finish(input);

        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM 132, type to change');
        expect(within(fitLine()!).getByText(SHORT_PROMPT)).toHaveAttribute('aria-hidden', 'true');
        expect(sourceBpmFigure()).toHaveAccessibleDescription(PROMPT);
        fireEvent.click(sourceBpmFigure());
        expect(screen.queryByText(SHORT_PROMPT)).toBeNull();
    });

    it('asks for a source BPM when Sync is on without a usable one, and says why in full', () => {
        renderLibrary(createPreview().preview);
        fireEvent.keyDown(screen.getByRole('option', { name: /^Sample Loop/ }), { key: 'ArrowDown' });
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        expect(sourceBpmFigure()).toHaveTextContent('-');

        fireEvent.click(screen.getByRole('button', { name: SYNC_NAME }));
        expect(screen.getByText('Needs a source BPM')).toBeInTheDocument();
        expect(within(fitLine()!).getByText(SHORT_PROMPT)).toHaveAttribute('aria-hidden', 'true');
        expect(fitLine()).toHaveTextContent('Source BPM is unknown.');

        enterSourceBpm('401', 'Enter');
        expect(fitLine()).toHaveTextContent('Source BPM is invalid.');
    });

    it('opens the source BPM editor on a typed digit and keeps the digit from app shortcuts', () => {
        const shortcut = vi.fn();
        window.addEventListener('keydown', shortcut);
        renderLibrary(createPreview().preview);
        const figure = sourceBpmFigure();
        figure.focus();

        expect(fireEvent.keyDown(figure, { key: '9' })).toBe(false);

        const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
        expect(input).toHaveFocus();
        expect(input).toHaveValue(9);
        expect(shortcut).not.toHaveBeenCalled();
        window.removeEventListener('keydown', shortcut);
    });

    it('leaves a digit pressed with a modifier to the app', () => {
        const shortcut = vi.fn();
        window.addEventListener('keydown', shortcut);
        renderLibrary(createPreview().preview);

        expect(fireEvent.keyDown(sourceBpmFigure(), { key: '1', metaKey: true })).toBe(true);

        expect(screen.queryByRole('spinbutton')).toBeNull();
        expect(shortcut).toHaveBeenCalledTimes(1);
        window.removeEventListener('keydown', shortcut);
    });

    it('asks for a source BPM in place of an invalid one with Sync off as well', () => {
        renderLibrary(createPreview().preview);

        enterSourceBpm('401', 'Enter');

        expect(within(fitLine()!).getByText(SHORT_PROMPT)).toHaveAttribute('aria-hidden', 'true');
        expect(within(fitLine()!).getByText(PROMPT)).toHaveClass('sr-only');
        expect(fitLine()).not.toHaveTextContent('turn off Sync');
        expect(sourceBpmFigure()).toHaveAccessibleDescription(PROMPT);
        expect(screen.getByRole('button', { name: SYNC_NAME })).toHaveAccessibleDescription(
            /changes pitch with tempo\. +Enter a source BPM, 20 to 400$/
        );
    });

    it('describes Sync with what it does to the sample, or with what it still needs', () => {
        renderLibrary(createPreview().preview);
        const sync = screen.getByRole('button', { name: SYNC_NAME });
        expect(sync).toHaveAccessibleDescription(/next available bar.* 136 BPM, \+0\.5 semitones$/);

        fireEvent.keyDown(row('Loop'), { key: 'ArrowDown' });
        fireEvent.click(sync);

        expect(sync).toHaveAccessibleDescription(/Needs a source BPM Source BPM is unknown\./);
    });

    it("keeps only the cursor row's actions in the Tab order, with Sync off or on", () => {
        renderLibrary(createPreview().preview);
        const playLoop = screen.getByRole('button', { name: 'Play Loop' });
        const playShot = screen.getByRole('button', { name: 'Play Shot' });
        expect(playLoop).not.toHaveAttribute('tabindex', '-1');
        expect(playShot).toHaveAttribute('tabindex', '-1');

        fireEvent.keyDown(row('Loop'), { key: 'ArrowDown' });
        expect(playLoop).toHaveAttribute('tabindex', '-1');
        expect(playShot).not.toHaveAttribute('tabindex', '-1');

        fireEvent.click(screen.getByRole('button', { name: SYNC_NAME }));
        expect(playLoop).toHaveAttribute('tabindex', '-1');
        expect(playShot).not.toHaveAttribute('tabindex', '-1');
    });

    it('keeps an unavailable Cue focusable, names it with its reason and does nothing with it', () => {
        renderLibrary(createPreview().preview);
        openOutputMenu();
        const cue = screen.getByRole('menuitemradio', { name: /Cue 3\/4.*at least four channels/ });

        act(() => cue.focus());
        fireEvent.click(cue);

        expect(screen.getByText('Cue 3/4')).toHaveClass('text-label-unavailable', 'forced-colors:text-[GrayText]');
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
        expect(screen.getByText('Cue is unavailable')).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByText(NATIVE_REASON)).toHaveClass('sr-only');
        expect(screen.getByRole('status')).toContainElement(screen.getByText(NATIVE_REASON));

        fireEvent.keyDown(screen.getByRole('option', { name: /^Sample Loop/ }), { key: 'ArrowDown' });
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
        fireEvent.keyDown(screen.getByRole('option', { name: 'Sample Shot' }), { key: 'ArrowUp' });
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('shows a source BPM problem while the Cue notice is up, and still speaks the notice', () => {
        engine.setCueAvailability('available');
        auditionOutputStore.set('cue');
        renderLibrary(createPreview().preview);
        enterSourceBpm('401', 'Enter');

        act(() => engine.setCueAvailability('native'));

        expect(within(fitLine()!).getByText(SHORT_PROMPT)).toHaveAttribute('aria-hidden', 'true');
        expect(screen.queryByText('Cue is unavailable')).toBeNull();
        expect(screen.getByRole('status')).toContainElement(screen.getByText(NATIVE_REASON));

        enterSourceBpm('120', 'Enter');
        expect(screen.getByText('Cue is unavailable')).toHaveAttribute('aria-hidden', 'true');
    });

    it('marks a chosen Cue that cannot be used on its button, and says why again when it refuses a play', () => {
        auditionOutputStore.set('cue');
        const { preview } = createPreview();
        renderLibrary({ ...preview, begin: () => null });
        const output = screen.getByRole('button', { name: 'Audition output, Cue 3/4' });
        expect(output).toHaveAttribute('title', STEREO_REASON);
        expect(output).toHaveAccessibleDescription(STEREO_REASON);
        expect(within(output).getByText('Cue 3/4')).toHaveClass('text-text-secondary');
        expect(within(output).getByText('Cue 3/4')).not.toHaveClass('text-label-unavailable');
        fireEvent.keyDown(row('Loop'), { key: 'ArrowDown' });
        expect(screen.getByRole('status')).toBeEmptyDOMElement();

        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        expect(screen.getByRole('status')).toHaveTextContent(STEREO_REASON);

        act(() => auditionOutputStore.set('main'));
        expect(screen.getByRole('button', { name: 'Audition output, Main 1/2' })).not.toHaveAttribute('title');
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

    it('counts the play position only while the sample at the cursor is the one sounding', async () => {
        const { preview } = createPreview();
        const sounding = { ...preview, auditioned: createOutline('sample1'), playheadSeconds: () => 0.5 };
        const view = renderLibrary({ ...sounding, playingId: 'sample1' });
        expect(await screen.findByText('0:00.5')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Loop, 0.5 of 1.0 seconds played' })).toBeInTheDocument();

        view.rerender(<LibraryBrowser preview={{ ...sounding, playingId: 'sample2' }} />);

        expect(screen.getByRole('group', { name: 'Player, Loop' })).toBeInTheDocument();
        expect(screen.getByText('0:00.0')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Loop, 0.0 of 1.0 seconds played' })).toBeInTheDocument();
    });

    it("moves the cursor, and the player with it, to a sample played from its row's button", () => {
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        renderLibrary(preview);
        expect(row('Loop')).toHaveClass('bg-choice-fill', 'daw-forced-on');
        expect(row('Shot')).toHaveClass('hover:bg-[var(--color-browser-row-hover)]');

        fireEvent.click(screen.getByRole('button', { name: 'Play Shot' }));

        expect(play).toHaveBeenCalledWith('sample2', expect.anything());
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
        expect(row('Shot')).toHaveAttribute('aria-selected', 'true');
        expect(row('Shot')).toHaveClass('bg-choice-fill', 'daw-forced-on');
        expect(row('Loop')).not.toHaveClass('bg-choice-fill');
    });

    it('moves the cursor to a sample played from the sound map', () => {
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        renderLibrary(preview);
        fireEvent.click(screen.getByRole('button', { name: 'Timbral spatial map' }));

        fireEvent.click(screen.getByRole('button', { name: 'Map dot' }));

        expect(play).toHaveBeenCalledWith('sample2', expect.anything());
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
        expect(row('Shot')).toHaveAttribute('aria-selected', 'true');
    });

    it('shows a map dot from outside the list, with no row filled for it, until the cursor moves', () => {
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        const view = renderLibrary(preview);
        fireEvent.click(screen.getByRole('button', { name: 'Timbral spatial map' }));

        fireEvent.click(screen.getByRole('button', { name: 'Map dot in a folder' }));

        expect(play).toHaveBeenCalledWith('sample3', expect.anything());
        expect(screen.getByRole('group', { name: 'Player, Tail' })).toBeInTheDocument();
        expect(row('Loop')).not.toHaveClass('bg-choice-fill');
        expect(row('Shot')).not.toHaveClass('bg-choice-fill');
        expect(row('Loop')).toHaveAttribute('aria-selected', 'true');

        view.rerender(<LibraryBrowser preview={{ ...preview, playingId: 'sample3' }} />);
        view.rerender(<LibraryBrowser preview={preview} />);
        expect(screen.getByRole('group', { name: 'Player, Tail' })).toBeInTheDocument();

        // Tabbing back into the list lands on the cursor row, which is no new pick.
        act(() => row('Loop').focus());
        expect(screen.getByRole('group', { name: 'Player, Tail' })).toBeInTheDocument();

        fireEvent.keyDown(row('Loop'), { key: 'ArrowDown' });
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
        expect(row('Shot')).toHaveClass('bg-choice-fill', 'daw-forced-on');
    });

    it('keeps the sample picked last while the list shows another folder or another search', () => {
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        renderLibrary(preview);
        fireEvent.click(screen.getByRole('button', { name: 'Play Shot' }));
        expect(play).toHaveBeenCalledWith('sample2', expect.anything());

        act(() => setCurrentFolder('Kits'));
        expect(row('Tail')).not.toHaveClass('bg-choice-fill');
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();

        act(() => setSearchQuery('loop'));
        expect(row('Loop')).not.toHaveClass('bg-choice-fill');
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();

        act(() => setSearchQuery('nothing by this name'));
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
    });

    it('keeps a source BPM editor and its draft when the list is re-sorted under it', () => {
        renderLibrary(createPreview().preview);
        fireEvent.click(sourceBpmFigure());
        const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
        fireEvent.change(input, { target: { value: '12' } });

        // A rescan finds the other sample under a name that sorts ahead of the one in the player.
        act(() => {
            const state = libraryStore.value!;
            const samples = state.samples.map((sample) =>
                sample.id === 'sample2' ? { ...sample, displayName: 'Aha' } : sample
            );
            libraryStore.set({ ...state, samples });
        });

        expect(screen.getAllByRole('option')[0]).toHaveAccessibleName('Sample Aha');
        expect(screen.getByRole('group', { name: 'Player, Loop' })).toBeInTheDocument();
        expect(input).toHaveFocus();
        expect(input).toHaveValue(12);
        expect(row('Loop')).toHaveAttribute('aria-selected', 'true');
    });

    it("moves the cursor to a row that receives focus, so that row's buttons can be reached", () => {
        renderLibrary(createPreview().preview);

        act(() => row('Shot').focus());

        expect(row('Shot')).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('button', { name: 'Play Shot' })).not.toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('button', { name: 'Play Loop' })).toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('group', { name: 'Player, Shot' })).toBeInTheDocument();
    });

    it('says why again for each play refused while the words are already up', () => {
        auditionOutputStore.set('cue');
        const { preview } = createPreview();
        renderLibrary({ ...preview, begin: () => null });
        const status = screen.getByRole('status');
        const onArrival = within(status).getByText(STEREO_REASON);

        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        const afterOne = within(status).getByText(STEREO_REASON);
        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        const afterTwo = within(status).getByText(STEREO_REASON);

        expect(afterOne).not.toBe(onArrival);
        expect(afterTwo).not.toBe(afterOne);
    });

    it('keeps a source BPM being typed, and its focus, when a playback ends', () => {
        const { preview } = createPreview();
        const view = renderLibrary({ ...preview, playingId: 'sample2' });
        fireEvent.click(sourceBpmFigure());
        const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
        fireEvent.change(input, { target: { value: '12' } });

        view.rerender(<LibraryBrowser preview={preview} />);

        expect(input).toHaveFocus();
        expect(input).toHaveValue(12);
    });

    it('draws the waveform of audio already resident, the part still to play strong enough to see', async () => {
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        renderLibrary(createPreview().preview);

        const waveform = await screen.findByRole('img', { name: 'Loop, 0.0 of 1.0 seconds played' });

        expect(waveform.querySelector('path')).toHaveAttribute('opacity', '0.58');
    });

    it('keeps the player outside the list, which holds two rows while the column scrolls', () => {
        renderLibrary(createPreview().preview);
        const player = screen.getByRole('group', { name: 'Player, Loop' });

        const scroller = screen.getByRole('listbox', { name: 'Samples' }).parentElement;

        expect(scroller).toHaveClass('min-h-22', 'overflow-y-auto');
        expect(scroller).not.toContainElement(player);
        expect(player.parentElement).toHaveClass('overflow-y-auto');
    });

    it('clips the list sideways, so the sound map canvas cannot scroll a narrow column', () => {
        renderLibrary(createPreview().preview);

        const scroller = screen.getByRole('listbox', { name: 'Samples' }).parentElement;

        expect(scroller).toHaveClass('overflow-x-hidden');
    });

    function connectSecondFolder(): void {
        const library = libraryStore.value!;
        libraryStore.set({
            ...library,
            roots: [...library.roots, { ...library.roots[0]!, id: 'root2', name: 'Drums' }],
            samples: [...library.samples, { ...createSample('sample4', 'Kick', undefined), libraryRootId: 'root2' }],
        });
    }

    it('keeps the picked sample, with its figures and its source BPM, while another connected folder is open', () => {
        connectSecondFolder();
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        renderLibrary(preview);
        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        expect(play).toHaveBeenCalledWith('sample1', expect.anything());

        act(() => setActiveRoot(null));
        act(() => setActiveRoot('root2'));

        expect(screen.getByRole('group', { name: 'Player, Loop' })).toBeInTheDocument();
        expect(row('Kick')).not.toHaveClass('bg-choice-fill');
        expect(screen.getByText('136 BPM, +0.5 semitones')).toBeInTheDocument();
        enterSourceBpm('100', 'Enter');
        act(() => setActiveRoot('root1'));
        expect(sourceBpmFigure()).toHaveTextContent('100');
        expect(row('Loop')).toHaveClass('bg-choice-fill');
    });

    it('shows the sample at the cursor once the folder of the picked one is disconnected', () => {
        connectSecondFolder();
        engine.getCachedAudioBuffer.mockReturnValue(createBuffer());
        const { preview, play } = createPreview();
        renderLibrary(preview);
        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        expect(play).toHaveBeenCalledWith('sample1', expect.anything());
        act(() => setActiveRoot('root2'));

        act(() => removeLibraryRoot('root1'));

        expect(screen.getByRole('group', { name: 'Player, Kick' })).toBeInTheDocument();
    });

    it('titles the fit line with all its words, the ones a narrow player drops included', () => {
        projectStore.set({ ...structuredClone(defaultProjectStoreState), keyRoot: 9, scaleName: 'minor' });
        renderLibrary(createPreview().preview);

        expect(screen.getByTitle('Same key as the song, 4 BPM slower')).toHaveTextContent('Same key');

        enterSourceBpm('401', 'Enter');
        expect(within(fitLine()!).getByText(SHORT_PROMPT)).toHaveAttribute('title', SHORT_PROMPT);
    });

    it('warns that the folder is not accessible when a press cannot reach the sample', async () => {
        const { preview, play } = createPreview();
        renderLibrary(preview);
        expectedNotices = [[`"Loop" can't be previewed — its folder is not accessible.`, 'warning']];

        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));

        await vi.waitFor(() => expect(engine.notifyUser.mock.calls).toEqual(expectedNotices));
        expect(play).not.toHaveBeenCalled();
    });

    it('raises no warning for a press stopped while access to its folder is being checked', async () => {
        const { preview, play } = createPreview();
        renderLibrary(preview);

        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        // Changing Sync stops the preview.
        fireEvent.click(screen.getByRole('button', { name: SYNC_NAME }));
        // Lets the access check finish.
        await act(async () => {});

        expect(engine.notifyUser).not.toHaveBeenCalled();
        expect(play).not.toHaveBeenCalled();
    });

    it('raises no warning for a press superseded while access to its folder is being checked', async () => {
        engine.getCachedAudioBuffer.mockImplementation(({ bufferId }) => {
            if (bufferId === 'sample2') {
                return createBuffer();
            }
            return null;
        });
        const { preview, play } = createPreview();
        renderLibrary(preview);

        fireEvent.click(screen.getByRole('button', { name: 'Play Loop' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play Shot' }));
        // Lets the first press's access check finish.
        await act(async () => {});

        expect(play).toHaveBeenCalledExactlyOnceWith('sample2', expect.anything());
        expect(engine.notifyUser).not.toHaveBeenCalled();
    });

    it('draws no waveform until the sample has audio', () => {
        renderLibrary(createPreview().preview);

        expect(screen.queryByRole('img', { name: /seconds played/ })).toBeNull();
    });
});
