import { type ReactElement, type ReactNode } from 'react';

import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { PopoverContent } from '#/components/ui/popover';
import { type listOfferedLocalModels, unloadEngine, WEBLLM_MODELS } from '#/modules/AiRuntime/useCases';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

import { openPreferencesSection } from '../../../useCases/dialogs/openPreferencesSection';

import { ModelLegalLinks } from './ModelLegalLinks';

type MachineMemoryReading = Parameters<typeof listOfferedLocalModels>[0];

type OfferedModel = ReturnType<typeof listOfferedLocalModels>[number];

type LocalModelSource = {
    backend: 'webllm';
    offeredModels: readonly OfferedModel[];
    machineMemory: MachineMemoryReading;
    selectedModelId: string;
    onSelectModel: (modelId: string) => void;
};

type ModelMenuRetryCheck = {
    disabled: boolean;
    disabledTitle: string;
    onRetry: () => void;
};

export type ModelMenuSource =
    | LocalModelSource
    | { backend: 'cloud'; hostedName: string }
    | { backend: 'none'; reason: string; retryCheck?: ModelMenuRetryCheck };

export type LoadFailure = { message: string; retryModelId?: string };

export type ModelMenuEngine =
    | { state: 'loaded'; modelId: string }
    | { state: 'loading'; percent: number }
    | { state: 'unloaded'; failure?: LoadFailure };

type ModelMenuContentProps = {
    source: ModelMenuSource;
    engine: ModelMenuEngine;
    /** Called with no model id to try the hosted provider again. */
    onLoad: (modelId?: string) => void;
    onClose: () => void;
};

type ModelMenuProps = ModelMenuContentProps & {
    label: string;
    /** Moves the panel along the trigger's edge; a negative value moves it past the trigger's right edge. */
    alignOffset?: number;
};

export function describeNoFittingModel(machineMemory: MachineMemoryReading): string {
    if (machineMemory.state !== 'known') {
        return 'No local model fits this machine.';
    }
    const { totalBytes, gpuBudgetBytes } = machineMemory;
    if (gpuBudgetBytes !== null && gpuBudgetBytes < totalBytes) {
        return `This machine's GPU can hold ${(gpuBudgetBytes / 1e9).toFixed(1)} GB, and no local model fits. Use a hosted model.`;
    }
    return `This machine has ${(totalBytes / 1e9).toFixed(1)} GB of memory, and no local model fits. Use a hosted model.`;
}

const TIER_LINES = {
    light: 'Fast local chat and MIDI ideas',
    standard: 'Balanced local chat and MIDI ideas',
    pro: 'Larger context for local chat and MIDI ideas',
} satisfies Record<Exclude<OfferedModel['tier'], 'large'>, string>;

function describeTier(model: OfferedModel): string {
    if (model.tier === 'large') {
        return `Local chat and MIDI ideas. Needs ${model.ramUsage} of GPU memory`;
    }
    return TIER_LINES[model.tier];
}

function describeLoadedModel(modelId: string): string {
    const model = WEBLLM_MODELS.find((candidate) => candidate.id === modelId);
    if (model === undefined) {
        return `${modelId} is loaded`;
    }
    return `${model.displayName} is loaded, ${model.ramUsage}`;
}

export const ModelMenu = ({ label, alignOffset, ...content }: ModelMenuProps): ReactElement => (
    <PopoverContent
        align="end"
        alignOffset={alignOffset}
        sideOffset={8}
        aria-label={label}
        data-command-field-popup
        className={cn(MENU_PANEL_CLASS_NAME, 'w-[296px]')}
    >
        <ModelMenuContent {...content} />
    </PopoverContent>
);

const ModelMenuContent = ({ source, engine, onLoad, onClose }: ModelMenuContentProps): ReactElement => (
    <>
        {source.backend === 'webllm' && source.offeredModels.length > 0 ? (
            <>
                <ModelRows source={source} />
                <DawMenuSeparator />
            </>
        ) : null}
        <DawMenuButton
            className={cn('min-h-6 py-1 pl-2', FORCED_EDGE_CLASS_NAME)}
            onClick={() => {
                onClose();
                openPreferencesSection({ section: 'ai' });
            }}
        >
            Use a hosted model…
        </DawMenuButton>
        {source.backend === 'cloud' ? null : (
            <p className="px-2 pb-1 text-caption leading-[15px] text-text-tertiary">
                Local models chat; hosted models edit the project.
            </p>
        )}
        <DawMenuSeparator />
        <ModelMenuFoot source={source} engine={engine} onLoad={onLoad} onClose={onClose} />
    </>
);

const ModelRows = ({ source }: { source: LocalModelSource }): ReactElement => (
    <div role="group" aria-label="Local models" className="flex flex-col">
        {source.offeredModels.map((model) => (
            <ModelRow
                key={model.id}
                model={model}
                isSelected={model.id === source.selectedModelId}
                onSelect={() => source.onSelectModel(model.id)}
            />
        ))}
    </div>
);

type ModelRowProps = { model: OfferedModel; isSelected: boolean; onSelect: () => void };

