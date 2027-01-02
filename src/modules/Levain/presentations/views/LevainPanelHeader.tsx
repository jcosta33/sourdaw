import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { type LevainLoadFailure } from '../../models/LevainBankSummary';
import { type InstrumentId, type MicPositionType } from '../../models/LevainPatch';
import { LevainInstrumentList } from '../components/LevainInstrumentList';
import { LEVAIN_SEATING_WEDGES } from '../helpers/levainSeatingPlanGeometry';

export type LevainTab = 'Stage' | 'Playing';

type LevainInstrument = { id: InstrumentId; name: string };

/** Only instruments with recordings are offered, in the order the step keys walk. */
const INSTRUMENTS: readonly LevainInstrument[] = LEVAIN_SEATING_WEDGES;

/** A saved project can hold one of these, so it is still named, but it is neither listed nor stepped to. */
const NAMES_WITHOUT_RECORDINGS: Partial<Record<InstrumentId, string>> = { harp: 'Harp' };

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
    sampleLoadProgress: number | null;
    loadedMicPositions: readonly (MicPositionType | null)[] | null;
    loadFailure: LevainLoadFailure | null;
    tab: LevainTab;
    tabsId: string;
    panelId: string;
    onSelectTab: (tab: LevainTab) => void;
};

export const LevainPanelHeader = ({
    onChooseInstrument,
    instrumentId,
    sampleLoadProgress,
    loadedMicPositions,
    loadFailure,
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
                    <LevainInstrumentList
                        instrumentId={instrumentId}
                        sampleLoadProgress={sampleLoadProgress}
                        loadedMicPositions={loadedMicPositions}
                        loadFailure={loadFailure}
                        onChooseInstrument={onChooseInstrument}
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
