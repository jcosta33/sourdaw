import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { FACTORY_LIBRARY_ROOT_ID } from '#/modules/FactorySynthesis/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isBrowserDecodeRisky, type Bpm, type LibraryRoot, type SampleRecord } from '../../../models/LibraryTypes';
import { ensureFactorySampleBuffer } from '../../../useCases/ensureFactorySampleBuffer';
import { readNativeLibrarySampleFile } from '../../../useCases/readNativeLibrarySampleFile';
import { getSourceBpmStatus, type SourceBpmStatus } from '../../components/sourceBpmStatus';
import { beginLibraryRequest, stopLibraryRequest } from '../beginLibraryRequest';
import { type LibraryPreview, type PreviewSchedule } from '../libraryPreviewTypes';
import { useLibrarySourceBpmDrafts } from '../LibrarySourceBpmDrafts';
import { useLibraryAuditionOutput } from '../useLibraryAuditionOutput';

import { readSourceBpmFromDraft, resolveSourceBpmDraft } from './catalog';

type PreviewRequest = NonNullable<ReturnType<LibraryPreview['begin']>>;

type PreviewContext = {
    previewRef: RefObject<LibraryPreview>;
    previewRequestIdRef: RefObject<number>;
    dirHandleCacheRef: RefObject<Map<string, FileSystemDirectoryHandle>>;
    roots: readonly LibraryRoot[];
    showBrowserDecodeWarnings: boolean;
    nativeRuntimeAvailable: boolean;
};

type UseLibraryBrowserPreviewInput = {
    preview: LibraryPreview;
    roots: readonly LibraryRoot[];
    shownFiles: readonly SampleRecord[];
    setActiveIndex: (index: number) => void;
    nativeRuntimeAvailable: boolean;
};

/** A play the preview would not admit; each one is a new object. */
export type PlayRefusal = { sampleId: string };

export type LibraryBrowserPreviewController = {
    playRefusal: PlayRefusal | null;
    syncToProjectTempo: boolean;
    setSyncToProjectTempo: (enabled: boolean) => void;
    loadingSyncId: string | null;
    auditionOutput: ReturnType<typeof useLibraryAuditionOutput>;
    handleStopPreview: () => void;
    playSample: (sample: SampleRecord) => Promise<void>;
    isAuditioning: (sampleId: string) => boolean;
    sourceBpmDraft: (sample: SampleRecord | undefined) => string;
    readSourceBpm: (sample: SampleRecord | undefined) => Bpm | undefined;
    sourceBpmStatus: (sample: SampleRecord | undefined) => SourceBpmStatus;
    writeSourceBpm: (sample: SampleRecord, draft: string) => void;
};

type OpenPreviewInput = {
    context: PreviewContext;
    sample: SampleRecord;
    requestId: number;
    request: PreviewRequest;
    schedule?: PreviewSchedule;
};

type OpenPreviewFileInput = OpenPreviewInput & { root: LibraryRoot };

type FileAcquisition = { status: 'ready'; file: File } | { status: 'stale' } | { status: 'inaccessible' };

function isPreviewRequestCurrent(context: PreviewContext, requestId: number, request: PreviewRequest): boolean {
    return context.previewRequestIdRef.current === requestId && request.isCurrent();
}

function playPreviewBuffer(
    request: PreviewRequest,
    sampleId: string,
    buffer: AudioBuffer,
    schedule?: PreviewSchedule
): void {
    if (schedule) {
        request.play(sampleId, buffer, schedule);
        return;
    }
    request.play(sampleId, buffer);
}

async function playFactorySample({ context, sample, requestId, request, schedule }: OpenPreviewInput): Promise<void> {
    const factoryBuffer = await ensureFactorySampleBuffer({ sampleId: sample.id });
    if (!isPreviewRequestCurrent(context, requestId, request)) {
        return;
    }
    if (factoryBuffer.status !== 'resolved') {
        notifyUser(`"${sample.displayName}" can't be previewed — audio buffer is not available.`, 'warning');
        request.stop();
        return;
    }
    playPreviewBuffer(request, sample.id, factoryBuffer.buffer, schedule);
}

