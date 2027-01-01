/** Everything under the knob strip: the key row, the sample screen and, in Drum mode, the pads. */

import { type ReactElement, useId } from 'react';

import { Row, Stack } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { defaultPadState, padStore, reorderPad, selectPad } from '../../stores/padStore';
import { defaultSliceState, sliceStore, setActiveSlice } from '../../stores/sliceStore';
import { subscribeToPosition } from '../../useCases/positionTracking';
import { detectAndApplyLoopPoints } from '../../useCases/smartLoopPoints';
import { triggerPadOn } from '../../useCases/triggerPad/triggerPadOn';
import { debouncedUpdateMarkerPosition } from '../../useCases/updateSliceMarker/debouncedUpdateMarkerPosition';
import { detectAndSetSlices } from '../../useCases/updateSliceMarker/detectAndSetSlices';
import { CrumbsKeyRow } from '../components/CrumbsKeyRow';
import { CrumbsScreen } from '../components/CrumbsScreen';
import { PadGrid } from '../components/PadGrid';
import { useCrumbsEngineReadiness } from '../hooks/useCrumbsEngineReadiness';
import { useCrumbsRecorder } from '../hooks/useCrumbsRecorder';

import { describeCrumbsReadout, isCrumbsRecorderActive } from './describeCrumbsStatus';

import type { CrumbsState } from '../../stores/crumbsStore';

type CrumbsSampleStageProps = {
    deviceId: string;
    panelId: string;
    tabId: string;
    state: CrumbsState;
};

export const CrumbsSampleStage = ({ deviceId, panelId, tabId, state }: CrumbsSampleStageProps): ReactElement => {
    const { activeSample, mode, waveformPeaks, activeVoices, isLoading, isReadingWaveform } = state;
    const pads = useStoreSelector(padStore, (s) => s?.[deviceId] ?? defaultPadState);
    const slices = useStoreSelector(sliceStore, (s) => s?.[deviceId] ?? defaultSliceState);
    const recorder = useCrumbsRecorder(deviceId, pads.selectedPadIndex);
    const engineReady = useCrumbsEngineReadiness(deviceId);
    const emptyMessageId = useId();

    const recorderShown = mode === 'record';
    const recorderPhase = recorderShown ? recorder.phase : 'idle';
    const recorderKeys = {
        active: isCrumbsRecorderActive(recorderPhase),
        capturing: recorderPhase === 'recording',
        onArm: recorder.arm,
        onStop: recorder.stop,
    };
    const readout = describeCrumbsReadout({
        engineReady,
        isLoading,
        recorderPhase,
        hasSample: activeSample !== null,
        hasPeaks: waveformPeaks.length > 0,
        isReadingWaveform,
    });
    const detectSlices = () => detectAndSetSlices(deviceId, 'superflux');
    const screenSlices = {
        markers: slices.markers,
        activeSliceIndex: slices.activeSliceIndex,
        onMarkerDrag: (id: string, position: number) => debouncedUpdateMarkerPosition(deviceId, id, position),
        onSelectSlice: (index: number) => setActiveSlice(deviceId, index),
        sampleRate: activeSample?.sampleRate ?? 0,
        envelope: state.envelope,
        tune: state.tune,
    };

    return (
        <Stack
            role="tabpanel"
            id={panelId}
            aria-labelledby={tabId}
            shrink={false}
            gap={3}
            className="device-window-content pt-3 pb-[15px]"
        >
            <CrumbsKeyRow
                sample={activeSample}
                emptyMessageId={emptyMessageId}
                onDetectSlices={mode === 'slice' ? detectSlices : null}
                recorder={recorderShown ? recorderKeys : null}
                onDetectLoopPoints={() => detectAndApplyLoopPoints(deviceId)}
            />
            <Row wrap align="start" className="gap-x-[27px] gap-y-3">
                <div className="min-w-0 flex-[1_1_373px]">
                    <CrumbsScreen
                        instanceId={deviceId}
                        peaks={waveformPeaks}
                        totalFrames={activeSample?.frameCount ?? null}
                        onPositionSubscribe={subscribeToPosition}
                        slices={mode === 'slice' ? screenSlices : null}
                        status={readout.status}
                        waveformMissing={readout.waveformMissing}
                        activeVoices={activeVoices}
                        recorderFailure={recorderShown ? recorder.failure : null}
                        emptyMessageId={emptyMessageId}
                    />
                </div>
                {mode === 'drum' ? (
                    <div role="group" aria-label="Pads" className="w-[373px] max-w-full">
                        <PadGrid
                            key={deviceId}
                            pads={pads.pads}
                            selectedIndex={pads.selectedPadIndex}
                            onSelectPad={(index) => selectPad(deviceId, index)}
                            onTriggerPad={(index) => triggerPadOn(deviceId, index, 100)}
                            onReorderPad={(from, to) => reorderPad(deviceId, from, to)}
                        />
                    </div>
                ) : null}
            </Row>
        </Stack>
    );
};
