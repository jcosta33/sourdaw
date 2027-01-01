import { type ReactElement, useState } from 'react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';
import { useStore } from '#/infra/store/useStore';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { DDSP_INSTRUMENT_CATALOG, type DdspInstrumentId } from '../../models/DdspInstrumentCatalog';
import { type ModelRegistryState, modelRegistryStore } from '../../stores/modelRegistryStore';
import { downloadDdspInstrument } from '../../useCases/downloadDdspInstrument';
import { downloadModel } from '../../useCases/downloadModel';
import { KOKORO_MODEL_ENTRY } from '../../useCases/initBrowserAi';
import { removeDdspInstrument } from '../../useCases/removeDdspInstrument';
import { removeModel } from '../../useCases/removeModel';

const FLAT_ACTION_CLASS_NAME =
    'h-[26px] rounded-sm text-xs text-text-secondary hover:text-text-primary ' +
    'focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-100';

function formatBytes(bytes: number): string {
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    if (bytes < 1024 * 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function ModelProgress({ name, progress }: { name: string; progress: number }): ReactElement {
    const progressPercent = Math.round(progress * 100);
    return (
        <span className="flex items-center gap-2">
            <div
                className="h-1.5 w-12 overflow-hidden rounded-[2px] bg-slider-slot"
                role="progressbar"
                aria-valuenow={progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`Downloading ${name}: ${progressPercent}%`}
            >
                <div
                    className="h-full bg-[var(--color-control-fill-patina)] transition-all"
                    style={{ width: `${progressPercent}%` }}
                />
            </div>
            <span className="text-xs text-text-tertiary tabular-nums">{progressPercent}%</span>
        </span>
    );
}

function ModelReadyAction({ name, onRemove }: { name: string; onRemove: () => void }): ReactElement {
    return (
        <span className="flex items-center gap-3">
            <span className="text-xs text-state-success" aria-label={`${name} downloaded and ready`}>
                Ready
            </span>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={FLAT_ACTION_CLASS_NAME}
                onClick={onRemove}
                aria-label={`Remove ${name} from storage`}
            >
                Remove
            </Button>
        </span>
    );
}

function ModelFailedAction({
    alertLabel,
    retryLabel,
    onRetry,
}: {
    alertLabel: string;
    retryLabel: string;
    onRetry: () => void;
}): ReactElement {
    return (
        <span className="flex items-center gap-3">
            <span role="alert" className="text-xs text-state-danger" aria-label={alertLabel}>
                Failed
            </span>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={FLAT_ACTION_CLASS_NAME}
                onClick={onRetry}
                aria-label={retryLabel}
            >
                Retry
            </Button>
        </span>
    );
}

type DdspAction = 'download' | 'remove';

type DdspModelActionProps = {
    id: DdspInstrumentId;
    name: string;
    sizeBytes: number;
    status: 'not-downloaded' | 'downloading' | 'ready' | 'error' | 'stale' | undefined;
    downloadProgress: number;
};

function DdspModelAction({ id, name, sizeBytes, status, downloadProgress }: DdspModelActionProps): ReactElement {
    const [pendingAction, setPendingAction] = useState<DdspAction | null>(null);
    const [failedAction, setFailedAction] = useState<DdspAction | null>(null);

    const runAction = async (action: DdspAction): Promise<void> => {
        if (pendingAction !== null) {
            return;
        }
        setFailedAction(null);
        setPendingAction(action);
        try {
            if (action === 'download') {
                await downloadDdspInstrument(id);
            } else {
                await removeDdspInstrument(id);
            }
        } catch (error) {
            setFailedAction(action);
            logger.error(new Error(`[BrowserAi] Failed to ${action} DDSP instrument "${id}"`, { cause: error }));
        } finally {
            setPendingAction(null);
        }
    };

    if (pendingAction === 'download' || status === 'downloading') {
        return <ModelProgress name={name} progress={downloadProgress} />;
    }

    if (pendingAction === 'remove') {
        return (
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={FLAT_ACTION_CLASS_NAME}
                disabled
                aria-label={`Removing ${name} from storage`}
            >
                <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Removing…</span>
            </Button>
        );
    }

    const retryAction = failedAction ?? (status === 'error' ? 'download' : null);
    if (retryAction !== null) {
        const retryVerb = retryAction === 'download' ? 'downloading' : 'removing';
        return (
            <ModelFailedAction
                alertLabel={`${name} ${retryAction} failed`}
                retryLabel={`Retry ${retryVerb} ${name}`}
                onRetry={() => void runAction(retryAction)}
            />
        );
    }

    if (status === 'ready') {
        return <ModelReadyAction name={name} onRemove={() => void runAction('remove')} />;
    }

    if (status === undefined) {
        return (
            <span className="text-xs text-choice-idle" aria-label={`Checking ${name} download status`}>
                Checking…
            </span>
        );
    }

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={FLAT_ACTION_CLASS_NAME}
            onClick={() => void runAction('download')}
            aria-label={`Download ${name} (${formatBytes(sizeBytes)})`}
        >
            Download
        </Button>
    );
}

type ModelActionProps = {
    id: string;
    name: string;
    family: string;
    url: string;
    sizeBytes: number;
    sha256?: string;
    status: string;
    downloadProgress: number;
};

function ModelAction({
    id,
    name,
    family,
    url,
    sizeBytes,
    sha256,
    status,
    downloadProgress,
}: ModelActionProps): ReactElement {
    const handleDownload = (): void => {
        void downloadModel({ modelId: id, family, url, sizeBytes, sha256 }).catch((error: unknown) => {
            logger.error(new Error(`[BrowserAi] Failed to download model "${id}"`, { cause: error }));
        });
    };
    const handleRemove = (): void => {
        // Surface a failed delete instead of letting the rejection vanish into a
        // bare void; without this a failed OPFS delete leaves the model showing
        // "Ready" with no feedback.
        void removeModel({ modelId: id, family }).catch((error: unknown) => {
            logger.error(new Error(`[BrowserAi] Failed to remove model "${id}"`, { cause: error }));
        });
    };

    if (status === 'downloading') {
        return <ModelProgress name={name} progress={downloadProgress} />;
    }

    if (status === 'ready') {
        return <ModelReadyAction name={name} onRemove={handleRemove} />;
    }

    if (status === 'error') {
        return (
            <ModelFailedAction
                alertLabel={`${name} download failed`}
                retryLabel={`Retry downloading ${name}`}
                onRetry={handleDownload}
            />
        );
    }

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={FLAT_ACTION_CLASS_NAME}
            onClick={handleDownload}
            aria-label={`Download ${name} (${formatBytes(sizeBytes)})`}
        >
            Download
        </Button>
    );
}

