import { type ReactElement, useId, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { crustStore, getCrustState } from '../../stores/crustStore';
import { setCrustParamWithAudio } from '../../useCases/crustParamBridge/setCrustParamWithAudio';
import { resetCrustPanelMeters } from '../../useCases/resetCrustPanelMeters';
import { resetCrustTruePeakIndicator } from '../../useCases/resetCrustTruePeakIndicator';
import { setCrustStreamingPreset } from '../../useCases/setCrustStreamingPreset';
import { type CrustCeilingEntry } from '../components/CrustCeilingField';
import { CrustFaderRow } from '../components/CrustFaderRow';
import { CrustLimiterView } from '../components/CrustLimiterView';
import { CrustRoutingView } from '../components/CrustRoutingView';
import { CrustWallScreen } from '../components/CrustWallScreen';
import { CRUST_HIT_AT_REST } from '../helpers/crustHitMoves';
import { getLufsTarget, type StreamingPreset } from '../helpers/crustStreamingTargets';
import { useCrustParameterGesture } from '../hooks/useCrustParameterGesture';
import { useCrustWallFeed } from '../hooks/useCrustWallFeed';

import { CrustPanelHeader, type CrustView } from './CrustPanelHeader';

// The instances map is empty until this device's first store write; the
// per-device accessors fall back to the default patch rather than crashing the
// panel (§209.1).
const defaultCrustInstances: Record<string, never> = {};

export const CrustPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // Per-device patch state (#3672): the panel renders the slice keyed by its
    // own deviceId — a second Crust instance ticking or writing elsewhere
    // cannot move this desk. Project hydration follows the Gluten pattern: the
    // store slice is re-projected from the device's persisted parameterValues
    // on mount and on every relevant project change (#3673), so commands, undo,
    // and collaborator writes that bypass this panel's setter still arrive.
    const allInstances = useStore(crustStore, defaultCrustInstances);
    const { patch } = allInstances[deviceId] ?? getCrustState(deviceId);
    // Held here rather than in the Limiter view, so that the wall's history outlives a look at Routing.
    const feed = useCrustWallFeed(deviceId);
    const [view, setView] = useState<CrustView>('limiter');
    // Where the Routing pictures' hit lies. It lasts as long as the window and is no setting of the device.
    const [hit, setHit] = useState(CRUST_HIT_AT_REST);
    const tabsId = useId();
    const panelId = useId();

    const numeric = useCrustParameterGesture(deviceId);

    function handleSetParam<TKey extends keyof CrustPatch>(
        key: TKey,
        value: CrustPatch[TKey],
        transient?: boolean,
        recordingSample = true
    ): void {
        if (typeof value === 'number') {
            if (transient === undefined) {
                numeric.start(key);
            }
            void numeric.change(key, value, { transient: transient ?? false, recordingSample });
            return;
        }
        setCrustParamWithAudio(deviceId, key, value);
    }

    const ceilingEntry: CrustCeilingEntry = {
        start: () => {
            numeric.start('ceiling');
        },
        preview: (value) => handleSetParam(CRUST_PARAM_IDS.ceiling, value, true),
        settle: () => {
            void numeric.settle('ceiling');
        },
        cancel: () => numeric.cancel('ceiling'),
    };

    async function handleSelectStreamingPreset(preset: StreamingPreset): Promise<void> {
        await setCrustStreamingPreset(deviceId, preset.id);
    }

    function handleResetPeak(): void {
        resetCrustPanelMeters(deviceId);
        resetCrustTruePeakIndicator(deviceId);
    }

    const levelReadings = (
        <>
            <CrustFaderRow
                patch={patch}
                setParam={handleSetParam}
                gestures={numeric}
                ceilingEntry={ceilingEntry}
                onResetPeak={handleResetPeak}
            />
            <CrustWallScreen
                feed={feed}
                ceilingDb={patch.ceiling}
                deltaListen={patch.deltaListen}
                targetLufs={getLufsTarget(patch.streamingPreset)}
            />
        </>
    );

    return (
        <div className="@container flex h-full min-h-0 flex-col text-foreground">
            <CrustPanelHeader
                deviceId={deviceId}
                patch={patch}
                setParam={handleSetParam}
                onSelectTarget={(preset) => {
                    void handleSelectStreamingPreset(preset);
                }}
                view={view}
                onSelectView={setView}
                tabsId={tabsId}
                panelId={panelId}
            />
            <Stack
                gap={2}
                role="region"
                aria-label="Crust controls"
                tabIndex={0}
                className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2 [&>*]:shrink-0 [scrollbar-gutter:stable]"
            >
                <div
                    role="tabpanel"
                    id={panelId}
                    aria-labelledby={getDawTabId(tabsId, view)}
                    className="flex grow flex-col gap-2"
                >
                    {view === 'routing' ? (
                        <CrustRoutingView
                            patch={patch}
                            setParam={handleSetParam}
                            sampleRate={getAudioSampleRate()}
                            hit={hit}
                            onMoveHit={setHit}
                        />
                    ) : (
                        <CrustLimiterView
                            patch={patch}
                            setParam={handleSetParam}
                            gestures={numeric}
                            sampleRate={getAudioSampleRate()}
                        >
                            {levelReadings}
                        </CrustLimiterView>
                    )}
                </div>
            </Stack>
        </div>
    );
};
