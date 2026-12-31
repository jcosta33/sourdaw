import { type ReactElement, useState } from 'react';

import { DawPickButton } from '#/components/daw/DawPickButton';
import { DawStatusDot } from '#/components/daw/DawStatusDot';
import { Popover, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { type LlmEngineStatus, llmStatusStore } from '#/modules/AiRuntime/stores';
import { initEngine, isLlmAvailable } from '#/modules/AiRuntime/useCases';

import { describeAnsweringTurn, getModelName, type ModelControl, useModelControl } from '../../hooks/useModelControl';

import { ModelMenu, type ModelMenuEngine } from './ModelMenu';

type SlotView = {
    value: string;
    title?: string;
    /** Read out by a live region while a turn is answering. */
    announcement?: string;
    hasFailed?: boolean;
    /** Absent while the key is disabled, so there is no menu to open. */
    menu?: { label: string; engine: ModelMenuEngine };
};

type FailedStatus = Extract<LlmEngineStatus, { state: 'error' }>;

const idleStatus: LlmEngineStatus = { state: 'idle' };

const SETUP_MENU: SlotView['menu'] = { label: 'AI Model Setup', engine: { state: 'unloaded' } };

/** The menu's right edge stands past the slot, over the Think key and the gap before it. */
const MENU_ALIGN_OFFSET = -72;

// Under 97px "Model None" no longer fits, so the word is only read out.
const TRIGGER_CLASS_NAME = 'w-full @max-[97px]:[&>[data-slot=pick-label]]:sr-only';

function loadModel(modelId?: string): void {
    if (isLlmAvailable()) {
        void initEngine(modelId, { webLlmDownloadConsent: true });
    }
}

function getIdleValue({ backend, hostedProviderStatus }: ModelControl): string {
    if (backend !== 'cloud') {
        return 'None';
    }
    return hostedProviderStatus?.model ?? 'None';
}

function getFailedView(status: FailedStatus, { backend, failure }: ModelControl): SlotView {
    let label = 'AI Model Retry';
    if (status.refusal !== undefined && backend === 'webllm') {
        label = 'AI Model Refused';
    }
    const menu: SlotView['menu'] = { label, engine: { state: 'unloaded', failure } };

    return { value: 'None', title: status.message, hasFailed: true, menu };
}

function getSlotView(status: LlmEngineStatus, control: ModelControl): SlotView {
    if (control.backend === 'none') {
        if (control.unavailable.isChecking) {
            return { value: 'Checking…' };
        }
        return { value: 'None', menu: SETUP_MENU };
    }

    switch (status.state) {
        case 'idle':
            return { value: getIdleValue(control), menu: SETUP_MENU };
        case 'loading': {
            const percent = Math.round(status.progress * 100);
            const menu: SlotView['menu'] = { label: 'AI Model Status', engine: { state: 'loading', percent } };

            return { value: `${percent}%`, title: status.text, menu };
        }
        case 'ready': {
            const engine: ModelMenuEngine = { state: 'loaded', modelId: status.modelId };

            return { value: getModelName(status), menu: { label: 'AI Model Status', engine } };
        }
        case 'generating': {
            const answering = describeAnsweringTurn(status);

            return { value: getModelName(status), title: answering, announcement: answering };
        }
        case 'error':
            return getFailedView(status, control);
    }
}

/** The composer's model field: the model in use now, opening the model menu. */
export function ModelSlot(): ReactElement {
    const [isOpen, setIsOpen] = useState(false);
    const status = useStore(llmStatusStore, idleStatus);
    const control = useModelControl(status);
    const { value, title, announcement, hasFailed, menu } = getSlotView(status, control);
    const isDisabled = menu === undefined;
    // A disabled key takes no pointer, so its hover text also stands on the cell round it.
    const cellTitle = isDisabled ? title : undefined;

    return (
        <div className="@container relative w-full min-w-0" title={cellTitle}>
            <Popover open={isOpen && !isDisabled} onOpenChange={setIsOpen}>
                <PopoverTrigger asChild>
                    <DawPickButton
                        size="slot"
                        inlineLabel="Model"
                        aria-label={`Model: ${value}`}
                        title={title}
                        disabled={isDisabled}
                        className={TRIGGER_CLASS_NAME}
                    >
                        {hasFailed ? (
                            <DawStatusDot
                                tone="danger"
                                aria-hidden="true"
                                className="mr-1.5 inline-block align-middle forced-colors:bg-[CanvasText]"
                            />
                        ) : null}
                        {value}
                    </DawPickButton>
                </PopoverTrigger>
                {menu === undefined ? null : (
                    <ModelMenu
                        label={menu.label}
                        engine={menu.engine}
                        source={control.menuSource}
                        alignOffset={MENU_ALIGN_OFFSET}
                        onClose={() => setIsOpen(false)}
                        onLoad={(modelId) => {
                            setIsOpen(false);
                            loadModel(modelId);
                        }}
                    />
                )}
            </Popover>
            <span role="status" className="sr-only">
                {announcement}
            </span>
        </div>
    );
}
