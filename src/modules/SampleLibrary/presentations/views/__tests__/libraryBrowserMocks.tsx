import { vi, type Mock } from 'vitest';

import { type LibraryState } from '../../../stores/libraryStore';
import { type LibraryBrowser } from '../LibraryBrowser';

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

export { mocks };
