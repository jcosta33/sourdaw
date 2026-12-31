import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { getDawTabId } from '#/components/daw/DawTabStrip';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';

import { type LevainLoadFailure } from '../../models/LevainBankSummary';
import {
    createDefaultPatch,
    MIC_POSITION_DISPLAY_NAMES,
    offeredArticulations,
    type ArticulationEntry,
    type InstrumentId,
    type LevainPatch,
    type MicPositionState,
    type ReleaseTriggerConfig,
} from '../../models/LevainPatch';
import {
    defaultLevainState,
    type LevainState,
    levainStore,
    shownLoadFailure,
    updateMicPosition,
} from '../../stores/levainStore';
import { sendMicParamToEngine } from '../../useCases/levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../../useCases/levainParamBridge/setLevainParamWithAudio';
import { setMacroWithAudio } from '../../useCases/levainParamBridge/setMacroWithAudio';
import { loadInstrument } from '../../useCases/loadPreset';
import { selectLevainArticulation } from '../../useCases/selectLevainArticulation';
import { ArticulationList } from '../components/ArticulationList';
import { ExpressionPanel } from '../components/ExpressionPanel';
import { HumanizePanel } from '../components/HumanizePanel';
import { LegatoTuning } from '../components/LegatoTuning';
import { LevainHall } from '../components/LevainHall';
import { LevainMacroStrip } from '../components/LevainMacroStrip';
import { MicBlendSlider } from '../components/MicBlendSlider';
import { articulationPartClassName } from '../helpers/levainPartColours';
import { useLevainMasterGesture } from '../hooks/useLevainMasterGesture';

import { levainInstrumentName, LevainPanelHeader, type LevainTab } from './LevainPanelHeader';

const FAILURE_READINGS: Record<LevainLoadFailure['of'], string> = {
    'live-bank': 'Samples failed',
    render: 'Last render: samples failed',
};

/** What the samples and the engine are doing, in the text colour of whatever holds them. */
const LevainReadings = ({ state }: { state: LevainState }): ReactElement => {
    const { engineReady, sampleLoadProgress, loadedMicPositions } = state;
    const failure = shownLoadFailure(state);
    let samples = 'Samples ready';
    if (failure !== null) {
        samples = FAILURE_READINGS[failure.of];
    } else if (sampleLoadProgress !== null) {
        samples = `Samples ${Math.round(sampleLoadProgress * 100)}%`;
    } else if (loadedMicPositions === null) {
        samples = 'No bank';
    }

    return (
        <Row gap={3} wrap>
            <span
                role="status"
                aria-live="polite"
                aria-label="Samples"
                title={failure?.message}
                className={failure === null ? undefined : 'text-state-danger'}
            >
                {samples}
            </span>
            {/* Hidden as a whole once ready: an empty box in the row would still take its share of the gap. */}
            <span
                role="status"
                aria-live="polite"
                aria-label={engineReady ? 'Engine ready' : 'Engine loading'}
                className={engineReady ? 'sr-only' : undefined}
            >
                {engineReady ? 'Ready' : 'Engine loading'}
            </span>
        </Row>
    );
};

/** The readings, and why the samples failed when they did. */
const LevainStatus = ({ state }: { state: LevainState }): ReactElement => {
    const failure = shownLoadFailure(state);
    return (
        <Stack gap={1}>
            <div className="text-caption text-muted-foreground">
                <LevainReadings state={state} />
            </div>
            {failure === null ? null : (
                <p className="text-compact wrap-anywhere text-state-danger">{failure.message}</p>
            )}
        </Stack>
    );
};

const LevainSection = ({
    title,
    className,
    children,
}: {
    title: string;
    className?: string;
    children: ReactNode;
}): ReactElement => {
    const headingId = useId();
    return (
        <Stack as="section" gap={2} aria-labelledby={headingId} className={className}>
            <h3 id={headingId} className="text-xs text-text-secondary">
                {title}
            </h3>
            {children}
        </Stack>
    );
};

const LevainArticulations = ({ deviceId, state }: { deviceId: string; state: LevainState }): ReactElement => {
    const { patch, currentArticulationDisplay } = state;
    const enabled = offeredArticulations(patch.articulations);
    if (enabled.length === 0) {
        return (
            <p className="text-compact text-muted-foreground" role="status">
                {state.sampleLoadProgress === null ? 'No articulations available.' : 'Loading articulations…'}
            </p>
        );
    }

    // A saved patch can name an articulation this instrument doesn't offer, and then no choice in the list is on.
    const currentIsOffered = enabled.some((articulation) => articulation.type === patch.currentArticulation);
    return (
        <>
            {currentIsOffered ? null : (
                <p className="text-compact text-muted-foreground">
                    {currentArticulationDisplay
                        ? `${currentArticulationDisplay} (unavailable)`
                        : 'The selected articulation is unavailable.'}
                </p>
            )}
            <ArticulationList
                articulations={patch.articulations}
                current={patch.currentArticulation}
                grid
                onSelect={(type) => {
                    void selectLevainArticulation(deviceId, type);
                }}
            />
        </>
    );
};

