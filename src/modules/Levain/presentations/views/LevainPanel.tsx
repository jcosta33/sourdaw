import { type ReactElement, useId, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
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
import { loadInstrument } from '../../useCases/loadPreset';
import { selectLevainArticulation } from '../../useCases/selectLevainArticulation';
import { LevainArticulationColumn } from '../components/LevainArticulationColumn';
import { LevainDynamicsRow } from '../components/LevainDynamicsRow';
import { LevainHall } from '../components/LevainHall';
import { LevainHumanizeRow } from '../components/LevainHumanizeRow';
import { LevainLegatoControls } from '../components/LevainLegatoControls';
import { LevainPlayGroup, LevainShapeGroup, LevainSpaceKnob } from '../components/LevainMacroKnobs';
import { LevainMicGroup } from '../components/LevainMicGroup';
import { LevainOutputGroup } from '../components/LevainOutputGroup';
import { LevainStrip } from '../components/LevainStripGroup';
import { LevainVibratoRow } from '../components/LevainVibratoRow';
import { useLevainMacroGestures } from '../hooks/useLevainMacroGestures';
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

/** The column beside the hall: the articulations, and under them what happens between held notes. */
const LevainStageSide = ({ deviceId, state }: { deviceId: string; state: LevainState }): ReactElement => {
    const { patch, loadedBank } = state;
    return (
        <div className="flex max-w-[352px] min-w-0 flex-col">
            <LevainArticulationColumn
                // A bank still sounding after the patch moved on records another instrument's articulations.
                bank={loadedBank?.instrumentId === patch.instrumentId ? loadedBank : null}
                instrumentName={levainInstrumentName(patch.instrumentId)}
                articulations={patch.articulations}
                current={patch.currentArticulation}
                currentDisplay={state.currentArticulationDisplay}
                dynamics={patch.macros[0]}
                loading={state.sampleLoadProgress !== null}
                onSelect={(type) => {
                    void selectLevainArticulation(deviceId, type);
                }}
            />
            <div className="min-h-3.5 flex-1" />
            <div aria-hidden="true" className="daw-groove-x mb-3.5 h-0.5" />
            <LevainLegatoControls
                config={patch.legato}
                recordedSlurs={loadedBank?.recordedSlurs ?? false}
                onChange={(partial) => setLevainParamWithAudio(deviceId, 'legato', { ...patch.legato, ...partial })}
            />
        </div>
    );
};

type LevainStageProps = {
    deviceId: string;
    state: LevainState;
    mics: ReturnType<typeof useLevainMicSelection>;
    macros: ReturnType<typeof useLevainMacroGestures>;
    master: ReturnType<typeof useLevainMasterGesture>;
};

const LevainStageStrip = ({ deviceId, state, mics, macros, master }: LevainStageProps): ReactElement => {
    const { patch, loadedMicPositions } = state;
    const macroProps = {
        macros: macros.displayedMacros,
        labels: patch.macroLabels,
        onMacroChange: macros.change,
        gestureAuthority: macros.authority,
        onGestureCancel: macros.cancel,
    };
    return (
        <LevainStrip>
            <LevainPlayGroup {...macroProps} vibratoDepthMax={patch.expression.vibratoDepthMax} />
            <LevainShapeGroup {...macroProps} />
            <LevainMicGroup
                deviceId={deviceId}
                positions={mics.positions}
                selectedIndex={mics.selectedIndex}
                loading={state.sampleLoadProgress !== null}
                onSelectMic={mics.select}
                onSendMicParam={(index, name, value) => sendMicParamToEngine(deviceId, index, name, value)}
                onUpdateMicPosition={(index, partial) => updateMicPosition(deviceId, index, partial)}
            >
                <LevainSpaceKnob {...macroProps} available={loadedMicPositions?.includes('room') ?? false} />
            </LevainMicGroup>
            <LevainOutputGroup deviceId={deviceId} master={master} />
        </LevainStrip>
    );
};

const LevainStage = (props: LevainStageProps): ReactElement => (
    <>
        <div className="device-window-content pt-3.5">
            <div className="grid grid-cols-[minmax(0,792px)] gap-x-6 gap-y-3.5 @min-[56rem]/levain:grid-cols-[minmax(0,792px)_352px]">
                <div className="min-w-0 self-start">
                    <LevainStageHall deviceId={props.deviceId} state={props.state} />
                </div>
                <LevainStageSide deviceId={props.deviceId} state={props.state} />
            </div>
        </div>
        <div aria-hidden="true" className="daw-groove-x mt-3.5 h-0.5 shrink-0" />
        <div className="device-window-content">
            <LevainStageStrip {...props} />
        </div>
    </>
);

const LevainPlayingGroove = (): ReactElement => <div aria-hidden="true" className="daw-groove-x h-0.5 shrink-0" />;

const LevainPlaying = ({ deviceId, patch }: { deviceId: string; patch: LevainPatch }): ReactElement => {
    const { expression, releaseTriggers, legato, humanize } = patch;
    const writeExpression = (partial: Partial<LevainPatch['expression']>): void => {
        setLevainParamWithAudio(deviceId, 'expression', { ...expression, ...partial });
    };
    return (
        <>
            <LevainDynamicsRow
                articulation={patch.currentArticulation}
                dynamics={patch.macros[0]}
                expression={expression}
                releaseTriggers={releaseTriggers}
                legato={legato}
                onChangeExpression={writeExpression}
                onChangeReleaseTriggers={(partial) =>
                    setLevainParamWithAudio(deviceId, 'releaseTriggers', { ...releaseTriggers, ...partial })
                }
                onChangeLegato={(partial) => setLevainParamWithAudio(deviceId, 'legato', { ...legato, ...partial })}
            />
            <LevainPlayingGroove />
            <LevainVibratoRow knob={patch.macros[2]} expression={expression} onChange={writeExpression} />
            <LevainPlayingGroove />
            <LevainHumanizeRow
                config={humanize}
                onChange={(partial) => setLevainParamWithAudio(deviceId, 'humanize', { ...humanize, ...partial })}
            />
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
    const macros = useLevainMacroGestures(deviceId, tab === 'Stage', patch.macros);
    const master = useLevainMasterGesture(deviceId, tab === 'Stage', patch.masterGain, loadedMicPositions);
    const mics = useLevainMicSelection(deviceId, patch, loadedMicPositions);

    return (
        <Stack as="section" aria-label="Levain editor" className="h-full min-h-0 min-w-0">
            <LevainPanelHeader
                onChooseInstrument={(id, name) => {
                    void loadInstrument(deviceId, id, name);
                }}
                instrumentId={patch.instrumentId}
                sampleLoadProgress={state.sampleLoadProgress}
                loadedMicPositions={state.loadedMicPositions}
                loadFailure={shownLoadFailure(state)}
                tab={tab}
                tabsId={tabsId}
                panelId={panelId}
                onSelectTab={setTab}
            />
            {tab === 'Playing' ? (
                <div className="device-window-content shrink-0 pt-1.5">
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
                {tab === 'Stage' ? (
                    <LevainStage deviceId={deviceId} state={state} mics={mics} macros={macros} master={master} />
                ) : (
                    <Stack gap={3} className="device-window-content py-2">
                        <LevainPlaying deviceId={deviceId} patch={patch} />
                    </Stack>
                )}
            </div>
        </Stack>
    );
};
