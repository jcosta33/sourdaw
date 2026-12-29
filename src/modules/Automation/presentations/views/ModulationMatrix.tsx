import { type ReactElement, useRef, useState } from 'react';

import { Plus } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';

import { modulationStore, type ModulationStoreState } from '../../stores/modulationStore';
import { describeModulationDestination } from '../../useCases/modulation/describeModulationDestination';

import { type TrackRef } from './AddMappingPicker';
import { ModulationMappingsTable } from './ModulationMappingsTable';
import { ModulatorCard } from './ModulatorCard';
import { NewModulatorForm } from './newModulatorForm';

const emptyModState: ModulationStoreState = { modulators: [] };

export const ModulationMatrix = (): ReactElement => {
    const modState = useStore(modulationStore, emptyModState);
    const trackState = useStore(trackStore, defaultTrackState);
    const [newFormOpen, setNewFormOpen] = useState(false);
    const newButtonRef = useRef<HTMLButtonElement>(null);
    const closeForm = () => {
        setNewFormOpen(false);
        newButtonRef.current?.focus();
    };

    const tracks: TrackRef[] = trackState.tracks.map((track) => ({
        id: track.id,
        name: track.name,
        devices: track.devices.map((device) => ({ id: device.id, name: device.name, type: device.type })),
    }));
    const modulators = modState.modulators;

    const flatRows = modulators.flatMap((modulator) =>
        modulator.mappings.map((mapping) => ({
            modulator,
            mapping,
            destination: describeModulationDestination(trackState.tracks, mapping),
        }))
    );

    return (
        <DawPanelSurface role="region" aria-label="Modulation matrix">
            <DawHeaderBand
                className="shrink-0"
                title="Modulation"
                titleClassName="text-[11px] font-semibold text-foreground uppercase tracking-wider"
                actions={
                    <Button
                        ref={newButtonRef}
                        variant="default"
                        size="xs"
                        onClick={() => setNewFormOpen((open) => !open)}
                        aria-expanded={newFormOpen}
                        data-testid="modulation-new-button"
                    >
                        <Plus className="size-3" />
                        <span className="ml-1">New Modulator</span>
                    </Button>
                }
            />

            {newFormOpen ? (
                <section
                    aria-label="New modulator form"
                    className="max-h-[55%] min-h-0 shrink-0 overflow-auto overscroll-contain border-b border-border-hairline bg-surface-inset"
                >
                    <NewModulatorForm tracks={tracks} onClose={closeForm} />
                </section>
            ) : null}

            <section aria-label="Modulators and mappings" className="min-h-0 flex-1 overflow-auto overscroll-contain">
                <Stack gap={2} className="p-2">
                    {modulators.length === 0 ? (
                        <div className="mx-auto mt-6 max-w-sm">
                            <DawEmptyState
                                title="No modulators"
                                description="Create an LFO or step modulator to animate device parameters during playback."
                            />
                        </div>
                    ) : (
                        modulators.map((modulator) => (
                            <ModulatorCard key={modulator.id} modulator={modulator} tracks={tracks} />
                        ))
                    )}
                </Stack>

                <ModulationMappingsTable rows={flatRows} />
            </section>
        </DawPanelSurface>
    );
};
