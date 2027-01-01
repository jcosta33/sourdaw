import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { type InstrumentId } from '../../models/LevainPatch';

export type LevainTab = 'Stage' | 'Playing';

type LevainInstrument = { id: InstrumentId; name: string };

/** Only instruments with recordings are offered, in the order the step keys walk. */
const INSTRUMENT_GROUPS: readonly { category: string; presets: readonly LevainInstrument[] }[] = [
    {
        category: 'Strings',
        presets: [
            { id: 'violin-1', name: 'Solo Violin' },
            { id: 'violin-2', name: 'Violins II' },
            { id: 'viola', name: 'Violas' },
            { id: 'cello', name: 'Cellos' },
            { id: 'double-bass', name: 'Basses' },
        ],
    },
    {
        category: 'Brass',
        presets: [
            { id: 'trumpet', name: 'Trumpets' },
            { id: 'horn', name: 'Horns' },
            { id: 'trombone', name: 'Trombones' },
            { id: 'tuba', name: 'Tuba' },
        ],
    },
    {
        category: 'Woodwinds',
        presets: [
            { id: 'flute', name: 'Flutes' },
            { id: 'piccolo', name: 'Piccolo' },
            { id: 'oboe', name: 'Oboes' },
            { id: 'clarinet', name: 'Clarinets' },
            { id: 'bassoon', name: 'Bassoons' },
        ],
    },
    {
        category: 'Percussion',
        presets: [
            { id: 'timpani', name: 'Timpani' },
            { id: 'glockenspiel', name: 'Glockenspiel' },
            { id: 'marimba', name: 'Marimba' },
        ],
    },
];

const INSTRUMENTS = INSTRUMENT_GROUPS.flatMap((group) => group.presets);

/** A saved project can hold one of these, so it is still named, but it is neither listed nor stepped to. */
const NAMES_WITHOUT_RECORDINGS: Partial<Record<InstrumentId, string>> = { harp: 'Harp' };

const INSTRUMENT_LIST_WORDS = {
    openKey: 'Instruments',
    searchPlaceholder: 'Find an instrument',
    searchLabel: 'Search Levain instruments',
    one: 'instrument',
    many: 'instruments',
    empty: 'No instruments match.',
    popoverLabel: 'Levain instruments',
    categoriesLabel: 'Filter instruments by family',
    rowsLabel: 'Instruments',
    countWidth: 'w-24',
};

const TABS: readonly { id: LevainTab; label: string }[] = [
    { id: 'Stage', label: 'Stage' },
    { id: 'Playing', label: 'Playing' },
];

export function levainInstrumentName(instrumentId: InstrumentId): string {
    const listedName = INSTRUMENTS.find((instrument) => instrument.id === instrumentId)?.name;
    return listedName ?? NAMES_WITHOUT_RECORDINGS[instrumentId] ?? instrumentId;
}

/** The neighbour in the list, wrapping at both ends. An unlisted instrument steps to the first or the last. */
function steppedIndex(instrumentId: InstrumentId, offset: -1 | 1): number {
    const index = INSTRUMENTS.findIndex((instrument) => instrument.id === instrumentId);
    if (index !== -1) {
        return (index + offset + INSTRUMENTS.length) % INSTRUMENTS.length;
    }
    if (offset === 1) {
        return 0;
    }
    return INSTRUMENTS.length - 1;
}

type LevainPanelHeaderProps = {
    onChooseInstrument: (id: InstrumentId, name: string) => void;
    instrumentId: InstrumentId;
    tab: LevainTab;
    tabsId: string;
    panelId: string;
    onSelectTab: (tab: LevainTab) => void;
};

export const LevainPanelHeader = ({
    onChooseInstrument,
    instrumentId,
    tab,
    tabsId,
    panelId,
    onSelectTab,
}: LevainPanelHeaderProps): ReactElement => {
    const name = levainInstrumentName(instrumentId);
    const choose = (instrument: LevainInstrument | undefined): void => {
        if (instrument) {
            onChooseInstrument(instrument.id, instrument.name);
        }
    };
    const step = (offset: -1 | 1): void => choose(INSTRUMENTS[steppedIndex(instrumentId, offset)]);

    return (
        <DevicePanelHeaderSlots
            preset={
                <>
                    {/* The slot takes no label of its own, so the group around its name and step keys does. */}
                    <div role="group" aria-label="Instrument" className="flex">
                        <DevicePresetSlot
                            name={name}
                            previousLabel="Previous instrument"
                            nextLabel="Next instrument"
                            onPrevious={() => step(-1)}
                            onNext={() => step(1)}
                        />
                    </div>
                    <DevicePresetMenu
                        deviceName="Levain"
                        groups={INSTRUMENT_GROUPS}
                        currentName={name}
                        onChoose={(id) => choose(INSTRUMENTS.find((instrument) => instrument.id === id))}
                        words={INSTRUMENT_LIST_WORDS}
                    />
                </>
            }
            actions={
                <DawTabStrip
                    size="title"
                    label="Levain editor sections"
                    idPrefix={tabsId}
                    items={TABS}
                    activeId={tab}
                    onChange={onSelectTab}
                    panelId={panelId}
                />
            }
        />
    );
};