async function readBrowserHandlePreviewFile(input: OpenPreviewFileInput): Promise<FileAcquisition> {
    const { context, sample, requestId, request } = input;
    const rootHandle = input.root.handle;
    if (!rootHandle) {
        return { status: 'inaccessible' };
    }
    // Browser FileSystem Access API: walk the directory handle, but
    // memoize each resolved sub-handle so previewing several clips in
    // the same folder doesn't re-walk (and re-IPC) the whole chain.
    const pathParts = sample.relativePath.split('/');
    const fileName = pathParts.pop();
    if (fileName === undefined) {
        throw new Error(`Sample path has no file name: ${sample.relativePath}`);
    }
    const cache = context.dirHandleCacheRef.current;
    let dirHandle: FileSystemDirectoryHandle = rootHandle;
    let resolvedPath = '';
    for (const part of pathParts) {
        if (!isPreviewRequestCurrent(context, requestId, request)) {
            return { status: 'stale' };
        }
        resolvedPath = resolvedPath ? `${resolvedPath}/${part}` : part;
        const cacheKey = `${input.root.id} ${resolvedPath}`;
        const cached = cache.get(cacheKey);
        if (cached) {
            dirHandle = cached;
            continue;
        }
        dirHandle = await dirHandle.getDirectoryHandle(part);
        cache.set(cacheKey, dirHandle);
    }
    if (!isPreviewRequestCurrent(context, requestId, request)) {
        return { status: 'stale' };
    }
    const fileHandle = await dirHandle.getFileHandle(fileName);
    if (!isPreviewRequestCurrent(context, requestId, request)) {
        return { status: 'stale' };
    }
    const file = await fileHandle.getFile();
    return { status: 'ready', file };
}

async function acquireFallbackPreviewFile(input: OpenPreviewFileInput): Promise<FileAcquisition> {
    if (input.root.handle) {
        return readBrowserHandlePreviewFile(input);
    }
    // No usable access path (e.g. an offline/path_missing root).
    return { status: 'inaccessible' };
}

function readsNativeSampleFile(context: PreviewContext, root: LibraryRoot): boolean {
    return context.nativeRuntimeAvailable && root.provider === 'desktop' && root.rootRef !== '';
}

async function playFileSample(input: OpenPreviewFileInput): Promise<void> {
    const { context, sample, requestId, request, schedule, root } = input;
    // Warn before attempting formats the browser commonly cannot decode, so a
    // failed preview is explained rather than appearing to do nothing. The
    // desktop build decodes these natively, so the warning is browser-only.
    if (context.showBrowserDecodeWarnings && isBrowserDecodeRisky(sample.ext)) {
        notifyUser(
            `"${sample.displayName}" is a .${sample.ext} file — your browser may not be able to preview it.`,
            'warning'
        );
    }
    if (!isPreviewRequestCurrent(context, requestId, request)) {
        return;
    }
    try {
        let acquisition: FileAcquisition;
        if (readsNativeSampleFile(context, root)) {
            const file = await readNativeLibrarySampleFile({
                rootPath: root.rootRef,
                relativePath: sample.relativePath,
                fallbackName: sample.displayName,
            });
            acquisition = { status: 'ready', file };
        } else {
            acquisition = await acquireFallbackPreviewFile(input);
        }
        if (acquisition.status === 'stale') {
            return;
        }
        if (acquisition.status === 'inaccessible') {
            notifyUser(`"${sample.displayName}" can't be previewed — its folder is not accessible.`, 'warning');
            request.stop();
            return;
        }
        if (!isPreviewRequestCurrent(context, requestId, request)) {
            return;
        }
        if (schedule) {
            await request.playFile(sample.id, acquisition.file, schedule);
            return;
        }
        await request.playFile(sample.id, acquisition.file);
    } catch {
        if (!isPreviewRequestCurrent(context, requestId, request)) {
            return;
        }
        // File access failed (moved, permissions revoked, native read error).
        notifyUser(`Could not open "${sample.displayName}" for preview.`, 'warning');
        request.stop();
    }
}

async function openSamplePreview(input: OpenPreviewInput): Promise<void> {
    const { context, sample, requestId, request, schedule } = input;
    const root = context.roots.find((candidate) => candidate.id === sample.libraryRootId);
    if (!root) {
        request.stop();
        return;
    }
    const cachedBuffer = getCachedAudioBuffer({ bufferId: sample.id });
    if (cachedBuffer) {
        if (!isPreviewRequestCurrent(context, requestId, request)) {
            return;
        }
        playPreviewBuffer(request, sample.id, cachedBuffer, schedule);
        return;
    }
    if (root.id === FACTORY_LIBRARY_ROOT_ID) {
        await playFactorySample(input);
        return;
    }
    await playFileSample({ ...input, root });
}

function stopLibraryPreview(context: PreviewContext, setLoadingSyncId: (id: string | null) => void): void {
    stopLibraryRequest(context.previewRef.current, context.previewRequestIdRef, setLoadingSyncId);
}

