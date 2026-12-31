import { type ReactElement, useEffect, useRef } from 'react';

import { Headphones, Piano, Upload } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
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

    const requestAddTrack = async (kind: 'audio' | 'midi'): Promise<void> => {
        const trackCountBefore = trackStore.value?.tracks.length ?? 0;
        addRequestedRef.current = true;

        try {
            await executeUserAppAction({ type: 'addTrack', payload: { kind } });
        } catch (error) {
            logger.error(new Error('Failed to add the first track from the empty arrangement', { cause: error }));
        } finally {
            if ((trackStore.value?.tracks.length ?? 0) <= trackCountBefore) {
                addRequestedRef.current = false;
            }
        }
    };

    return (
        <Row
            justify="center"
            className={cn(
                'absolute inset-0 z-10 pointer-events-auto rounded-md bg-bg-well',
                isDragOver && 'border-2 border-dashed border-lit bg-lit/10'
            )}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            <ArrangeEmptyStateShell data-onboarding="empty-arrange">
                <p className="text-xs font-medium text-text-secondary">Add your first track</p>
                <Row wrap justify="center" gap={2} className="w-full *:flex-auto">
                    <Button
                        variant="ghost"
                        size="xl"
                        className="group"
                        onClick={() => {
                            void requestAddTrack('audio');
                        }}
                    >
                        <span className="inline-flex items-center gap-2 group-focus-visible:text-text-primary">
                            <Headphones className="size-4" aria-hidden="true" />
                            Audio <span className="sr-only">Record or import</span>
                        </span>
                    </Button>
                    <Button
                        variant="ghost"
                        size="xl"
                        className="group"
                        onClick={() => {
                            void requestAddTrack('midi');
                        }}
                    >
                        <span className="inline-flex items-center gap-2 group-focus-visible:text-text-primary">
                            <Piano className="size-4" aria-hidden="true" />
                            MIDI <span className="sr-only">Keys & synths</span>
                        </span>
                    </Button>
                </Row>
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
