import { type ReactElement, useId, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';

import {
    MIC_POSITION_DISPLAY_NAMES,
    type ArticulationType,
    type InstrumentId,
    type LevainPatch,
    type MicPositionState,
    type ReleaseTriggerConfig,
} from '../../models/LevainPatch';
import { defaultLevainState, type LevainState, levainStore, updateMicPosition } from '../../stores/levainStore';
import { sendMicParamToEngine } from '../../useCases/levainParamBridge/sendMicParamToEngine';
import { setLevainParamWithAudio } from '../../useCases/levainParamBridge/setLevainParamWithAudio';
import { setMacroWithAudio } from '../../useCases/levainParamBridge/setMacroWithAudio';
import { loadInstrument } from '../../useCases/loadPreset';
import { selectLevainArticulation } from '../../useCases/selectLevainArticulation';
import { ArticulationList, ArticulationSelector } from '../components/ArticulationList';
import { ExpressionPanel } from '../components/ExpressionPanel';
import { HumanizePanel } from '../components/HumanizePanel';
import { LegatoTuning } from '../components/LegatoTuning';
import { LevainMacroStrip } from '../components/LevainMacroStrip';
import { MicBlendSlider } from '../components/MicBlendSlider';
import { useLevainMasterGesture } from '../hooks/useLevainMasterGesture';

const INSTRUMENTS: { id: InstrumentId; label: string; hasSamples: boolean; family: string }[] = [
    { id: 'violin-1', label: 'Solo Violin', hasSamples: true, family: 'Strings' },
    { id: 'violin-2', label: 'Violins II', hasSamples: true, family: 'Strings' },
    { id: 'viola', label: 'Violas', hasSamples: true, family: 'Strings' },
    { id: 'cello', label: 'Cellos', hasSamples: true, family: 'Strings' },
    { id: 'double-bass', label: 'Basses', hasSamples: true, family: 'Strings' },
    { id: 'trumpet', label: 'Trumpets', hasSamples: true, family: 'Brass' },
    { id: 'horn', label: 'Horns', hasSamples: true, family: 'Brass' },
    { id: 'trombone', label: 'Trombones', hasSamples: true, family: 'Brass' },
    { id: 'tuba', label: 'Tuba', hasSamples: true, family: 'Brass' },
    { id: 'flute', label: 'Flutes', hasSamples: true, family: 'Woodwinds' },
    { id: 'piccolo', label: 'Piccolo', hasSamples: true, family: 'Woodwinds' },
    { id: 'oboe', label: 'Oboes', hasSamples: true, family: 'Woodwinds' },
    { id: 'clarinet', label: 'Clarinets', hasSamples: true, family: 'Woodwinds' },
    { id: 'bassoon', label: 'Bassoons', hasSamples: true, family: 'Woodwinds' },
    { id: 'timpani', label: 'Timpani', hasSamples: true, family: 'Percussion' },
    { id: 'glockenspiel', label: 'Glockenspiel', hasSamples: true, family: 'Percussion' },
    { id: 'marimba', label: 'Marimba', hasSamples: true, family: 'Percussion' },
    { id: 'harp', label: 'Harp', hasSamples: false, family: 'Strings' },
];

const FAMILIES = ['All', 'Strings', 'Brass', 'Woodwinds', 'Percussion'];

const SECTIONS = ['Expression', 'Articulations', 'Humanize', 'Legato', 'Mics', 'Output', 'Instruments'] as const;
type LevainSection = (typeof SECTIONS)[number];

type InstrumentBrowserProps = {
    instrumentId: InstrumentId;
    search: string;
    family: string;
    loadError: string | null;
    onSearch: (value: string) => void;
    onFamily: (value: string) => void;
    onInstrument: (id: InstrumentId, label: string) => void;
};

const InstrumentBrowser = ({
    instrumentId,
    search,
    family,
    loadError,
    onSearch,
    onFamily,
    onInstrument,
}: InstrumentBrowserProps): ReactElement => {
    const query = search.trim().toLowerCase();
    const visibleInstruments = INSTRUMENTS.filter(
        (instrument) =>
            instrument.hasSamples &&
            (family === 'All' || instrument.family === family) &&
            `${instrument.label} ${instrument.family}`.toLowerCase().includes(query)
    );

    return (
        <Stack gap={2} className="levain-instrument-browser h-full min-h-24">
            <Row wrap gap={2} shrink={false}>
                <DawSearchInput
                    value={search}
                    onChange={onSearch}
                    placeholder="Find an instrument"
                    aria-label="Search Levain instruments"
                    className="w-48 max-w-full [&>button]:grid [&>button]:size-6 [&>button]:place-items-center [&:not(:has(button))]:pe-9.5"
                />
                <Row wrap gap={1} role="radiogroup" aria-label="Filter instruments by family">
                    {FAMILIES.map((entry) => (
                        <DawPluginChip
                            key={entry}
                            active={family === entry}
                            tone="amber"
                            caps={false}
                            role="radio"
                            aria-checked={family === entry}
                            onClick={() => onFamily(entry)}
                        >
                            {entry}
                        </DawPluginChip>
                    ))}
                </Row>
            </Row>

            <section
                aria-label="Instrument results"
                className="levain-instrument-results min-h-0 grow overflow-y-auto overscroll-contain scroll-py-1 [scrollbar-gutter:stable]"
            >
                {loadError === null ? null : (
                    <p className="mb-2 text-compact wrap-anywhere text-state-danger">{loadError}</p>
                )}
                <Grid cols={2} gap={1} className="@[42rem]/levain:grid-cols-4">
                    {visibleInstruments.map(({ id, label, family: instrumentFamily }) => (
                        <Button
                            key={id}
                            variant="bare"
                            size="bare"
                            type="button"
                            aria-pressed={instrumentId === id}
                            aria-current={instrumentId === id ? 'true' : undefined}
                            className="min-h-7 min-w-0 justify-start rounded border border-border-soft p-1.5 text-left text-compact whitespace-normal wrap-anywhere hover:bg-surface-raised aria-pressed:border-border-active aria-pressed:bg-surface-raised"
                            onClick={() => onInstrument(id, label)}
                        >
                            <Row gap={1} wrap justify="between" className="w-full">
                                <span>{label}</span>
                                <span className="text-caption text-muted-foreground">{instrumentFamily}</span>
                            </Row>
                        </Button>
                    ))}
                </Grid>
                {visibleInstruments.length === 0 ? (
                    <p className="p-1 text-compact text-muted-foreground" role="status">
                        No instruments match.
                    </p>
                ) : null}
            </section>
        </Stack>
    );
};

const LevainSampleStatus = ({ state }: { state: LevainState }): ReactElement => {
    const { sampleLoadProgress, loadedMicPositions } = state;
    const sampleLoadError = state.sampleLoadError ?? null;
    let loadValue = 'Ready';
    if (sampleLoadError !== null) {
        loadValue = 'Error';
    } else if (sampleLoadProgress !== null) {
        loadValue = `${Math.round(sampleLoadProgress * 100)}%`;
    } else if (loadedMicPositions === null) {
        loadValue = 'No bank';
    }

    return (
        <span
            role="status"
            aria-live="polite"
            aria-label="Samples"
            title={sampleLoadError ?? undefined}
            className={
                sampleLoadError === null ? 'text-caption text-muted-foreground' : 'text-caption text-state-danger'
            }
        >
            Samples: {loadValue}
        </span>
    );
};

const LevainHeader = ({
    state,
    onSelectArticulation,
}: {
    state: LevainState;
    onSelectArticulation: (type: ArticulationType) => void;
}): ReactElement => {
    const { patch, currentArticulationDisplay: currentArt, engineReady } = state;
    const instrument = INSTRUMENTS.find(({ id }) => id === patch.instrumentId);
    return (
        <Grid
            cols={3}
            gap={2}
            as="section"
            aria-label="Selection detail"
            className="shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] @max-[28rem]/levain:grid-cols-[minmax(0,1fr)_auto]"
        >
            <Stack className="min-w-0">
                <span className="text-caption text-muted-foreground">
                    Instrument · {instrument?.family ?? patch.instrumentFamily}
                </span>
                <strong className="text-compact wrap-anywhere">{instrument?.label ?? patch.instrumentId}</strong>
            </Stack>
            <Stack className="min-w-0 @max-[28rem]/levain:col-span-2 @max-[28rem]/levain:row-start-2">
                <span className="text-caption text-muted-foreground">Selected patch articulation</span>
                <ArticulationSelector
                    articulations={patch.articulations}
                    current={patch.currentArticulation}
                    fallback={currentArt}
                    onSelect={onSelectArticulation}
                />
            </Stack>
            <Stack align="end" className="min-w-0 @max-[28rem]/levain:col-start-2 @max-[28rem]/levain:row-start-1">
                <DawPluginLed
                    tone="amber"
                    role="status"
                    aria-live="polite"
                    aria-label={engineReady ? 'Engine ready' : 'Engine loading'}
                >
                    {engineReady ? 'Ready' : 'Loading'}
                </DawPluginLed>
                <LevainSampleStatus state={state} />
            </Stack>
        </Grid>
    );
};

const LevainSectionPicker = ({
    section,
    sectionId,
    onChange,
}: {
    section: LevainSection;
    sectionId: string;
    onChange: (section: LevainSection) => void;
}): ReactElement => {
    const sectionSelectId = useId();
    const browsing = section === 'Instruments';
    return (
        <Row gap={2} shrink={false} wrap>
            <label htmlFor={sectionSelectId} className="text-caption text-muted-foreground">
                Levain section
            </label>
            <DawCompactSelect
                id={sectionSelectId}
                className="min-w-32"
                aria-controls={sectionId}
                value={section}
                onChange={(event) => {
                    const selected = SECTIONS.find((name) => name === event.currentTarget.value);
                    if (selected) {
                        onChange(selected);
                    }
                }}
            >
                {SECTIONS.map((name) => (
                    <option key={name} value={name}>
                        {name}
                    </option>
                ))}
            </DawCompactSelect>
            <DawPluginChip
                tone="amber"
                caps={false}
                aria-expanded={browsing}
                aria-controls={browsing ? sectionId : undefined}
                onClick={() => onChange(browsing ? 'Expression' : 'Instruments')}
            >
                Browse instruments
            </DawPluginChip>
        </Row>
    );
};

const LevainArticulations = ({
    onSelectArticulation,
    patch,
    loading,
}: {
    onSelectArticulation: (type: ArticulationType) => void;
    patch: LevainPatch;
    loading: boolean;
}): ReactElement => {
    return patch.articulations.some((articulation) => articulation.enabled) ? (
        <ArticulationList
            articulations={patch.articulations}
            current={patch.currentArticulation}
            grid
            onSelect={onSelectArticulation}
        />
    ) : (
        <p className="text-compact text-muted-foreground" role="status">
            {loading ? 'Loading articulations…' : 'No articulations available.'}
        </p>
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

const LevainOutput = ({
    deviceId,
    releaseTriggers,
    master,
}: {
    deviceId: string;
    releaseTriggers: ReleaseTriggerConfig;
    master: ReturnType<typeof useLevainMasterGesture>;
}): ReactElement => {
    return (
        <Row wrap gap={3}>
            <Stack align="center" gap={1}>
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
            <DawPluginChip
                active={releaseTriggers.enabled}
                tone="amber"
                size="sm"
                caps={false}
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
                caps={false}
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

type LevainSectionProps = {
    section: LevainSection;
    state: LevainState;
    deviceId: string;
    browser: Pick<InstrumentBrowserProps, 'search' | 'family' | 'onSearch' | 'onFamily'>;
    mics: ReturnType<typeof useLevainMicSelection>;
    master: ReturnType<typeof useLevainMasterGesture>;
    onSelectArticulation: (type: ArticulationType) => void;
};

const LevainSectionView = ({
    section,
    state,
    deviceId,
    browser,
    mics,
    master,
    onSelectArticulation,
}: LevainSectionProps): ReactElement => {
    const { patch } = state;
    const loading = state.sampleLoadProgress !== null;
    switch (section) {
        case 'Expression':
            return (
                <ExpressionPanel
                    expression={patch.expression}
                    legato={patch.legato}
                    onChangeExp={(partial) =>
                        setLevainParamWithAudio(deviceId, 'expression', { ...patch.expression, ...partial })
                    }
                    onChangeLeg={(partial) =>
                        setLevainParamWithAudio(deviceId, 'legato', { ...patch.legato, ...partial })
                    }
                />
            );
        case 'Articulations':
            return <LevainArticulations onSelectArticulation={onSelectArticulation} patch={patch} loading={loading} />;
        case 'Humanize':
            return (
                <HumanizePanel
                    config={patch.humanize}
                    onChange={(partial) =>
                        setLevainParamWithAudio(deviceId, 'humanize', { ...patch.humanize, ...partial })
                    }
                />
            );
        case 'Legato':
            return (
                <LegatoTuning
                    config={patch.legato}
                    onChange={(partial) => setLevainParamWithAudio(deviceId, 'legato', { ...patch.legato, ...partial })}
                />
            );
        case 'Mics':
            return <LevainMics deviceId={deviceId} mics={mics} loading={loading} />;
        case 'Output':
            return <LevainOutput deviceId={deviceId} releaseTriggers={patch.releaseTriggers} master={master} />;
        case 'Instruments':
            return (
                <InstrumentBrowser
                    {...browser}
                    instrumentId={patch.instrumentId}
                    loadError={state.sampleLoadError ?? null}
                    onInstrument={(id, label) => {
                        void loadInstrument(deviceId, id, label);
                    }}
                />
            );
    }
    const unhandledSection: never = section;
    throw new Error(`Unknown Levain section: ${String(unhandledSection)}`);
};

export const LevainPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const instances = useStore(levainStore, {});
    const state = instances[deviceId] ?? defaultLevainState;
    const [section, setSection] = useState<LevainSection>('Expression');
    const [search, setSearch] = useState('');
    const [family, setFamily] = useState('All');
    const sectionId = useId();
    const { patch, loadedMicPositions } = state;
    const master = useLevainMasterGesture(deviceId, section === 'Output', patch.masterGain, loadedMicPositions);
    const mics = useLevainMicSelection(deviceId, patch, loadedMicPositions);
    const onSelectArticulation = (type: ArticulationType) => {
        void selectLevainArticulation(deviceId, type);
    };

    return (
        <div className="levain-editor-size h-full min-h-0 min-w-0">
            <Stack
                as="section"
                aria-label="Levain editor"
                tabIndex={0}
                gap={1.5}
                className="levain-faceplate levain-editor-viewport h-full min-w-0 rounded-[18px] p-2"
            >
                <LevainHeader state={state} onSelectArticulation={onSelectArticulation} />
                <LevainMacroStrip
                    macros={patch.macros}
                    labels={patch.macroLabels}
                    onMacroChange={(macro, value) => setMacroWithAudio(deviceId, macro, value)}
                    spaceAvailable={loadedMicPositions?.includes('room') ?? false}
                    compact
                />
                <LevainSectionPicker section={section} sectionId={sectionId} onChange={setSection} />
                <section
                    id={sectionId}
                    aria-label={section}
                    tabIndex={section === 'Instruments' ? undefined : 0}
                    className="levain-window levain-editor-section min-h-0 min-w-0 grow overflow-y-auto overscroll-contain scroll-py-1 p-2 [scrollbar-gutter:stable]"
                    key={section}
                >
                    <LevainSectionView
                        section={section}
                        state={state}
                        deviceId={deviceId}
                        browser={{ search, family, onSearch: setSearch, onFamily: setFamily }}
                        mics={mics}
                        master={master}
                        onSelectArticulation={onSelectArticulation}
                    />
                </section>
            </Stack>
        </div>
    );
};