const ModelRow = ({ model, isSelected, onSelect }: ModelRowProps): ReactElement => (
    <Button
        type="button"
        variant="row"
        size="bare"
        aria-pressed={isSelected}
        className={cn(
            'group/model-row flex-col items-stretch gap-px rounded-[3px] px-2 py-1.5 text-caption leading-[15px]',
            !isSelected && 'hover:bg-choice-fill-hover',
            FORCED_EDGE_CLASS_NAME
        )}
        onClick={onSelect}
    >
        <span
            className={cn(
                'flex justify-between gap-2 text-xs leading-4',
                isSelected ? 'text-choice' : 'text-text-secondary group-hover/model-row:text-choice'
            )}
        >
            <span>{model.displayName}</span>
            <span className="text-caption leading-[14px] text-text-tertiary">{model.downloadSize}</span>
        </span>
        <span className="text-text-tertiary">{describeTier(model)}</span>
        {model.licenceNotice === undefined ? null : (
            <span className="mt-1 text-caption leading-[15px] text-text-tertiary">{model.licenceNotice}</span>
        )}
    </Button>
);

const ModelMenuFoot = ({ source, engine, onLoad, onClose }: ModelMenuContentProps): ReactElement => {
    if (engine.state === 'loading') {
        return (
            <FootLine>
                <p className="min-w-0 flex-1">Loading, {engine.percent}%</p>
            </FootLine>
        );
    }
    if (source.backend === 'none') {
        return (
            <FootLine>
                <p className="min-w-0 flex-1">{source.reason}</p>
                {source.retryCheck === undefined ? null : (
                    <Button
                        type="button"
                        size="bar"
                        disabled={source.retryCheck.disabled}
                        title={
                            source.retryCheck.disabled
                                ? source.retryCheck.disabledTitle
                                : 'Check graphics card availability again'
                        }
                        onClick={source.retryCheck.onRetry}
                    >
                        Check again
                    </Button>
                )}
            </FootLine>
        );
    }
    if (source.backend === 'cloud') {
        return <HostedFoot hostedName={source.hostedName} engine={engine} onLoad={onLoad} onClose={onClose} />;
    }
    if (engine.state === 'loaded') {
        return (
            <FootLine>
                <p className="min-w-0 flex-1 wrap-anywhere">{describeLoadedModel(engine.modelId)}</p>
                <UnloadKey onClose={onClose} />
            </FootLine>
        );
    }
    return <DownloadOffer source={source} failure={engine.failure} onLoad={onLoad} />;
};

type HostedFootProps = {
    hostedName: string;
    engine: Exclude<ModelMenuEngine, { state: 'loading' }>;
    onLoad: () => void;
    onClose: () => void;
};

const HostedFoot = ({ hostedName, engine, onLoad, onClose }: HostedFootProps): ReactElement => {
    const failure = engine.state === 'unloaded' ? engine.failure : undefined;

    return (
        <FootLine>
            {failure === undefined ? null : <FailureReason message={failure.message} />}
            <p className="min-w-0 flex-1">
                <span className="block wrap-anywhere text-text-secondary">{hostedName}</span>
                Configured credentials are verified on the first request.
            </p>
            {failure === undefined ? null : (
                <Button type="button" size="bar" onClick={() => onLoad()}>
                    Retry
                </Button>
            )}
            {engine.state === 'loaded' ? <UnloadKey onClose={onClose} /> : null}
        </FootLine>
    );
};

const FailureReason = ({ message }: { message: string }): ReactElement => (
    <p role="alert" className="basis-full text-destructive">
        {message}
    </p>
);

type DownloadOfferProps = {
    source: LocalModelSource;
    failure: LoadFailure | undefined;
    onLoad: (modelId: string) => void;
};

const DownloadOffer = ({ source, failure, onLoad }: DownloadOfferProps): ReactElement => {
    const { offeredModels, machineMemory, selectedModelId } = source;
    const reason = failure === undefined ? null : <FailureReason message={failure.message} />;
    if (offeredModels.length === 0) {
        return (
            <FootLine>
                {reason}
                <p className="basis-full">{describeNoFittingModel(machineMemory)}</p>
            </FootLine>
        );
    }
    const selectedModel = offeredModels.find((model) => model.id === selectedModelId);
    let keyLabel = `Download and load ${selectedModel?.displayName ?? 'Model'}`;
    if (failure?.retryModelId === selectedModelId) {
        keyLabel = 'Retry';
    }

    return (
        <>
            <DownloadConsent model={selectedModel} />
            <FootLine>
                {reason ?? <p className="min-w-0 flex-1">Runs on this computer</p>}
                <Button type="button" size="bar" onClick={() => onLoad(selectedModelId)}>
                    {keyLabel}
                </Button>
            </FootLine>
        </>
    );
};

const DownloadConsent = ({ model }: { model: OfferedModel | undefined }): ReactElement => {
    const licenceNotice = model?.licenceNotice;

    return (
        <div className="px-1 pt-1">
            <p className="px-1 text-caption leading-[15px] text-text-tertiary">
                Downloads and verifies this model for private use in this browser.
                {model === undefined ? null : ` It needs ${model.ramUsage} of GPU memory.`}
                {licenceNotice === undefined
                    ? null
                    : ` ${licenceNotice} Its use follows the licence’s Acceptable Use Policy; both texts are in the legal notices.`}
            </p>
            {licenceNotice === undefined ? null : <ModelLegalLinks />}
        </div>
    );
};

const FootLine = ({ children }: { children: ReactNode }): ReactElement => (
    <Row gap={1.5} wrap justify="end" className="py-[3px] pr-[3px] pl-2 text-caption leading-[14px] text-text-tertiary">
        {children}
    </Row>
);

const UnloadKey = ({ onClose }: { onClose: () => void }): ReactElement => (
    <Button
        type="button"
        size="bar"
        onClick={() => {
            onClose();
            unloadEngine();
        }}
    >
        Unload
    </Button>
);
