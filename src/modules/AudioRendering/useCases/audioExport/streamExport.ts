import { type ExportAudioSource, type ExportByteWriter, type ExportEncodeResult } from '../../models/ExportAudioSource';
import { type PcmDitherOptions } from '../../repositories/audioEncoders/convertFloatChannelsToPcm';
import { audioBufferToFlac } from '../../repositories/audioEncoders/flacEncoder';
import { audioBufferToOpus } from '../../repositories/audioEncoders/opusEncoder';
import { audioBufferToVorbis } from '../../repositories/audioEncoders/vorbisEncoder';
import { audioBufferToWav } from '../../repositories/audioEncoders/wavEncoder';
import { streamExportToBrowser } from '../../repositories/audioExport/streamExportToBrowser';
import { streamExportToNative } from '../../repositories/audioExport/streamExportToNative';
import { audioBufferToMp3 } from '../audioBufferToMp3';
import { type resolveDeliveryTargets } from '../resolveDeliveryTargets';

import { createStemSet } from './createStemSet';
import { prepareDeliveryTarget } from './prepareDeliveryTarget';
import { resolveDeliveryRate } from './resolveDeliveryRate';
import { validateWavLoudnessReportPlan } from './validateWavLoudnessReportPlan';
import { writeReportedWav } from './writeReportedWav';

type Target = Omit<ReturnType<typeof resolveDeliveryTargets>[number], 'mp3BitRate' | 'channels'> & {
    mp3BitRate: number;
    channels: number;
};
type DeliveryFormat = Target['formats'][number];
type LegacySettings = {
    formats: readonly DeliveryFormat[];
    bitDepth: 16 | 24 | 32;
    mp3BitRate: number;
    dither: PcmDitherOptions;
    metadata?: Parameters<typeof audioBufferToMp3>[4];
    normalization?: { targetLufs: number; ceilingDbTp: number };
};
type StreamExportAudioOptions = {
    source: ExportAudioSource;
    name: string;
    /** The stem's track id; a reported WAV records it so a renamed file still names its stem. */
    stemId?: string;
    /** `fileName` is the written file's name, empty where the picker did not say what was chosen. */
    onProgress: (format: DeliveryFormat, fraction: number, targetId: string, fileName: string) => void;
    onLimited: (target: Target, reason?: 'ceiling' | 'stem-peak') => void;
};

const SHIPPED_FORMATS: readonly string[] = ['wav', 'mp3', 'flac', 'ogg', 'opus'];

type StreamExportInput = {
    destination:
        | { kind: 'native'; directoryPath?: string; selectedFilePath?: string }
        | { kind: 'browser'; suggestedName: string; extension: string; mime: string; archive: boolean };
    checkCancelled: () => void;
    signal?: AbortSignal;
    /** Stage a paired `.loudness.json` report of the exact emitted bytes beside every WAV stem. */
    includeWavLoudnessReports?: boolean;
    exportMode?: 'stems' | 'mixdown';
} & ({ targets: readonly Target[] } | LegacySettings);

function copyTargets(targets: readonly Target[]): Target[] {
    return targets.map((target) => {
        const dither: PcmDitherOptions = { mode: target.dither.mode };
        if (Object.hasOwn(target.dither, 'seed')) {
            dither.seed = target.dither.seed;
        }
        let metadata: Target['metadata'];
        if (target.metadata) {
            metadata = {
                title: target.metadata.title,
                artist: target.metadata.artist,
                description: target.metadata.description,
            };
        }
        return {
            ...target,
            formats: [...target.formats],
            dither,
            metadata,
        };
    });
}

function createExportPlan(
    targets: readonly Target[] | undefined,
    input: StreamExportInput,
    source: ExportAudioSource
): readonly Target[] {
    if (targets !== undefined) {
        return targets;
    }
    if (!('formats' in input)) {
        return [];
    }
    return [
        {
            id: 'custom',
            name: 'Custom',
            formats: [...input.formats],
            sampleRate: source.sampleRate,
            channels: source.numberOfChannels,
            bitDepth: input.bitDepth,
            mp3BitRate: input.mp3BitRate,
            dither: input.dither,
            metadata: input.metadata,
            normalization: input.normalization ? 'r128' : 'off',
            targetLufs: input.normalization?.targetLufs ?? -14,
            ceilingDbTp: input.normalization?.ceilingDbTp ?? -1,
        },
    ];
}