type PlayLibrarySampleInput = {
    context: PreviewContext;
    sample: SampleRecord;
    syncToProjectTempo: boolean;
    shownFiles: readonly SampleRecord[];
    setActiveIndex: (index: number) => void;
    setLoadingSyncId: (id: string | null) => void;
    setPlayRefusal: (refusal: PlayRefusal) => void;
    readSourceBpm: (sample: SampleRecord | undefined) => Bpm | undefined;
};

async function playLibrarySample({
    context,
    sample,
    syncToProjectTempo,
    shownFiles,
    setActiveIndex,
    setLoadingSyncId,
    setPlayRefusal,
    readSourceBpm,
}: PlayLibrarySampleInput): Promise<void> {
    stopLibraryPreview(context, setLoadingSyncId);
    const sampleIndex = shownFiles.findIndex(({ id }) => id === sample.id);
    if (sampleIndex !== -1) {
        setActiveIndex(sampleIndex);
    }
    const requestId = context.previewRequestIdRef.current;
    const request = beginLibraryRequest(
        context.previewRef.current,
        requestId,
        context.previewRequestIdRef,
        setLoadingSyncId
    );
    if (!request) {
        setPlayRefusal({ sampleId: sample.id });
        return;
    }
    if (!syncToProjectTempo) {
        await openSamplePreview({ context, sample, requestId, request });
        return;
    }
    const sourceBpm = readSourceBpm(sample);
    if (sourceBpm === undefined) {
        notifyUser('Enter a source BPM from 20 to 400, or turn off Sync to audition in Raw mode.', 'warning');
        request.stop();
        return;
    }
    const schedule = context.previewRef.current.prepareSync(sourceBpm);
    if (schedule === null) {
        request.stop();
        return;
    }
    if (!request.isCurrent()) {
        return;
    }
    setLoadingSyncId(sample.id);
    try {
        await openSamplePreview({ context, sample, requestId, request, schedule });
    } finally {
        if (context.previewRequestIdRef.current === requestId) {
            setLoadingSyncId(null);
        }
    }
}

export function useLibraryBrowserPreview({
    preview,
    roots,
    shownFiles,
    setActiveIndex,
    nativeRuntimeAvailable,
}: UseLibraryBrowserPreviewInput): LibraryBrowserPreviewController {
    const [syncToProjectTempo, setSyncToProjectTempo] = useState(false);
    const [loadingSyncId, setLoadingSyncId] = useState<string | null>(null);
    const [playRefusal, setPlayRefusal] = useState<PlayRefusal | null>(null);
    const sourceBpmDrafts = useLibrarySourceBpmDrafts();
    const auditionOutput = useLibraryAuditionOutput();

    const previewRef = useRef(preview);
    const dirHandleCacheRef = useRef<Map<string, FileSystemDirectoryHandle>>(new Map());
    const previewRequestIdRef = useRef(0);

    // Mirror every committed render before passive effects so layout handlers
    // and unmount stop use the latest preview handle; changing the prop must
    // not stop playback.
    useLayoutEffect(() => {
        previewRef.current = preview;
    });
    useEffect(() => {
        return () => {
            previewRequestIdRef.current += 1;
            previewRef.current.stop();
        };
    }, []);

    const context: PreviewContext = {
        previewRef,
        previewRequestIdRef,
        dirHandleCacheRef,
        roots,
        showBrowserDecodeWarnings: !nativeRuntimeAvailable,
        nativeRuntimeAvailable,
    };
    const sourceBpmDraft = (sample: SampleRecord | undefined): string => resolveSourceBpmDraft(sourceBpmDrafts, sample);
    const readSourceBpm = (sample: SampleRecord | undefined): Bpm | undefined =>
        readSourceBpmFromDraft(sourceBpmDraft(sample));
    const sourceBpmStatus = (sample: SampleRecord | undefined): SourceBpmStatus =>
        getSourceBpmStatus(syncToProjectTempo, sourceBpmDraft(sample), readSourceBpm(sample));

    return {
        playRefusal,
        syncToProjectTempo,
        setSyncToProjectTempo,
        loadingSyncId,
        auditionOutput,
        handleStopPreview: () => stopLibraryPreview(context, setLoadingSyncId),
        playSample: (sample) =>
            playLibrarySample({
                context,
                sample,
                syncToProjectTempo,
                shownFiles,
                setActiveIndex,
                setLoadingSyncId,
                setPlayRefusal,
                readSourceBpm,
            }),
        isAuditioning: (sampleId) => (loadingSyncId ?? preview.playingId) === sampleId,
        sourceBpmDraft,
        readSourceBpm,
        sourceBpmStatus,
        writeSourceBpm: (sample, draft) => sourceBpmDrafts.write(sample, draft),
    };
}