function useLevainMicSelection(deviceId: string, patch: LevainPatch, bank: LevainState['loadedMicPositions']) {
    const [selection, setSelection] = useState<{
        deviceId: string;
        instrumentId: InstrumentId;
        bank: LevainState['loadedMicPositions'];
        index: number;
    } | null>(null);

    // Keep null slots so the visible controls retain the engine's original mic indices.
    const positions =
        bank?.map((type, index): MicPositionState | null => {
            const mic = patch.micPositions[index];
            return type && mic ? { ...mic, type, name: MIC_POSITION_DISPLAY_NAMES[type] } : null;
        }) ?? [];
    let selectedIndex = null;
    if (
        selection?.deviceId === deviceId &&
        selection.instrumentId === patch.instrumentId &&
        selection.bank === bank &&
        positions[selection.index]
    ) {
        selectedIndex = selection.index;
    } else if (selection !== null) {
        // An old selection must not revive when its former device or bank returns.
        setSelection(null);
    }

    return {
        positions,
        selectedIndex,
        select: (index: number) => setSelection({ deviceId, instrumentId: patch.instrumentId, bank, index }),
    };
}

const LevainMics = ({
    deviceId,
    mics,
    loading,
}: {
    deviceId: string;
    mics: ReturnType<typeof useLevainMicSelection>;
    loading: boolean;
}): ReactElement => {
    const visibleMicCount = mics.positions.filter((mic) => mic !== null).length;
    const selectedMic = mics.selectedIndex === null ? null : mics.positions[mics.selectedIndex];
    return (
        <Stack gap={2}>
            <Row gap={2} wrap>
                <DawReadoutRow
                    label="Selected mic"
                    value={selectedMic?.name ?? (visibleMicCount === 0 ? 'No loaded mic' : 'No mic selected')}
                />
                <DawReadoutRow label="Mics" value={`${visibleMicCount} mic${visibleMicCount === 1 ? '' : 's'}`} />
            </Row>
            {visibleMicCount === 0 ? (
                <p className="text-compact text-muted-foreground" role="status">
                    {loading ? 'Loading microphones…' : 'No microphones available.'}
                </p>
            ) : (
                <MicBlendSlider
                    micPositions={mics.positions}
                    selectedMicIndex={mics.selectedIndex}
                    onSelectMic={mics.select}
                    showFull
                    onSendMicParam={(index, name, value) => sendMicParamToEngine(deviceId, index, name, value)}
                    onUpdateMicPosition={(index, partial) => updateMicPosition(deviceId, index, partial)}
                />
            )}
        </Stack>
    );
};

const LevainMaster = ({
    deviceId,
    master,
}: {
    deviceId: string;
    master: ReturnType<typeof useLevainMasterGesture>;
}): ReactElement => {
    return (
        <Stack align="center" gap={1} className="w-fit">
            <RotaryKnob
                key={deviceId}
                value={master.displayedValue}
                onChange={master.change}
                gestureAuthority={master.authority}
                onGestureCancel={master.cancel}
                paramId="masterGain"
                min={0}
                max={2}
                step={0.01}
                defaultValue={0.8}
                size="md"
                tone="amber"
                label="Master"
                aria-label="Master"
            />
            <span className="font-mono text-caption text-foreground/85">
                {(master.displayedValue * 100).toFixed(0)}%
            </span>
        </Stack>
    );
};

const LevainTails = ({
    deviceId,
    releaseTriggers,
}: {
    deviceId: string;
    releaseTriggers: ReleaseTriggerConfig;
}): ReactElement => {
    return (
        <Row wrap gap={3}>
            <DawPluginChip
                active={releaseTriggers.enabled}
                tone="amber"
                size="sm"
                onClick={() =>
                    setLevainParamWithAudio(deviceId, 'releaseTriggers', {
                        ...releaseTriggers,
                        enabled: !releaseTriggers.enabled,
                    })
                }
            >
                Release tails
            </DawPluginChip>
            <DawPluginChip
                active={releaseTriggers.dynamicScale}
                tone="amber"
                size="sm"
                onClick={() =>
                    setLevainParamWithAudio(deviceId, 'releaseTriggers', {
                        ...releaseTriggers,
                        dynamicScale: !releaseTriggers.dynamicScale,
                    })
                }
            >
                Dynamic tails
            </DawPluginChip>
        </Row>
    );
};

// A bank still sounding after the patch moved on keeps its own instrument's names and order.
function hallArticulations(patch: LevainPatch, picturedId: InstrumentId): readonly ArticulationEntry[] {
    if (picturedId === patch.instrumentId) {
        return patch.articulations;
    }

    const pictured = createDefaultPatch(picturedId).articulations;
    const listed = new Set(pictured.map((entry) => entry.type));
    return [...pictured, ...patch.articulations.filter((entry) => !listed.has(entry.type))];
}