function awaitExportOperation<TValue>(operation: Promise<TValue>, signal?: AbortSignal): Promise<TValue> {
    if (!signal) {
        return operation;
    }
    if (signal.aborted) {
        return Promise.reject(new Error('Export cancelled'));
    }

    return new Promise<TValue>((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(new Error('Export cancelled'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        operation.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            }
        );
    });
}

/** Write one prepared source to one entry in a single delivery format. */
async function encodeDeliveryFormat(input: {
    format: DeliveryFormat;
    source: ExportAudioSource;
    target: Target;
    writer: ExportByteWriter;
    onProgress: (fraction: number) => void;
    signal?: AbortSignal;
}): Promise<ExportEncodeResult> {
    const { format, source, target, writer, onProgress, signal } = input;
    if (format === 'wav') {
        return awaitExportOperation(
            audioBufferToWav(source, target.bitDepth, onProgress, target.dither, writer),
            signal
        );
    }
    if (format === 'mp3') {
        return awaitExportOperation(
            audioBufferToMp3(source, target.mp3BitRate, onProgress, target.dither, target.metadata, writer),
            signal
        );
    }
    if (format === 'flac') {
        if (target.bitDepth === 32) {
            throw new Error('FLAC export supports 16-bit or 24-bit only.');
        }
        return awaitExportOperation(
            audioBufferToFlac(source, target.bitDepth, onProgress, target.dither, writer),
            signal
        );
    }
    if (format === 'ogg') {
        return audioBufferToVorbis(source, onProgress, writer, signal);
    }
    if (format === 'opus') {
        return audioBufferToOpus(source, onProgress, writer, signal);
    }
    throw new Error('Unsupported delivery format.');
}

type ExportDestination =
    Awaited<ReturnType<typeof streamExportToNative>> | Awaited<ReturnType<typeof streamExportToBrowser>>;

function openExportDestination(input: StreamExportInput, requireReportPairs: boolean): Promise<ExportDestination> {
    if (input.destination.kind === 'native') {
        return streamExportToNative({
            ...input.destination,
            requireReportPairs,
            checkCancelled: input.checkCancelled,
        });
    }
    return streamExportToBrowser({
        ...input.destination,
        requireReportPairs,
        checkCancelled: input.checkCancelled,
        signal: input.signal,
    });
}

type DeliveryPass = ExportEncodeResult & { fileName: string; stagedReport: boolean };

/** A normalised target's scale-down is part of its loudness law, so only an un-normalised one is listed. */
function listLoweredFiles(target: Target, pass: DeliveryPass): { fileName: string; gain: number }[] {
    if (target.normalization !== 'off' || pass.overGain >= 1) {
        return [];
    }
    return [{ fileName: pass.fileName, gain: pass.overGain }];
}

/**
 * The name an entry has once saved. A single picked file keeps the picked name, not the entry's; on the
 * desktop it takes the entry's extension. Empty where the picker did not say what was chosen.
 */