function ModelRowsList({ registry }: { registry: ModelRegistryState }): ReactElement {
    const kokoroStatus = registry.kokoroModel?.status ?? 'not-downloaded';
    const kokoroProgress = registry.kokoroModel?.downloadProgress ?? 0;
    const registryInstruments = new Map(registry.ddspInstruments.map((instrument) => [instrument.id, instrument]));

    return (
        <div className="mt-1 flex flex-col gap-1">
            {MODEL_RELEASE_ADMISSION.ddsp
                ? DDSP_INSTRUMENT_CATALOG.map((instrument) => {
                      const registryInstrument = registryInstruments.get(instrument.id);
                      return (
                          <div
                              key={instrument.id}
                              className="flex h-[26px] items-center justify-between gap-3 text-xs text-text-primary"
                          >
                              <span className="truncate leading-6">{instrument.name}</span>
                              <DdspModelAction
                                  id={instrument.id}
                                  name={instrument.name}
                                  sizeBytes={instrument.sizeBytes}
                                  status={registryInstrument?.status}
                                  downloadProgress={registryInstrument?.downloadProgress ?? 0}
                              />
                          </div>
                      );
                  })
                : null}
            {MODEL_RELEASE_ADMISSION.kokoro ? (
                <div className="flex h-[26px] items-center justify-between gap-3 text-xs text-text-primary">
                    <span className="truncate leading-6">Kokoro-82M (q8f16)</span>
                    <ModelAction
                        id={KOKORO_MODEL_ENTRY.id}
                        name="Kokoro-82M (q8f16)"
                        family={KOKORO_MODEL_ENTRY.family}
                        url={KOKORO_MODEL_ENTRY.url}
                        sizeBytes={KOKORO_MODEL_ENTRY.sizeBytes}
                        sha256={KOKORO_MODEL_ENTRY.sha256}
                        status={kokoroStatus}
                        downloadProgress={kokoroProgress}
                    />
                </div>
            ) : null}
        </div>
    );
}

/** Model manager panel showing all downloadable AI models and their storage status */
export function ModelManagerPanel(): ReactElement {
    const defaultRegistry = {
        ddspInstruments: [],
        kokoroModel: null,
        diffSingerVoicebanks: [],
        vocoder: null,
        storageUsedBytes: 0,
    };
    const registry = useStore(modelRegistryStore, defaultRegistry);

    const totalUsed = registry.storageUsedBytes;
    const limitBytes = 2 * 1024 * 1024 * 1024;
    const usagePercent = Math.min(100, (totalUsed / limitBytes) * 100);
    const nearLimit = usagePercent > 80;
    let storageFillClassName = 'bg-[var(--color-control-fill-patina)]';
    let storageTextClassName = 'text-text-primary';
    if (nearLimit) {
        storageFillClassName = 'bg-[var(--color-accent-orange)]';
        storageTextClassName = 'text-[var(--color-accent-orange)]';
    }

    return (
        <div className="flex w-full min-w-0 flex-col" aria-label="AI Model Manager">
            <div className="flex h-[26px] items-center justify-between gap-4 text-xs text-text-secondary">
                <span>Storage</span>
                <span className={cn('tabular-nums', storageTextClassName)}>{formatBytes(totalUsed)} of 2 GB</span>
            </div>
            <div
                className="h-1.5 w-full overflow-hidden rounded-[2px] bg-slider-slot"
                role="progressbar"
                aria-valuenow={Math.round(usagePercent)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`Storage used: ${Math.round(usagePercent)}% of 2 GB`}
            >
                <div
                    className={cn('h-full transition-all', storageFillClassName)}
                    style={{ width: `${usagePercent}%` }}
                />
            </div>
            <ModelRowsList registry={registry} />
        </div>
    );
}