const LevainStageHall = ({ deviceId, state }: { deviceId: string; state: LevainState }): ReactElement => {
    const { patch, loadedBank } = state;
    const picturedId = loadedBank?.instrumentId ?? patch.instrumentId;
    return (
        <LevainHall
            bank={loadedBank}
            instrumentName={levainInstrumentName(picturedId)}
            articulations={hallArticulations(patch, picturedId)}
            offered={offeredArticulations(patch.articulations)}
            currentArticulation={patch.currentArticulation}
            dynamics={patch.macros[0]}
            loadProgress={state.loadedBankSounds ? null : state.sampleLoadProgress}
            loadFailure={shownLoadFailure(state)}
            status={<LevainReadings state={state} />}
            onChooseArticulation={(type) => {
                void selectLevainArticulation(deviceId, type);
            }}
        />
    );
};

const LevainStage = ({
    deviceId,
    state,
    mics,
    master,
}: {
    deviceId: string;
    state: LevainState;
    mics: ReturnType<typeof useLevainMicSelection>;
    master: ReturnType<typeof useLevainMasterGesture>;
}): ReactElement => {
    const { patch, loadedMicPositions } = state;
    return (
        <>
            <div className="grid grid-cols-[minmax(0,792px)] items-start gap-x-6 gap-y-4 @min-[56rem]/levain:grid-cols-[minmax(0,792px)_352px]">
                <LevainStageHall deviceId={deviceId} state={state} />
                <Stack gap={4}>
                    <LevainSection title="Articulations">
                        <LevainArticulations deviceId={deviceId} state={state} />
                    </LevainSection>
                    <LevainSection title="Legato" className={articulationPartClassName('legato')}>
                        <LegatoTuning
                            config={patch.legato}
                            onChange={(partial) =>
                                setLevainParamWithAudio(deviceId, 'legato', { ...patch.legato, ...partial })
                            }
                        />
                    </LevainSection>
                </Stack>
            </div>
            <LevainMacroStrip
                macros={patch.macros}
                labels={patch.macroLabels}
                onMacroChange={(macro, value) => setMacroWithAudio(deviceId, macro, value)}
                spaceAvailable={loadedMicPositions?.includes('room') ?? false}
                compact
            />
            <LevainSection title="Mics">
                <LevainMics deviceId={deviceId} mics={mics} loading={state.sampleLoadProgress !== null} />
            </LevainSection>
            <LevainSection title="Output">
                <LevainMaster deviceId={deviceId} master={master} />
            </LevainSection>
        </>
    );
};

const LevainPlaying = ({ deviceId, patch }: { deviceId: string; patch: LevainPatch }): ReactElement => {
    return (
        <>
            <LevainSection title="Expression">
                <ExpressionPanel
                    expression={patch.expression}
                    onChangeExp={(partial) =>
                        setLevainParamWithAudio(deviceId, 'expression', { ...patch.expression, ...partial })
                    }
                />
            </LevainSection>
            <LevainSection title="Humanize">
                <HumanizePanel
                    config={patch.humanize}
                    onChange={(partial) =>
                        setLevainParamWithAudio(deviceId, 'humanize', { ...patch.humanize, ...partial })
                    }
                />
            </LevainSection>
            <LevainTails deviceId={deviceId} releaseTriggers={patch.releaseTriggers} />
        </>
    );
};

export const LevainPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const instances = useStore(levainStore, {});
    const state = instances[deviceId] ?? defaultLevainState;
    const [tab, setTab] = useState<LevainTab>('Stage');
    const tabsId = useId();
    const panelId = useId();
    const { patch, loadedMicPositions } = state;
    const master = useLevainMasterGesture(deviceId, tab === 'Stage', patch.masterGain, loadedMicPositions);
    const mics = useLevainMicSelection(deviceId, patch, loadedMicPositions);

    return (
        <Stack as="section" aria-label="Levain editor" className="h-full min-h-0 min-w-0">
            <LevainPanelHeader
                onChooseInstrument={(id, name) => {
                    void loadInstrument(deviceId, id, name);
                }}
                instrumentId={patch.instrumentId}
                tab={tab}
                tabsId={tabsId}
                panelId={panelId}
                onSelectTab={setTab}
            />
            {tab === 'Playing' ? (
                <div className="device-window-content shrink-0 pt-3.5">
                    <LevainStatus state={state} />
                </div>
            ) : null}
            <div
                key={tab}
                id={panelId}
                role="tabpanel"
                aria-labelledby={getDawTabId(tabsId, tab)}
                tabIndex={0}
                className="device-window-scroller @container/levain min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scroll-py-2 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid"
            >
                <Stack gap={4} className="device-window-content py-3.5">
                    {tab === 'Stage' ? (
                        <LevainStage deviceId={deviceId} state={state} mics={mics} master={master} />
                    ) : (
                        <LevainPlaying deviceId={deviceId} patch={patch} />
                    )}
                </Stack>
            </div>
        </Stack>
    );
};