function nameOnDisk(input: StreamExportInput, destination: ExportDestination, fileName: string): string {
    const chosen = input.destination;
    if (chosen.kind === 'browser') {
        if (chosen.archive) {
            return fileName;
        }
        return 'pickedName' in destination ? destination.pickedName : '';
    }
    if (chosen.directoryPath || !chosen.selectedFilePath) {
        return fileName;
    }
    const extension = fileName.slice(fileName.lastIndexOf('.'));
    const path = chosen.selectedFilePath.replace(/\.[a-z0-9]+$/iu, extension);
    return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

/** Write one target's pass in one format. */
async function writeDeliveryPass(input: {
    format: DeliveryFormat;
    source: ExportAudioSource;
    target: Target;
    name: string;
    stemId?: string;
    reported: boolean;
    destination: ExportDestination;
    progress: (fraction: number) => void;
    checkCancelled: () => void;
    signal?: AbortSignal;
}): Promise<DeliveryPass> {
    const { format, source, target, name, destination, progress, signal } = input;
    const fileName = `${name}.${format}`;
    if (input.reported && format === 'wav') {
        if (!input.stemId) {
            throw new Error('A reported WAV stem needs its stem identity.');
        }
        const { overGain } = await awaitExportOperation(
            writeReportedWav({
                source,
                bitDepth: target.bitDepth,
                dither: target.dither,
                stemId: input.stemId,
                targetId: target.id,
                audioName: fileName,
                progress,
                destination,
                checkCancelled: input.checkCancelled,
                signal,
            }),
            signal
        );
        input.checkCancelled();
        return { fileName, overGain, stagedReport: true };
    }
    const entry = await awaitExportOperation(destination.beginFile(fileName), signal);
    const { overGain } = await encodeDeliveryFormat({
        format,
        source,
        target,
        writer: entry.writer,
        onProgress: progress,
        signal,
    });
    input.checkCancelled();
    await awaitExportOperation(entry.finish(), signal);
    input.checkCancelled();
    return { fileName, overGain, stagedReport: false };
}

/** What decides whether a file is turned down for its peaks, known before any audio arrives. */
function plannedDeliveries(
    targets: readonly Target[] | undefined,
    input: StreamExportInput
): Parameters<typeof createStemSet>[0]['deliveries'] {
    if (targets !== undefined) {
        return targets;
    }
    if (!('formats' in input)) {
        return [];
    }
    const normalization = input.normalization ? 'r128' : 'off';
    return [{ formats: input.formats, bitDepth: input.bitDepth, normalization }];
}

function openStemSet(
    targets: readonly Target[] | undefined,
    input: StreamExportInput,
    write: Parameters<typeof createStemSet>[0]['write']
) {
    return createStemSet({
        deliveries: plannedDeliveries(targets, input),
        layOut: (source) => createExportPlan(targets, input, source),
        write,
        checkCancelled: input.checkCancelled,
    });
}

function assertShippedFormats(formatLists: readonly (readonly DeliveryFormat[])[]): void {
    if (
        formatLists.length === 0 ||
        formatLists.some(
            (formats) => formats.length === 0 || formats.some((format) => !SHIPPED_FORMATS.includes(format))
        )
    ) {
        throw new Error('Unsupported delivery format.');
    }
}

async function prepareTargetPass(input: {
    source: ExportAudioSource;
    target: Target;
    rate: number;
    stemSet: ReturnType<typeof createStemSet> | undefined;
    reportedCeiling: boolean;
    onLimited: StreamExportAudioOptions['onLimited'];
    checkCancelled: () => void;
    signal?: AbortSignal;
}) {
    const { source, target, rate, stemSet, onLimited, checkCancelled, signal } = input;
    let precomputedNormalization: Parameters<typeof prepareDeliveryTarget>[0]['precomputedNormalization'];
    let limitedByStemPeak = false;
    if (target.normalization === 'r128') {
        const stemNorm = stemSet?.normalizationFor({
            channels: target.channels,
            sampleRate: rate,
            targetLufs: target.targetLufs,
            ceilingDbTp: target.ceilingDbTp,
        });
        precomputedNormalization = stemNorm;
        limitedByStemPeak = stemNorm?.limitedByStemPeak ?? false;
    }
    // Each codec rate starts at the borrowed render, never previously converted PCM.
    const prepared = await awaitExportOperation(
        prepareDeliveryTarget({
            source,
            target: {
                sampleRate: rate,
                channels: target.channels,
                normalization: target.normalization,
                targetLufs: target.targetLufs,
                ceilingDbTp: target.ceilingDbTp,
            },
            precomputedNormalization,
            checkCancelled,
        }),
        signal
    );
    let reportedCeiling = input.reportedCeiling;
    if (!reportedCeiling) {
        if (precomputedNormalization?.limitedByCeiling || prepared.normalization?.limitedByCeiling) {
            reportedCeiling = true;
            onLimited(target, 'ceiling');
        } else if (limitedByStemPeak) {
            reportedCeiling = true;
            onLimited(target, 'stem-peak');
        }
    }
    return { prepared, reportedCeiling };
}

/** Storage precedes rendering; each borrowed render drains all targets before its owner continues. */
export async function streamExport(input: StreamExportInput) {
    const targets = 'targets' in input ? copyTargets(input.targets) : undefined;
    const formatLists = targets?.map((target) => target.formats) ?? ('formats' in input ? [input.formats] : []);
    assertShippedFormats(formatLists);
    validateWavLoudnessReportPlan({
        includeWavLoudnessReports: input.includeWavLoudnessReports,
        exportMode: input.exportMode,
        targets,
    });
    const requireReportPairs = input.includeWavLoudnessReports === true;
    const destination = await openExportDestination(input, requireReportPairs);
    let stagedReports = 0;
    let committed = false;
    let stemSet: ReturnType<typeof createStemSet> | undefined;
    const writesOneFile =
        input.destination.kind === 'native' ? !input.destination.directoryPath : !input.destination.archive;
    return {
        /** The name of the only file this export writes; empty when it writes several, or none is known. */
        singleFileName: writesOneFile ? nameOnDisk(input, destination, `.${formatLists[0]?.[0] ?? ''}`) : '',
        /** A stem export's steps: `write` is this export's per-stem delivery, run once the set is known. */
        holdStems(write: Parameters<typeof createStemSet>[0]['write']) {
            stemSet = openStemSet(targets, input, write);
            return stemSet;
        },
        async writeAudio(options: StreamExportAudioOptions) {
            input.checkCancelled();
            const plan = createExportPlan(targets, input, options.source);
            const lowered: ReturnType<typeof listLoweredFiles> = [];
            for (const target of plan) {
                input.checkCancelled();
                const name = plan.length > 1 ? `${options.name}__${target.id}` : options.name;
                let prepared: Awaited<ReturnType<typeof prepareDeliveryTarget>> | undefined;
                let preparedRate: number | undefined;
                let reportedCeiling = false;
                for (const format of target.formats) {
                    input.checkCancelled();
                    const rate = resolveDeliveryRate(format, target.sampleRate);
                    if (rate !== preparedRate) {
                        const result = await prepareTargetPass({
                            source: options.source,
                            target,
                            rate,
                            stemSet,
                            reportedCeiling,
                            onLimited: options.onLimited,
                            checkCancelled: input.checkCancelled,
                            signal: input.signal,
                        });
                        prepared = result.prepared;
                        reportedCeiling = result.reportedCeiling;
                        preparedRate = rate;
                    }
                    if (!prepared) {
                        throw new Error('Export PCM preparation is unavailable.');
                    }
                    const pass = await writeDeliveryPass({
                        format,
                        source: prepared.source,
                        target,
                        name,
                        stemId: options.stemId,
                        reported: requireReportPairs,
                        destination,
                        progress: (fraction) => {
                            const written = nameOnDisk(input, destination, `${name}.${format}`);
                            options.onProgress(format, fraction, target.id, written);
                        },
                        checkCancelled: input.checkCancelled,
                        signal: input.signal,
                    });
                    if (pass.stagedReport) {
                        stagedReports++;
                    }
                    lowered.push(...listLoweredFiles(target, pass));
                }
            }
            return { lowered };
        },
        async commit(onCommitBegin: () => void) {
            await destination.commit(onCommitBegin);
            committed = true;
        },
        /** Reports delivered by a completed commit; none before it. */
        reportedFiles: () => (committed ? stagedReports : 0),
        /** Discards anything uncommitted and removes the stems held on disk. Safe after a commit. */
        async abort() {
            try {
                await destination.abort();
            } finally {
                await stemSet?.dispose();
            }
        },
    };
}
