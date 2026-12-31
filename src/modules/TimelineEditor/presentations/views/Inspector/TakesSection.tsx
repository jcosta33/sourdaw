import { type ReactElement } from 'react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { takeLaneStore } from '#/modules/Arrangement/stores';
import { setCompRegion, selectTake, flattenComp } from '#/modules/Arrangement/useCases';
import { formatMusicalPosition } from '#/modules/Transport/useCases';

import { ChoiceCard } from '../../components/Inspector/ChoiceCard';
import { MetaText } from '../../components/Inspector/MetaText';
import { useMeterInput } from '../../hooks/useMeterInput';

import { InspectorFoldRow } from './InspectorFoldRow';

type TakesSectionProps = {
    trackId: string;
};

type TakeLaneView = {
    trackId: string;
    takes: Array<{
        id: string;
        name: string;
        startBeat: number;
        endBeat: number;
        selected: boolean;
    }>;
};

type TakeLaneViewState = {
    lanes: TakeLaneView[];
};

export const TakesSection = ({ trackId }: TakesSectionProps): ReactElement | null => {
    const takeLaneState = useStore<TakeLaneViewState>(takeLaneStore, { lanes: [] });
    const meter = useMeterInput();

    const lane = takeLaneState.lanes.find((length) => length.trackId === trackId);
    if (!lane || lane.takes.length === 0) {
        return null;
    }

    const handleSetActive = async (takeId: string) => {
        const take = lane.takes.find((time) => time.id === takeId);
        if (!take) {
            return;
        }
        // Keep the region write ordered after the selection write, as when both
        // were synchronous. A refused selection must not move the comp region.
        await selectTake(trackId, takeId);
        setCompRegion(trackId, {
            takeId,
            startBeat: take.startBeat,
            endBeat: take.endBeat,
        });
    };

    return (
        <InspectorFoldRow name="Takes" value={String(lane.takes.length)}>
            <DawHeaderBand
                compact
                placement="inPanel"
                title={`Takes (${lane.takes.length})`}
                actions={
                    <Button variant="ghost" size="xs" onClick={() => flattenComp(trackId)} aria-label="Flatten comp">
                        Flatten
                    </Button>
                }
            />
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                {lane.takes.map((take) => (
                    <ChoiceCard
                        key={take.id}
                        className="flex flex-col justify-center gap-2"
                        selection="pick-one"
                        selected={take.selected}
                        interactive={false}
                    >
                        <Row justify="between" className="w-full">
                            <div className="min-w-0 flex-1">
                                <span className="text-xs font-medium truncate block">{take.name}</span>
                                <MetaText>
                                    {formatMusicalPosition({ ...meter, beat: take.startBeat })}–
                                    {formatMusicalPosition({ ...meter, beat: take.endBeat })}
                                </MetaText>
                            </div>
                            {take.selected ? (
                                <DawMicroBadge tone="primary" className="ml-2 shrink-0">
                                    Active
                                </DawMicroBadge>
                            ) : null}
                        </Row>
                        {!take.selected ? (
                            <Button
                                variant="default"
                                size="xs"
                                className="w-full"
                                onClick={() => void handleSetActive(take.id)}
                                aria-label={`Set ${take.name} as active take`}
                            >
                                Set Active
                            </Button>
                        ) : null}
                    </ChoiceCard>
                ))}
            </div>
        </InspectorFoldRow>
    );
};
