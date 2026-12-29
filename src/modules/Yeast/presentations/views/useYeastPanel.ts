import { useEffect, useRef, useState } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';

import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

import { usePhraseFocusRecovery } from '../hooks/usePhraseFocusRecovery';

import { defaultYeastState, resolvePreviewBinding, type RackTask } from './yeastPanelModel';

export function useYeastPanel(deviceId: string | null) {
    const state = useStore(yeastStore, defaultYeastState);
    const trackState = useStore(trackStore, defaultTrackState);
    const [task, setTask] = useState<RackTask>('Phrase');
    const [soundingNotes, setSoundingNotes] = useState<readonly number[]>([]);
    const viewportRef = useRef<HTMLDivElement>(null);

    // Racks are per device instance (issue #2422). Pin the store to this
    // panel's device for the panel's lifetime; with no explicit device the
    // store resolves the selected track's Yeast device itself. The cleanup
    // unpins so a closed panel leaves no stale device pinned.
    useEffect(() => {
        setActiveYeastDevice(deviceId);
        return () => setActiveYeastDevice(null);
    }, [deviceId]);

    const selectedTrack = trackState.tracks.find((candidate) => candidate.id === trackState.selectedTrackId);
    const effectiveDeviceId = deviceId ?? selectedTrack?.devices.find((device) => device.type === 'yeast')?.id ?? null;
    const previewBinding = resolvePreviewBinding(trackState, effectiveDeviceId);

    const arp = state.processors.find((processor) => processor.type === 'arpeggiator');
    const enabledCount = state.processors.filter((processor) => !processor.bypassed).length;
    const { addArpeggiatorRef, phraseModeRef, handlePhraseFocus, handlePhraseBlur } = usePhraseFocusRecovery({
        hasArp: arp !== undefined,
        active: task === 'Phrase',
    });

    function selectTask(nextTask: RackTask): void {
        if (task === nextTask) {
            return;
        }
        setTask(nextTask);
        if (viewportRef.current) {
            viewportRef.current.scrollTop = 0;
        }
    }

    return {
        state,
        task,
        selectTask,
        viewportRef,
        previewBinding,
        arp,
        enabledCount,
        addArpeggiatorRef,
        phraseModeRef,
        handlePhraseFocus,
        handlePhraseBlur,
        soundingNotes,
        setSoundingNotes,
    };
}

export type YeastPanelModel = ReturnType<typeof useYeastPanel>;
