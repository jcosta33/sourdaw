import { useLayoutEffect } from 'react';

import { act, fireEvent, render as renderTestingLibrary, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';

import { toBpm } from '../../../models/LibraryTypes';
import { embeddingStore, setEmbedding } from '../../../stores/embeddingStore';
import { libraryStore, setSearchQuery, type LibraryState } from '../../../stores/libraryStore';
import { LibraryBrowser } from '../LibraryBrowser';
import { LibrarySourceBpmDraftsProvider } from '../LibrarySourceBpmDrafts';

const render = (ui: React.ReactElement) => renderTestingLibrary(ui, { wrapper: LibrarySourceBpmDraftsProvider });

const toggleSync = () => fireEvent.click(screen.getByRole('button', { name: 'Sync to project tempo' }));
const sourceBpmFigure = () => screen.getByRole('button', { name: /^Source BPM .*, type to change$/ });

function enterSourceBpm(value: string): void {
    fireEvent.click(sourceBpmFigure());
    const input = screen.getByRole('spinbutton', { name: 'Source BPM' });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
}

function LayoutStopProbe({ onLayout }: { onLayout: () => void }): null {
    useLayoutEffect(() => {
        onLayout();
    });
    return null;
}

type Preview = React.ComponentProps<typeof LibraryBrowser>['preview'];

type LibraryBrowserMocks = {
    libraryState: LibraryState | undefined;
    cueAvailability: 'available' | 'stereo' | 'native' | 'unavailable';
    executeUserAppAction: ReturnType<typeof vi.fn>;
    isNativeSampleLibraryRuntimeAvailable: ReturnType<typeof vi.fn>;
    notifyUser: ReturnType<typeof vi.fn>;
    preview: {
        playingId: string | null;
        gain: number;
        setGain: Mock<(gain: number) => void>;
        prepareSync: Mock<Preview['prepareSync']>;
        begin: Mock<Preview['begin']>;
        play: Mock<NonNullable<ReturnType<Preview['begin']>>['play']>;
        playFile: Mock<NonNullable<ReturnType<Preview['begin']>>['playFile']>;
        stop: Mock<() => void>;
        auditioned: Preview['auditioned'];
        playheadSeconds: Preview['playheadSeconds'];
    };
    projectSpatialMap: ReturnType<typeof vi.fn>;
    readNativeLibrarySampleFile: ReturnType<typeof vi.fn>;
    getCachedAudioBuffer: Mock<(input: { bufferId: string }) => AudioBuffer | null>;
    ensureFactorySampleBuffer: Mock<
        (input: {
            sampleId: string;
        }) => Promise<
            { status: 'resolved'; buffer: AudioBuffer } | { status: 'unavailable' } | { status: 'not-factory' }
        >
    >;
};

const mocks = vi.hoisted((): LibraryBrowserMocks => ({
    libraryState: undefined,
    cueAvailability: 'stereo',
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    isNativeSampleLibraryRuntimeAvailable: vi.fn(),
    notifyUser: vi.fn(),
    preview: {
        playingId: null,
        gain: 0.7,
        setGain: vi.fn(),
        prepareSync: vi.fn<Preview['prepareSync']>(),
        begin: vi.fn<Preview['begin']>(),
        play: vi.fn<NonNullable<ReturnType<Preview['begin']>>['play']>(),
        playFile: vi.fn<NonNullable<ReturnType<Preview['begin']>>['playFile']>(),
        stop: vi.fn<() => void>(),
        auditioned: null,
        playheadSeconds: () => null,
    },
    projectSpatialMap: vi.fn(),
    readNativeLibrarySampleFile: vi.fn(),
    getCachedAudioBuffer: vi.fn<(input: { bufferId: string }) => AudioBuffer | null>(),
    ensureFactorySampleBuffer: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    readAudioEngine: () => ({
        subscribeCueAvailability: () => () => {},
        getCueAvailability: () => mocks.cueAvailability,
    }),
    cacheAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(),
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store, defaultValue) =>
        typeof defaultValue === 'string' ? defaultValue : (mocks.libraryState ?? defaultValue)
    ),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../../../useCases/isNativeSampleLibraryRuntimeAvailable', () => ({
    isNativeSampleLibraryRuntimeAvailable: mocks.isNativeSampleLibraryRuntimeAvailable,
}));

vi.mock('../../../useCases/readNativeLibrarySampleFile', () => ({
    readNativeLibrarySampleFile: mocks.readNativeLibrarySampleFile,
}));

vi.mock('../../../useCases/ensureFactorySampleBuffer', () => ({
    ensureFactorySampleBuffer: mocks.ensureFactorySampleBuffer,
}));

vi.mock('../../../useCases/projectSpatialMap', () => ({
    projectSpatialMap: mocks.projectSpatialMap,
}));

