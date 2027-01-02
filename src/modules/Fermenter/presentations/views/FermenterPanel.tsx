import { type ReactElement, type RefObject, useRef } from 'react';

import { X } from 'lucide-react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { getEditedLayerIndex } from '../../models/FermenterLayerCount';
import { type FermenterPatch } from '../../models/FermenterPatch';
import { getFermenterState } from '../../stores/fermenterStore';
import { FERMENTER_PRESETS } from '../../useCases/fermenterQueries/helpers';
import { randomizeFermenterPatch } from '../../useCases/randomizeFermenterPatch';
import { EffectsSection } from '../components/EffectsSection';
import { EngineRow } from '../components/EngineRow';
import { EnvelopeSection } from '../components/EnvelopeSection';
import { FilterSection } from '../components/FilterSection';
import { LayerDisplay } from '../components/LayerDisplay';
import { LayerStack } from '../components/LayerStack';
import { LfoSection } from '../components/LfoSection';
import { MacroReachContext } from '../components/MacroReachContext';
import { MacroRig } from '../components/MacroRig';
import { ModulationSection } from '../components/ModulationSection';
import { OscillatorDisplay } from '../components/OscillatorDisplay';
import { OutputReadouts } from '../components/OutputReadouts';
import { PatchHeader } from '../components/PatchHeader';
import { PresetBrowser } from '../components/PresetBrowser';
import { type FermenterSection } from '../components/SectionNav';
import { SectionRow } from '../components/SectionRow';
import { SignalFlowView } from '../components/SignalFlowView';
import { SourceRow } from '../components/SourceRow';
import { WarpSection } from '../components/WarpSection';
import { XYPad } from '../components/XYPad';
import { useKeepTabFocus } from '../hooks/useKeepTabFocus';
import { type useSignalFlowJump } from '../hooks/useSignalFlowJump';

import { FermenterDeviceContext } from './FermenterDeviceContext';
import { fermenterMacroReach } from './fermenterMacroReach';
import { MacroReachKnob } from './MacroReachKnob';
import { SpectrumSection } from './SpectrumSection';
import { TransformPad } from './TransformPad';
import { useFermenterPanel, type FermenterPanelModel } from './useFermenterPanel';

/** A focusable panel's ring, inside its own box, in place of the browser's. */
const PANEL_FOCUS_CLASS_NAME =
    'focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:-outline-offset-2';

export { randomizeFermenterPatch as randomizePatch };

/**
 * The engine row, the picture of the sound, the row from Source to Noise, then warp and audio-rate
 * modulation. The picture takes the height the others leave.
 */
