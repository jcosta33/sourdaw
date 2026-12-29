import { type ReactElement, useEffect, useRef } from 'react';

import { Headphones, Piano, Upload } from 'lucide-react';

import { DawChooserCard } from '#/components/daw/DawChooserCard';
import { Grid, Row } from '#/components/layout';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { ArrangeEmptyStateShell } from '../ArrangeEmptyStateShell';

import { useArrangeEmptyDrop } from './arrangeEmptyDrop';

export const EmptyArrangeOverlay = (): ReactElement => {
    const { isDragOver, handleDrop, handleDragOver, handleDragLeave } = useArrangeEmptyDrop();
    const addRequestedRef = useRef(false);

    useEffect(() => {
        return () => {
            if (!addRequestedRef.current) {
                return;
            }
            const active = document.activeElement;
            if (active !== null && active !== document.body && active.isConnected) {
                return;
            }
            const row = document.querySelector<HTMLElement>('[role="grid"][aria-label="Track list"] [data-track-id]');
            if (row) {
                row.focus({ preventScroll: true });
                return;
            }
            focusLandmarkIfUnfocused();
        };
    }, []);

    return (
        <Row
            justify="center"
            className="absolute inset-0 z-10 pointer-events-auto bg-bg-well"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <ArrangeEmptyStateShell active={isDragOver}>
                <p className="text-xs font-medium text-text-secondary">Add your first track</p>
                <Grid cols={2} gap={2} className="w-full">
                    <DawChooserCard
                        startSlot={<Headphones className="size-4 text-text-secondary" aria-hidden="true" />}
                        title="Audio"
                        description="Record or import"
                        onClick={() => {
                            addRequestedRef.current = true;
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'audio' } });
                        }}
                    />
                    <DawChooserCard
                        startSlot={<Piano className="size-4 text-text-secondary" aria-hidden="true" />}
                        title="MIDI"
                        description="Keys & synths"
                        onClick={() => {
                            addRequestedRef.current = true;
                            void executeUserAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
                        }}
                    />
                </Grid>
                <Row
                    justify="center"
                    gap={1.5}
                    className={cn('w-full transition-colors', isDragOver ? 'text-lit' : 'text-text-tertiary')}
                >
                    <Upload className="size-3" aria-hidden="true" />
                    <span className="text-[11px]">Drop audio or MIDI files here</span>
                </Row>
            </ArrangeEmptyStateShell>
        </Row>
    );
};