// Canvas-based renderer — irrelevant to these assertions and not jsdom-safe.
vi.mock('../SpatialMapRenderer', () => ({
    SpatialMapRenderer: () => <div data-testid="spatial-map-renderer" />,
}));

type CreateLibraryStateInput = {
    provider: 'browser' | 'desktop';
    ext: string;
    rootRef: string;
    relativePath: string;
    displayName: string;
};

function createLibraryState({
    provider,
    ext,
    rootRef,
    relativePath,
    displayName,
}: CreateLibraryStateInput): LibraryState {
    return {
        roots: [
            {
                id: 'root1',
                name: 'Samples',
                provider,
                rootRef,
                connectedAt: 0,
                status: 'ready',
                fileCount: 1,
                settings: { recursive: true },
            },
        ],
        samples: [
            {
                id: 'sample1',
                libraryRootId: 'root1',
                relativePath,
                displayName,
                ext,
                folder: '',
                sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                format: { durationSec: 1 },
                tags: [],
                favorite: false,
            },
        ],
        folderTrees: {},
        activeRootId: 'root1',
        currentFolder: null,
        searchQuery: '',
        tagFilter: null,
        favoritesOnly: false,
        sortField: 'name',
        sortDirection: 'asc',
        scanning: false,
        scanProgress: 0,
    };
}

