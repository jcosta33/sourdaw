/**
 * Top-level Crumbs panel view.
 * Composes the window's title row, the knob strip and the sample stage under it.
 */

import { type ReactElement, useId } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { defaultCrumbsState, crumbsStore } from '../../stores/crumbsStore';
import { switchCrumbsMode } from '../../useCases/setCrumbsMode';
import { setCrumbsParamWithAudio } from '../../useCases/setCrumbsParamWithAudio';
import { updateVoiceStack } from '../../useCases/voiceStacking';
import { CrumbsControls } from '../components/CrumbsControls';
import { useCrumbsFileDrop } from '../hooks/useCrumbsFileDrop';
import { useCrumbsPanelSetup } from '../hooks/useCrumbsPanelSetup';

import { CrumbsPanelHeader } from './CrumbsPanelHeader';
import { CrumbsSampleStage } from './CrumbsSampleStage';

export const CrumbsPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // §209.1 — Typed defaults instead of non-null assertion on live values.
    const state = useStoreSelector(crumbsStore, (s) => s?.[deviceId] ?? defaultCrumbsState);
    const { isDragOver, dropFeedback, dropHandlers } = useCrumbsFileDrop(deviceId);
    const tabsId = useId();
    const panelId = useId();
    useCrumbsPanelSetup(deviceId);

    if (!state) {
        return <div className="h-full" />;
    }

    const { activeSample, mode, envelope, filterCutoff, filterResonance, masterGain, tune, pan, voiceStack } = state;

    return (
        <div
            role="region"
            aria-label="Crumbs controls"
            className="@container/crumbs relative flex h-full min-h-0 min-w-0 flex-col"
            {...dropHandlers}
        >
            {isDragOver ? (
                <Row
                    justify="center"
                    className="pointer-events-none absolute inset-0 z-10 border-2 border-dashed border-[var(--color-accent-lavender)] bg-[var(--color-accent-lavender)]/5"
                >
                    <span className="text-sm font-medium text-[var(--color-accent-lavender)]">Drop sample here</span>
                </Row>
            ) : null}
            <CrumbsPanelHeader
                fileName={activeSample?.fileName ?? null}
                mode={mode}
                tabsId={tabsId}
                panelId={panelId}
                onModeChange={(nextMode) => switchCrumbsMode(deviceId, nextMode)}
            />
            {dropFeedback ? (
                <p role="alert" className="shrink-0 px-3 py-1 text-xs text-state-danger">
                    {dropFeedback === 'unsupported'
                        ? 'File drops require the desktop app. Use the sample browser to load audio.'
                        : 'Could not load the sample. Try another audio file.'}
                </p>
            ) : null}
            <Stack
                as="section"
                aria-label="Sampler controls and sample details"
                tabIndex={0}
                className="device-window-scroller min-h-0 min-w-0 flex-1 scroll-py-2 overflow-y-auto overscroll-contain focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border-focus"
            >
                <Stack shrink={false} className="device-window-content">
                    <CrumbsControls
                        mode={mode}
                        envelope={envelope}
                        filterCutoff={filterCutoff}
                        filterResonance={filterResonance}
                        masterGain={masterGain}
                        tune={tune}
                        pan={pan}
                        voiceStack={voiceStack}
                        onParamChange={(paramId, value, isTransient) =>
                            setCrumbsParamWithAudio(deviceId, paramId, value, isTransient)
                        }
                        onStackChange={(updates, isTransient) => updateVoiceStack(deviceId, updates, isTransient)}
                    />
                </Stack>
                <div aria-hidden="true" className="daw-groove-x h-0.5 shrink-0" />
                <CrumbsSampleStage
                    deviceId={deviceId}
                    panelId={panelId}
                    tabId={getDawTabId(tabsId, mode)}
                    state={state}
                />
            </Stack>
        </div>
    );
};