type SectionTabProps = {
    deviceId: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

function OscillatorTab({ deviceId, patch, onParam }: SectionTabProps): ReactElement {
    return (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                <EngineRow
                    activeLayer={getEditedLayerIndex(patch.activeLayer)}
                    numLayers={patch.numLayers}
                    engine={patch.oscEngine}
                    onLayerChange={(value) => onParam('activeLayer', value)}
                    onEngineChange={(value) => onParam('oscEngine', value)}
                />
                <OscillatorDisplay deviceId={deviceId} patch={patch} onParam={onParam} />
            </div>
            <SourceRow rotaryKnob={MacroReachKnob} patch={patch} onParam={onParam} />
            <div aria-hidden="true" className="daw-groove-x h-0.5" />
            <WarpSection
                warpMode={patch.warpMode}
                warpAmount={patch.warpAmount}
                audioModRate={patch.audioModRate}
                audioModDepth={patch.audioModDepth}
                audioModTarget={patch.audioModTarget}
                onParam={onParam}
            />
        </div>
    );
}

function LayersTab({ deviceId, patch, onParam }: SectionTabProps): ReactElement {
    return (
        <LayerStack
            rotaryKnob={MacroReachKnob}
            numLayers={patch.numLayers}
            activeLayer={getEditedLayerIndex(patch.activeLayer)}
            layerLevel={patch.layerLevel}
            layerPan={patch.layerPan}
            currentEngine={patch.oscEngine}
            onActiveLayerChange={(value) => onParam('activeLayer', value)}
            onNumLayersChange={(value) => onParam('numLayers', value)}
            onLevelChange={(value) => onParam('layerLevel', value)}
            onPanChange={(value) => onParam('layerPan', value)}
            display={<LayerDisplay deviceId={deviceId} patch={patch} />}
        />
    );
}

function FilterTab({ deviceId, patch, onParam }: SectionTabProps): ReactElement {
    return (
        <FilterSection
            rotaryKnob={MacroReachKnob}
            model={patch.filterModel}
            cutoff={patch.filterCutoff}
            resonance={patch.filterResonance}
            mode={patch.filterMode}
            envAmount={patch.filterEnvAmount}
            drive={patch.filterDrive}
            keytrack={patch.filterKeytrack}
            onModelChange={(value) => onParam('filterModel', value)}
            onCutoffChange={(value) => onParam('filterCutoff', value)}
            onResonanceChange={(value) => onParam('filterResonance', value)}
            readPatchValue={(key) => getFermenterState(deviceId).patch[key]}
            onModeChange={(value) => onParam('filterMode', value)}
            onEnvAmountChange={(value) => onParam('filterEnvAmount', value)}
            onDriveChange={(value) => onParam('filterDrive', value)}
            onKeytrackChange={(value) => onParam('filterKeytrack', value)}
        />
    );
}

function EnvelopeTab({ deviceId, patch, onParam }: SectionTabProps): ReactElement {
    return (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <EnvelopeSection
                rotaryKnob={MacroReachKnob}
                ampA={patch.ampAttack}
                ampD={patch.ampDecay}
                ampS={patch.ampSustain}
                ampR={patch.ampRelease}
                filterA={patch.filterAttack}
                filterD={patch.filterDecay}
                filterS={patch.filterSustain}
                filterR={patch.filterRelease}
                onAmpChange={(key, value) => onParam(key, value)}
                onFilterChange={(key, value) => onParam(key, value)}
                readPatchValue={(key) => getFermenterState(deviceId).patch[key]}
            />
            <div aria-hidden="true" className="daw-groove-x h-0.5" />
            <LfoSection
                rotaryKnob={MacroReachKnob}
                rate={patch.lfoRate}
                shape={patch.lfoShape}
                pitchAmount={patch.lfoPitchAmount}
                filterAmount={patch.lfoFilterAmount}
                onRateChange={(value) => onParam('lfoRate', value)}
                onShapeChange={(value) => onParam('lfoShape', value)}
                onPitchAmountChange={(value) => onParam('lfoPitchAmount', value)}
                onFilterAmountChange={(value) => onParam('lfoFilterAmount', value)}
            />
        </div>
    );
}

function ModulationTab({ patch, onParam }: SectionTabProps): ReactElement {
    return <ModulationSection rotaryKnob={MacroReachKnob} patch={patch} onParam={onParam} />;
}

function EffectsTab({
    deviceId,
    patch,
    onParam,
    flow,
}: SectionTabProps & { flow: ReturnType<typeof useSignalFlowJump> }): ReactElement {
    return (
        <EffectsSection
            initialEffect={flow.initialEffect}
            rotaryKnob={MacroReachKnob}
            {...patch}
            onParam={onParam}
            readPatchValue={(key) => getFermenterState(deviceId).patch[key]}
        />
    );
}

function SectionContent({
    section,
    deviceId,
    patch,
    onParam,
    flow,
}: {
    section: FermenterSection;
    deviceId: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
    flow: ReturnType<typeof useSignalFlowJump>;
}): ReactElement | null {
    if (section === 'layers') {
        return <LayersTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    if (section === 'flow') {
        return <SignalFlowView patch={patch} onOpen={flow.openDestination} />;
    }

    if (section === 'spectrum') {
        return <SpectrumSection deviceId={deviceId} />;
    }

    if (section === 'scene') {
        return null;
    }

    if (section === 'osc') {
        return <OscillatorTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    if (section === 'filter') {
        return <FilterTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    if (section === 'env') {
        return <EnvelopeTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    if (section === 'mod') {
        return <ModulationTab deviceId={deviceId} patch={patch} onParam={onParam} />;
    }

    return <EffectsTab deviceId={deviceId} patch={patch} onParam={onParam} flow={flow} />;
}

function FermenterPanelHeader({
    panel,
    presetsKeyRef,
}: {
    panel: FermenterPanelModel;
    presetsKeyRef: RefObject<HTMLButtonElement | null>;
}): ReactElement {
    return (
        <PatchHeader
            patchName={panel.patch.name}
            modified={panel.modified}
            compactStatus={panel.bands.compactStatus}
            tabs={
                <SectionRow
                    rowRef={panel.bands.rowRef}
                    deviceId={panel.deviceId}
                    showReadouts={!panel.bands.readoutsInBody}
                    action={
                        panel.presetsOpen ? (
                            <Button
                                type="button"
                                size="panel"
                                aria-controls={panel.sectionPanelId}
                                onClick={panel.showEditor}
                            >
                                Editor
                            </Button>
                        ) : null
                    }
                    active={panel.section}
                    onChange={panel.showSection}
                    idPrefix={panel.sectionTabIdPrefix}
                    panelId={panel.sectionPanelId}
                />
            }
            canStepPreset={panel.presetList.canStep}
            onStepPreset={panel.presetList.stepPreset}
            presetList={{ id: panel.presetsId, open: panel.presetsOpen, onToggle: panel.togglePresets }}
            presetsKeyRef={presetsKeyRef}
            onSave={panel.savePreset}
            onReset={panel.initPatch}
            onRandomize={panel.applyRandomPatch}
            activeSlot={panel.auditionSession?.active ?? null}
            onShowSlot={panel.showAuditionSlot}
        />
    );
}

function FermenterPanelInspector({ panel }: { panel: FermenterPanelModel }): ReactElement {
    return (
        <section
            aria-label="Fermenter inspector"
            hidden={panel.presetsOpen}
            className={cn('@container/inspector min-w-0', panel.tabFillsHeight && 'flex flex-1 flex-col')}
        >
            <div
                className={cn(PANEL_FOCUS_CLASS_NAME, panel.tabFillsHeight && 'flex flex-1 flex-col')}
                role="tabpanel"
                id={panel.sectionPanelId}
                aria-labelledby={getDawTabId(panel.sectionTabIdPrefix, panel.section)}
                tabIndex={0}
            >
                <FermenterDeviceContext value={panel.deviceId}>
                    <MacroReachContext value={fermenterMacroReach(panel.patch, panel.chosenMacro)}>
                        {/* A held knob goes away with its project. */}
                        <SectionContent
                            key={panel.remountKey}
                            section={panel.section}
                            deviceId={panel.deviceId}
                            patch={panel.patch}
                            onParam={panel.onParam}
                            flow={panel.flow}
                        />
                    </MacroReachContext>
                </FermenterDeviceContext>
                <TransformPad
                    key={`${panel.deviceId}:${panel.patchOwner ?? 'unowned'}`}
                    deviceId={panel.deviceId}
                    hidden={panel.section !== 'scene'}
                />
            </div>
        </section>
    );
}

function FermenterPresetBench({
    panel,
    presetsRef,
}: {
    panel: FermenterPanelModel;
    presetsRef: RefObject<HTMLElement | null>;
}): ReactElement {
    return (
        // Stays mounted while closed, so search text, category and tag survive.
        <aside
            id={panel.presetsId}
            ref={presetsRef}
            aria-label="Preset bench"
            tabIndex={-1}
            hidden={!panel.presetsOpen}
            className={cn(
                PANEL_FOCUS_CLASS_NAME,
                'relative min-w-0 scroll-my-2',
                panel.presetsOpen && 'flex flex-1 flex-col'
            )}
        >
            <h3 className="sr-only">Preset bench</h3>
            <PresetBrowser
                currentPresetId={panel.currentPresetId}
                userPatches={panel.userPatches}
                presets={FERMENTER_PRESETS}
                filter={panel.presetList.filter}
                onLoadPreset={panel.loadPreset}
                closeKey={
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-panel"
                        aria-label="Close presets"
                        className="absolute top-0 right-0"
                        onClick={panel.closePresets}
                    >
                        <X aria-hidden="true" className="size-3" />
                    </Button>
                }
            />
        </aside>
    );
}

function FermenterPanelMacroRig({ panel }: { panel: FermenterPanelModel }): ReactElement {
    return (
        <Stack as="aside" aria-label="Macro rig" gap={2.5} className="min-w-0">
            <h3 className="sr-only">Macro rig</h3>
            {/* The pad holds every swipe that starts on it, so an editor lower than the pad keeps
                a strip beside it for a finger to scroll by. */}
            <div className="[@container_editor_(height<200px)]:pr-8">
                <XYPad
                    name="Motion and Bright pad"
                    description="Pointer control. The Brightness and Motion knobs set the same values."
                    key={`${panel.deviceId}:${panel.patchOwner ?? 'unowned'}`}
                    xValue={panel.macroGesture.macros[0]}
                    yValue={panel.macroGesture.macros[1]}
                    xLabel="Bright"
                    yLabel="Motion"
                    onGestureStart={panel.macroGesture.start}
                    onPointerChange={panel.macroGesture.move}
                    onGestureEnd={panel.macroGesture.commit}
                    onGestureCancel={panel.macroGesture.cancel}
                />
            </div>
            <MacroRig
                key={panel.remountKey}
                macros={panel.macroGesture.macros}
                draggedMacros={panel.macroGesture.draggedMacros}
                mappings={panel.patch.macroMappings}
                chosenMacro={panel.chosenMacro}
                onChooseMacro={panel.setChosenMacro}
                onMacroChange={panel.setMacro}
                onMappingsChange={panel.setMacroMappings}
                revealKey={panel.modified}
            />
        </Stack>
    );
}

function FermenterPanelBody({
    panel,
    presetsRef,
    editorRef,
}: {
    panel: FermenterPanelModel;
    presetsRef: RefObject<HTMLElement | null>;
    editorRef: RefObject<HTMLElement | null>;
}): ReactElement {
    return (
        <Stack
            ref={editorRef}
            as="section"
            aria-label="Fermenter editor controls"
            tabIndex={0}
            // Measured both ways: the content places itself by the width, and the pad by a low height.
            className="[container:editor/size] relative flex flex-1 scroll-py-0.5 flex-col overflow-x-hidden overflow-y-auto overscroll-contain focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring"
        >
            <div className="device-window-content flex min-w-0 shrink-0 grow flex-col">
                {/* In a narrow window the readouts scroll away with the content rather than take a fixed row. */}
                {panel.bands.readoutsInBody ? (
                    <Row justify="end" shrink={false} className="pt-1">
                        <OutputReadouts deviceId={panel.deviceId} />
                    </Row>
                ) : null}

                {/* The divider's track is empty: its 2px straddle it, leaving 18px to each column. */}
                <div className="grid shrink-0 grow grid-cols-1 content-start gap-x-[18px] gap-y-3.5 pt-3.5 pb-4 @min-[56rem]/editor:grid-cols-[minmax(0,1fr)_0px_364px] @min-[56rem]/editor:content-stretch">
                    <div className="flex min-w-0 flex-col">
                        <FermenterPanelInspector panel={panel} />
                        <FermenterPresetBench panel={panel} presetsRef={presetsRef} />
                    </div>

                    <div
                        aria-hidden="true"
                        className="daw-groove-x h-0.5 @min-[56rem]/editor:daw-groove-y @min-[56rem]/editor:-mx-px @min-[56rem]/editor:h-auto"
                    />

                    <FermenterPanelMacroRig panel={panel} />
                </div>
            </div>
        </Stack>
    );
}

export const FermenterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const presetsRef = useRef<HTMLElement>(null);
    const editorRef = useRef<HTMLElement>(null);
    const presetsKeyRef = useRef<HTMLButtonElement>(null);
    const panel = useFermenterPanel(deviceId, presetsRef, editorRef, presetsKeyRef);
    const keepTabFocus = useKeepTabFocus(deviceId, panel.section, panel.sectionTabIdPrefix);

    return (
        <Stack
            className="fermenter-faceplate h-full min-h-0 min-w-0"
            onKeyDown={panel.handlePresetsKeyDown}
            {...keepTabFocus}
        >
            <FermenterPanelHeader panel={panel} presetsKeyRef={presetsKeyRef} />
            <FermenterPanelBody panel={panel} presetsRef={presetsRef} editorRef={editorRef} />
        </Stack>
    );
};