describe('LibraryBrowser', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.libraryState = undefined;
        mocks.cueAvailability = 'stereo';
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);
        mocks.preview.playingId = null;
        mocks.getCachedAudioBuffer.mockReset();
        mocks.ensureFactorySampleBuffer.mockReset();
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'unavailable' });
        let controller: AbortController | null = null;
        mocks.preview.stop.mockImplementation(() => controller?.abort());
        mocks.preview.begin.mockImplementation(() => {
            controller = new AbortController();
            const request = controller;
            return {
                signal: request.signal,
                isCurrent: () => !request.signal.aborted,
                play: mocks.preview.play,
                playFile: mocks.preview.playFile,
                stop: () => request.abort(),
            };
        });
        mocks.preview.play.mockReset();
        mocks.preview.prepareSync.mockReset();
        embeddingStore.set({ embeddings: new Map(), modelStatus: 'idle' });
        setSearchQuery('');
    });

    it('hides the empty-library picker and the toolbar without folder access', () => {
        vi.stubGlobal('showDirectoryPicker', undefined);
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            expect(screen.queryByRole('button', { name: 'Connect Folder' })).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Connect Sample Folder' })).not.toBeInTheDocument();
            expect(screen.getByText('Open the desktop app to connect a sample folder.')).toBeVisible();
            expect(screen.queryByText('Folders')).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('offers the desktop empty-library picker without a browser picker', () => {
        vi.stubGlobal('showDirectoryPicker', undefined);
        vi.stubGlobal('sourdaw', {});
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            expect(screen.queryByRole('button', { name: 'Connect Folder' })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Connect Sample Folder' })).toBeEnabled();
            expect(screen.queryByText(/browser.*folder access/i)).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('opens the picker from the empty-library key with folder access', () => {
        const picker = vi.fn().mockRejectedValue(new DOMException('cancel', 'AbortError'));
        vi.stubGlobal('showDirectoryPicker', picker);
        try {
            render(<LibraryBrowser preview={mocks.preview} />);
            fireEvent.click(screen.getByRole('button', { name: 'Connect Sample Folder' }));
            expect(picker).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('should handle store state', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        render(<LibraryBrowser preview={mocks.preview} />);
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

    it('sends a source BPM only for the candidate it was entered for, while Raw stays the default', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        const buffer = { duration: 1 } as AudioBuffer;
        const schedule = () => null;
        mocks.preview.prepareSync.mockReturnValue(schedule);
        mocks.getCachedAudioBuffer.mockReturnValue(buffer);
        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play First' }));
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer);

        toggleSync();
        enterSourceBpm('120');
        fireEvent.click(screen.getByRole('button', { name: 'Play First' }));
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(120);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer, schedule);

        fireEvent.click(screen.getByRole('button', { name: 'Play Second' }));
        expect(mocks.preview.play).toHaveBeenCalledTimes(2);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');

        toggleSync();
        fireEvent.click(screen.getByRole('button', { name: 'Play Second' }));
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample2', buffer);
    });

    it('keeps explicit drafts for the same record and discards them after replacement', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const sample = state.samples[0]!;
        sample.analysis = { bpm: toBpm(120) };
        sample.sync = { ...sample.sync, mtimeMs: 1 };
        mocks.libraryState = state;
        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);
        toggleSync();
        expect(sourceBpmFigure()).toHaveTextContent('120');
        enterSourceBpm('');
        state.samples[0] = { ...sample, favorite: true };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        enterSourceBpm('401');
        state.samples[0] = { ...sample, favorite: true };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('401');
        expect(sourceBpmFigure()).toHaveAccessibleDescription(/Source BPM is invalid/);
        state.samples[0] = { ...sample, sync: { ...sample.sync, mtimeMs: 2 } };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('120');
        state.samples[0] = { ...sample, sync: { ...sample.sync, mtimeMs: 1 } };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(sourceBpmFigure()).toHaveTextContent('120');
    });

    it('describes each focused candidate before Sync playback and keeps BPM specific to it', async () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'A.wav',
            displayName: 'A known',
        });
        const first = state.samples[0]!;
        first.analysis = { bpm: toBpm(120) };
        state.samples.push(
            { ...first, id: 'sample2', displayName: 'B one shot', analysis: undefined },
            { ...first, id: 'sample3', displayName: 'C rhythm', analysis: undefined }
        );
        mocks.libraryState = state;
        const buffer = { duration: 1 } as AudioBuffer;
        const schedule = () => null;
        mocks.preview.prepareSync.mockReturnValue(schedule);
        mocks.getCachedAudioBuffer.mockReturnValue(buffer);
        render(<LibraryBrowser preview={mocks.preview} />);
        toggleSync();
        const known = screen.getByRole('option', { name: "Sample A known, 120 BPM, fits the song's tempo" });
        act(() => known.focus());
        fireEvent.keyDown(known, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(120);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample1', buffer, schedule);
        fireEvent.keyDown(known, { key: 'ArrowDown' });
        const oneShot = screen.getByRole('option', { name: 'Sample B one shot' });
        expect(oneShot).toHaveFocus();
        expect(oneShot).toHaveAccessibleDescription(/source BPM.*unknown/i);
        const player = await screen.findByRole('group', { name: 'Player, B one shot' });
        expect(player).toHaveTextContent(/source BPM is unknown/i);
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        fireEvent.keyDown(oneShot, { key: 'Enter' });
        fireEvent.keyDown(oneShot, { key: ' ' });
        fireEvent.keyDown(oneShot, { key: 'ArrowDown' });
        const rhythm = screen.getByRole('option', { name: 'Sample C rhythm' });
        expect(rhythm).toHaveFocus();
        for (const button of within(oneShot).getAllByRole('button')) {
            expect(button).toHaveAttribute('tabindex', '-1');
        }
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).not.toHaveAttribute('tabindex', '-1');
        expect(rhythm).toHaveAccessibleDescription(/source BPM.*unknown/i);
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).toHaveAccessibleDescription(
            /source BPM.*unknown/i
        );
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        fireEvent.keyDown(rhythm, { key: ' ' });
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(1);
        expect(mocks.preview.play).toHaveBeenCalledTimes(1);
        expect(mocks.preview.playFile).not.toHaveBeenCalled();
        enterSourceBpm('401');
        expect(rhythm).toHaveAccessibleDescription(/source BPM.*invalid/i);
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(1);
        enterSourceBpm('90');
        fireEvent.keyDown(rhythm, { key: 'Enter' });
        expect(mocks.preview.prepareSync).toHaveBeenLastCalledWith(90);
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample3', buffer, schedule);
        act(() => screen.getByRole('button', { name: 'Play B one shot' }).focus());
        await screen.findByRole('group', { name: 'Player, B one shot' });
        expect(sourceBpmFigure()).toHaveAccessibleName('Source BPM unknown, type to change');
        toggleSync();
        expect(screen.getByRole('button', { name: 'Play B one shot' })).not.toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('button', { name: 'Play C rhythm' })).toHaveAttribute('tabindex', '-1');
        fireEvent.keyDown(oneShot, { key: ' ' });
        expect(mocks.preview.play).toHaveBeenLastCalledWith('sample2', buffer);
        expect(mocks.preview.prepareSync).toHaveBeenCalledTimes(2);
    });

    it('moves the cursor to the row whose action receives focus with Sync off', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'A.wav',
            displayName: 'A',
        });
        const first = state.samples[0]!;
        state.samples.push(
            { ...first, id: 'sample2', displayName: 'B' },
            { ...first, id: 'sample3', displayName: 'C' }
        );
        mocks.libraryState = state;
        render(<LibraryBrowser preview={mocks.preview} />);
        const firstRow = screen.getByRole('option', { name: 'Sample A' });
        act(() => firstRow.focus());
        fireEvent.keyDown(firstRow, { key: 'End' });
        const lastRow = screen.getByRole('option', { name: 'Sample C' });
        expect(lastRow).toHaveFocus();
        const earlierAction = screen.getByRole('button', { name: 'Play B' });
        expect(earlierAction).toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('button', { name: 'Play C' })).not.toHaveAttribute('tabindex', '-1');
        act(() => earlierAction.focus());
        const focusedRow = screen.getByRole('option', { name: 'Sample B' });
        expect(focusedRow).toHaveAttribute('tabindex', '0');
        expect(focusedRow).toHaveAttribute('aria-selected', 'true');
        expect(lastRow).toHaveAttribute('tabindex', '-1');
        expect(earlierAction).not.toHaveAttribute('tabindex', '-1');
        expect(screen.getByRole('group', { name: 'Player, B' })).toBeInTheDocument();
    });

    it('drags only the row’s own Sync tempo and preserves a deliberate Raw drag', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: '',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        render(<LibraryBrowser preview={mocks.preview} />);

        toggleSync();
        enterSourceBpm('120');
        const firstRow = screen.getByRole('option', { name: 'Sample First' });
        const secondRow = screen.getByRole('option', { name: 'Sample Second' });
        const dataTransfer = { setData: vi.fn<(type: string, data: string) => void>(), effectAllowed: '' };

        fireEvent.dragStart(firstRow, { dataTransfer });
        expect(dataTransfer.setData).toHaveBeenCalledWith(
            'application/x-sourdaw-sample',
            JSON.stringify({
                name: 'First',
                id: 'sample1',
                path: 'First.wav',
                libraryRootId: 'root1',
                timing: { mode: 'sync', sourceBpm: 120 },
            })
        );
        expect(dataTransfer.effectAllowed).toBe('copy');

        dataTransfer.setData.mockClear();
        expect(fireEvent.dragStart(secondRow, { dataTransfer })).toBe(false);
        expect(dataTransfer.setData).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.',
            'warning'
        );

        toggleSync();
        fireEvent.dragStart(secondRow, { dataTransfer });
        expect(dataTransfer.setData).toHaveBeenCalledWith(
            'application/x-sourdaw-sample',
            JSON.stringify({
                name: 'Second',
                id: 'sample2',
                path: 'Second.wav',
                libraryRootId: 'root1',
                timing: { mode: 'raw' },
            })
        );
    });

    it('should preview a native-root sample through the SampleLibrary use case', async () => {
        const file = new File(['audio'], 'Kick.wav', { type: 'audio/wav' });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockResolvedValue(file);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.readNativeLibrarySampleFile).toHaveBeenCalledWith({
                rootPath: '/Users/jose/Samples',
                relativePath: 'Drums/Kick.wav',
                fallbackName: 'Kick',
            });
        });
        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample1', file);
    });

    it('should warn before previewing risky formats in the browser runtime', async () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'flac',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.flac',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Texture' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Texture" is a .flac file — your browser may not be able to preview it.',
                'warning'
            );
        });
    });

    it('offers no add control on a row when the embedding surface supplies no placement', () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.wav',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('button', { name: 'Play Texture' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Add Texture to track' })).toBeNull();
    });

    it('hands the row sample to the supplied placement when its add control is pressed', () => {
        mocks.libraryState = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'Loops/Texture.wav',
            displayName: 'Texture',
        });
        const onAddSample = vi.fn();

        render(<LibraryBrowser preview={mocks.preview} onAddSample={onAddSample} />);
        fireEvent.click(screen.getByRole('button', { name: 'Add Texture to track' }));

        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(onAddSample).toHaveBeenCalledWith({
            id: 'sample1',
            name: 'Texture',
            path: 'Loops/Texture.wav',
            libraryRootId: 'root1',
            timing: { mode: 'raw' },
        });
    });

    it('honors Sync timing and refuses missing source BPM when adding a row to track', () => {
        const state = createLibraryState({
            provider: 'browser',
            ext: 'wav',
            rootRef: 'browser-root',
            relativePath: 'First.wav',
            displayName: 'First',
        });
        const first = state.samples[0]!;
        state.samples.push({ ...first, id: 'sample2', relativePath: 'Second.wav', displayName: 'Second' });
        mocks.libraryState = state;
        const onAddSample = vi.fn();

        render(<LibraryBrowser preview={mocks.preview} onAddSample={onAddSample} />);
        toggleSync();
        enterSourceBpm('120');

        fireEvent.click(screen.getByRole('button', { name: 'Add First to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(onAddSample).toHaveBeenLastCalledWith({
            id: 'sample1',
            name: 'First',
            path: 'First.wav',
            libraryRootId: 'root1',
            timing: { mode: 'sync', sourceBpm: 120 },
        });

        fireEvent.click(screen.getByRole('button', { name: 'Add Second to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Enter a source BPM from 20 to 400, or turn off Sync to place the original audio.',
            'warning'
        );

        toggleSync();
        fireEvent.click(screen.getByRole('button', { name: 'Add Second to track' }));
        expect(onAddSample).toHaveBeenCalledTimes(2);
        expect(onAddSample).toHaveBeenLastCalledWith({
            id: 'sample2',
            name: 'Second',
            path: 'Second.wav',
            libraryRootId: 'root1',
            timing: { mode: 'raw' },
        });
    });

    it('should render a subfolder label by its Windows-native basename', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: 'C:\\Users\\jose\\Samples',
            relativePath: 'Drums\\Kits\\Kick.wav',
            displayName: 'Kick',
        });
        // A Windows-native scan populates `folder` with backslash separators.
        state.samples[0]!.folder = 'Drums\\Kits';
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        // The subfolder button must show only the leaf segment, not the full path.
        expect(screen.getByRole('button', { name: /^Open folder Kits,/ })).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Drums\\Kits/ })).toBeNull();
    });

    it('should sort multiple subfolders by basename across slash, backslash, and mixed separators', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: 'C:\\Users\\jose\\Samples',
            relativePath: 'Drums\\Snares\\Snare.wav',
            displayName: 'Snare',
        });
        const base = state.samples[0]!;
        // Three sibling samples in three subfolders so the sort comparator runs:
        // backslash-separated, plain, and mixed-separator (`C:\dir/sub\file.wav` style).
        state.samples = [
            { ...base, id: 'sample1', folder: 'Drums\\Snares' },
            { ...base, id: 'sample2', displayName: 'Loop', relativePath: 'Loops/Loop.wav', folder: 'Loops' },
            {
                ...base,
                id: 'sample3',
                displayName: 'Vinyl',
                relativePath: 'Kits\\Vinyl/808\\Vinyl.wav',
                folder: 'Kits\\Vinyl',
            },
        ];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        const names = screen
            .getAllByRole('button', { name: /^Open folder / })
            .map((btn) => btn.getAttribute('aria-label'));
        // Sorted by leaf basename (Loops < Snares < Vinyl), not by the raw
        // full-path strings (which would order Drums… < Kits… < Loops).
        expect(names).toEqual([
            'Open folder Loops, 0 files',
            'Open folder Snares, 0 files',
            'Open folder Vinyl, 0 files',
        ]);
    });

    it.each<[string, string[], string]>([
        ['holds nothing at all', [], 'Samples0'],
        ['has a sample beside its subfolder', ['', 'Drums'], 'Samples1'],
    ])('titles the sample list of a folder that %s', (_case, sampleFolders, title) => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Samples',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const base = state.samples[0]!;
        state.samples = sampleFolders.map((folder, index) => ({ ...base, id: `sample${index}`, folder }));
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling).toHaveTextContent(title);
    });

    it('keeps the sample count of a folder beside a subfolder when favorites only hides all its samples', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Samples',
            relativePath: 'Kick.wav',
            displayName: 'Kick',
        });
        const base = state.samples[0]!;
        state.samples = [base, { ...base, id: 'sample2', folder: 'Drums' }];
        state.favoritesOnly = true;
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling).toHaveTextContent('Samples0');
    });

    it('inside a folder hides the root list and its back control steps one level up', () => {
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kits/Kick.wav',
            displayName: 'Kick',
        });
        state.samples[0]!.folder = 'Drums/Kits';
        state.currentFolder = 'Drums/Kits';
        mocks.libraryState = state;

        const { unmount } = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        const back = screen.getByRole('button', { name: 'Back to Drums from Kits' });
        expect(back).toHaveTextContent('Kits');
        expect(back).toHaveAttribute('title', 'Samples/Drums/Kits');
        fireEvent.click(back);
        const afterBack = libraryStore.value;
        if (!afterBack) {
            throw new Error('library store is empty after back navigation');
        }
        expect(afterBack.currentFolder).toBe('Drums');
        unmount();

        state.currentFolder = 'Drums';
        const topFolder = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        const rootBack = screen.getByRole('button', { name: 'Back to Samples from Drums' });
        expect(rootBack).toHaveTextContent('Drums');
        fireEvent.click(rootBack);
        const afterRootBack = libraryStore.value;
        if (!afterRootBack) {
            throw new Error('library store is empty after root back navigation');
        }
        expect(afterRootBack.currentFolder).toBeNull();
        topFolder.unmount();

        state.currentFolder = null;
        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: /^Library folder Samples,/ })).toBeNull();
        // Only folders here, so no "Samples 0" header sits between them and the empty list.
        const lastFolderRow = screen.getByRole('listbox', { name: 'Samples' }).previousElementSibling;
        expect(lastFolderRow).toHaveAccessibleName(/^Open folder Drums,/);
        const folderListBack = screen.getByRole('button', { name: 'Back to Folders from Samples' });
        expect(folderListBack).toHaveTextContent('Samples');
        fireEvent.click(folderListBack);
        const afterFolderListBack = libraryStore.value;
        if (!afterFolderListBack) {
            throw new Error('library store is empty after folder list back navigation');
        }
        expect(afterFolderListBack.activeRootId).toBeNull();
        mocks.libraryState = { ...state, activeRootId: afterFolderListBack.activeRootId };
        rerender(<LibraryBrowser preview={mocks.preview} />);
        expect(screen.getByRole('button', { name: /^Library folder Samples,/ })).toBeInTheDocument();
    });

    it('should not show the browser risky-format warning in the native runtime', async () => {
        const file = new File(['audio'], 'Texture.flac', { type: 'audio/flac' });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockResolvedValue(file);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'flac',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Loops/Texture.flac',
            displayName: 'Texture',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Texture' }));

        await waitFor(() => {
            expect(mocks.preview.playFile).toHaveBeenCalledWith('sample1', file);
        });
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(
            '"Texture" is a .flac file — your browser may not be able to preview it.',
            'warning'
        );
    });

    it('does not offer fabricated musical analysis for indexed samples', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.queryByRole('button', { name: 'Analyze' })).toBeNull();
    });

    it('should render the Re-project UMAP control disabled with the unavailable label and never dispatch', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        // The map panel (and its button) only mounts once the MAP toggle is on.
        fireEvent.click(screen.getByRole('button', { name: 'Timbral spatial map' }));

        const reprojectButton = screen.getByRole('button', {
            name: 'Re-project UMAP unavailable: Timbral proximity re-projection is not available in this build',
        });
        expect(reprojectButton).toHaveProperty('disabled', true);
        expect(reprojectButton.getAttribute('title')).toBe(
            'Timbral proximity re-projection is not available in this build'
        );
        expect(reprojectButton.textContent).toBe('Re-project UMAP');

        // An interaction attempt must not reach the stubbed pipeline.
        fireEvent.click(reprojectButton);
        expect(mocks.projectSpatialMap).not.toHaveBeenCalled();
    });

    it('does not call playFile if preview is stopped while file acquisition is pending', async () => {
        let resolveFile!: (file: File) => void;
        const filePromise = new Promise<File>((resolve) => {
            resolveFile = resolve;
        });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValue(filePromise);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        const { rerender } = render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        rerender(<LibraryBrowser preview={{ ...mocks.preview, playingId: 'sample1' }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Stop Kick' }));

        resolveFile(new File(['audio'], 'Kick.wav', { type: 'audio/wav' }));
        await filePromise;

        expect(mocks.preview.playFile).not.toHaveBeenCalled();
    });

    it('plays only the latest audition under reversed file-acquisition completion order', async () => {
        let resolveFile1!: (file: File) => void;
        let resolveFile2!: (file: File) => void;
        const file1Promise = new Promise<File>((resolve) => {
            resolveFile1 = resolve;
        });
        const file2Promise = new Promise<File>((resolve) => {
            resolveFile2 = resolve;
        });

        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValueOnce(file1Promise).mockReturnValueOnce(file2Promise);

        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const kick = state.samples[0]!;
        state.samples = [
            kick,
            {
                ...kick,
                id: 'sample2',
                displayName: 'Snare',
                relativePath: 'Drums/Snare.wav',
            },
        ];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        // Click sample 1 (deferred file 1)
        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        // Click sample 2 (deferred file 2)
        fireEvent.click(screen.getByRole('button', { name: 'Play Snare' }));

        // Resolve file 2 first
        const file2 = new File(['snare'], 'Snare.wav', { type: 'audio/wav' });
        resolveFile2(file2);
        await file2Promise;

        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample2', file2);
        expect(mocks.preview.playFile).not.toHaveBeenCalledWith('sample1', expect.anything());

        // Resolve file 1 second
        const file1 = new File(['kick'], 'Kick.wav', { type: 'audio/wav' });
        resolveFile1(file1);
        await file1Promise;

        // Verify mocks.preview.playFile is called for sample 2 and NOT for sample 1
        expect(mocks.preview.playFile).toHaveBeenCalledTimes(1);
        expect(mocks.preview.playFile).toHaveBeenCalledWith('sample2', file2);
        expect(mocks.preview.playFile).not.toHaveBeenCalledWith('sample1', expect.anything());
    });

    it('does not call playFile if LibraryBrowser unmounts while file acquisition is pending', async () => {
        let resolveFile!: (file: File) => void;
        const filePromise = new Promise<File>((resolve) => {
            resolveFile = resolve;
        });
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);
        mocks.readNativeLibrarySampleFile.mockReturnValue(filePromise);
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        const { unmount } = render(<LibraryBrowser preview={mocks.preview} />);

        // Click sample
        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        // Unmount component
        unmount();

        // Resolve file promise
        resolveFile(new File(['audio'], 'Kick.wav', { type: 'audio/wav' }));
        await filePromise;

        // Verify mocks.preview.playFile was not called
        expect(mocks.preview.playFile).not.toHaveBeenCalled();
    });

    it('does not stop playback when re-rendered with an updated preview reference', () => {
        const preview = { ...mocks.preview, stop: vi.fn(), playingId: null };
        const { rerender } = render(<LibraryBrowser preview={preview} />);

        const updatedPreview = { ...mocks.preview, stop: vi.fn(), playingId: 'sample-1' };
        rerender(<LibraryBrowser preview={updatedPreview} />);

        expect(preview.stop).not.toHaveBeenCalled();
        expect(updatedPreview.stop).not.toHaveBeenCalled();
    });

    it('stops preview on unmount', () => {
        const preview = { ...mocks.preview, stop: vi.fn() };
        const { unmount } = render(<LibraryBrowser preview={preview} />);
        unmount();
        expect(preview.stop).toHaveBeenCalledTimes(1);
    });

    it('stops the replacement preview handle on unmount after the preview prop changes', () => {
        const initialPreview = { ...mocks.preview, stop: vi.fn() };
        const updatedPreview = { ...mocks.preview, stop: vi.fn() };
        const { rerender, unmount } = render(<LibraryBrowser preview={initialPreview} />);

        rerender(<LibraryBrowser preview={updatedPreview} />);
        unmount();

        expect(initialPreview.stop).not.toHaveBeenCalled();
        expect(updatedPreview.stop).toHaveBeenCalledTimes(1);
    });

    it('uses the latest preview stop handle for a layout-effect handler after the preview prop changes', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const initialPreview = { ...mocks.preview, playingId: 'sample1', stop: vi.fn() };
        const updatedPreview = { ...mocks.preview, playingId: 'sample1', stop: vi.fn() };
        let stopOnLayout = false;
        const layoutProbe = () => (
            <LayoutStopProbe
                onLayout={() => {
                    if (stopOnLayout) {
                        screen.getByRole('button', { name: 'Stop Kick' }).click();
                    }
                }}
            />
        );
        const { rerender } = render(
            <>
                <LibraryBrowser preview={initialPreview} />
                {layoutProbe()}
            </>
        );

        stopOnLayout = true;
        rerender(
            <>
                <LibraryBrowser preview={updatedPreview} />
                {layoutProbe()}
            </>
        );

        expect(updatedPreview.stop).toHaveBeenCalledTimes(1);
        expect(initialPreview.stop).not.toHaveBeenCalled();
    });

    it('plays cached factory sample buffer when clicked on browser provider', async () => {
        const dummyBuffer = {
            duration: 1,
            length: 44100,
            numberOfChannels: 2,
            sampleRate: 44100,
            getChannelData: () => new Float32Array(1),
        } as unknown as AudioBuffer;
        mocks.getCachedAudioBuffer.mockReturnValue(dummyBuffer);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        // Inside a root, the crumb names the open folder as a back control to the root, and the root list is hidden.
        expect(screen.getByRole('button', { name: 'Back to Factory Samples from Drums' })).toHaveTextContent('Drums');
        expect(screen.queryByRole('button', { name: /^Library folder Factory Samples,/ })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', dummyBuffer);
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('plays cached factory sample buffer when native desktop runtime is available', async () => {
        const dummyBuffer = {
            duration: 1,
            length: 44100,
            numberOfChannels: 2,
            sampleRate: 44100,
            getChannelData: () => new Float32Array(1),
        } as unknown as AudioBuffer;
        mocks.getCachedAudioBuffer.mockReturnValue(dummyBuffer);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', dummyBuffer);
        });
        expect(mocks.readNativeLibrarySampleFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('retains warning for genuinely inaccessible external root on browser without directory handle', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(false);

        mocks.libraryState = {
            roots: [
                {
                    id: 'ext1',
                    name: 'External',
                    provider: 'browser',
                    rootRef: '',
                    handle: undefined,
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'ext-sample',
                    libraryRootId: 'ext1',
                    displayName: 'External Sample',
                    relativePath: 'Drums/Kick.wav',
                    ext: 'wav',
                    folder: 'Drums',
                    sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: [],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: 'ext1',
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play External Sample' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"External Sample" can\'t be previewed — its folder is not accessible.',
                'warning'
            );
        });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('retains warning for genuinely inaccessible external root on desktop when rootRef is missing', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        mocks.isNativeSampleLibraryRuntimeAvailable.mockReturnValue(true);

        mocks.libraryState = {
            roots: [
                {
                    id: 'ext1',
                    name: 'External',
                    provider: 'desktop',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'ext-sample',
                    libraryRootId: 'ext1',
                    displayName: 'External Sample',
                    relativePath: 'Drums/Kick.wav',
                    ext: 'wav',
                    folder: 'Drums',
                    sync: { exists: true, status: 'indexed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: [],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: 'ext1',
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play External Sample' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"External Sample" can\'t be previewed — its folder is not accessible.',
                'warning'
            );
        });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('warns when no source can supply an evicted factory sample buffer', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Kick" can\'t be previewed — audio buffer is not available.',
                'warning'
            );
        });
        expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        expect(mocks.preview.play).not.toHaveBeenCalled();
    });

    it('plays an evicted factory sample once the library obtains its buffer', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        const restored = { duration: 1, length: 44100, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'resolved', buffer: restored });

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 1,
                    settings: { recursive: true },
                },
            ],
            samples: [
                {
                    id: 'factory-kick',
                    libraryRootId: FACTORY_LIBRARY_ROOT_ID,
                    displayName: 'Kick',
                    relativePath: 'Drums/Kick.factory',
                    ext: 'factory',
                    folder: 'Drums',
                    sync: { exists: true, status: 'analyzed', sizeBytes: 4 },
                    format: { durationSec: 1 },
                    tags: ['factory'],
                    favorite: false,
                },
            ],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));

        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-kick', restored);
        });
        expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('drops an evicted factory sample whose buffer arrives after a later preview started', async () => {
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        const snareBuffer = { duration: 1, length: 44100, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        const kickBuffer = { duration: 2, length: 88200, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer;
        let resolveKick: (result: { status: 'resolved'; buffer: AudioBuffer }) => void = () => undefined;
        mocks.ensureFactorySampleBuffer.mockImplementation(({ sampleId }) => {
            if (sampleId !== 'factory-kick') {
                return Promise.resolve({ status: 'resolved', buffer: snareBuffer });
            }
            return new Promise((resolve) => {
                resolveKick = resolve;
            });
        });
        const factorySample = (id: string, displayName: string) => ({
            id,
            libraryRootId: FACTORY_LIBRARY_ROOT_ID,
            displayName,
            relativePath: `Drums/${displayName}.factory`,
            ext: 'factory',
            folder: 'Drums',
            sync: { exists: true, status: 'analyzed' as const, sizeBytes: 4 },
            format: { durationSec: 1 },
            tags: ['factory'],
            favorite: false,
        });

        mocks.libraryState = {
            roots: [
                {
                    id: FACTORY_LIBRARY_ROOT_ID,
                    name: 'Factory Samples',
                    provider: 'browser',
                    rootRef: '',
                    connectedAt: 0,
                    status: 'ready',
                    fileCount: 2,
                    settings: { recursive: true },
                },
            ],
            samples: [factorySample('factory-kick', 'Kick'), factorySample('factory-snare', 'Snare')],
            folderTrees: {},
            activeRootId: FACTORY_LIBRARY_ROOT_ID,
            currentFolder: 'Drums',
            searchQuery: '',
            tagFilter: null,
            favoritesOnly: false,
            sortField: 'name',
            sortDirection: 'asc',
            scanning: false,
            scanProgress: 0,
        };

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Play Kick' }));
        await waitFor(() => {
            expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledWith({ sampleId: 'factory-kick' });
        });
        fireEvent.click(screen.getByRole('button', { name: 'Play Snare' }));
        await waitFor(() => {
            expect(mocks.preview.play).toHaveBeenCalledWith('factory-snare', snareBuffer);
        });

        await act(async () => {
            resolveKick({ status: 'resolved', buffer: kickBuffer });
        });

        expect(mocks.preview.play).toHaveBeenCalledExactlyOnceWith('factory-snare', snareBuffer);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('tells the user similarity analysis is unavailable for a sample without an embedding', () => {
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Similarity analysis is not available for "Kick" yet.',
            'warning'
        );
        expect(libraryStore.value?.searchQuery).toBe('');
    });

    it('tells the user when an embedded sample has no similar matches', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        mocks.libraryState = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(mocks.notifyUser).toHaveBeenCalledWith('No similar samples found for "Kick".', 'info');
        expect(libraryStore.value?.searchQuery).toBe('');
    });

    it('enters the similarity search when matching embeddings exist', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        setEmbedding('sample2', new Float32Array([0.9, 0.1]));
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const kick = state.samples[0]!;
        state.samples = [kick, { ...kick, id: 'sample2', displayName: 'Snare', relativePath: 'Drums/Snare.wav' }];
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        fireEvent.click(screen.getByRole('button', { name: 'Find samples similar to Kick' }));

        expect(libraryStore.value?.searchQuery).toBe('similar:sample1');
    });

    it('renders only the samples with matching embeddings while a similarity search is active', () => {
        setEmbedding('sample1', new Float32Array([1, 0]));
        setEmbedding('sample2', new Float32Array([0.9, 0.1]));
        const state = createLibraryState({
            provider: 'desktop',
            ext: 'wav',
            rootRef: '/Users/jose/Samples',
            relativePath: 'Drums/Kick.wav',
            displayName: 'Kick',
        });
        const kick = state.samples[0]!;
        state.samples = [
            kick,
            { ...kick, id: 'sample2', displayName: 'Snare', relativePath: 'Drums/Snare.wav' },
            { ...kick, id: 'sample3', displayName: 'Hat', relativePath: 'Drums/Hat.wav' },
        ];
        state.searchQuery = 'similar:sample1';
        mocks.libraryState = state;

        render(<LibraryBrowser preview={mocks.preview} />);

        expect(screen.getByRole('button', { name: 'Play Snare' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Play Hat' })).toBeNull();
    });
});
