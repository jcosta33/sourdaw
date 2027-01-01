import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { TempoEditor } from '#/modules/TimelineEditor/presentations/views';

import { toggleRippleEditing } from '../../../useCases/rippleEditing';
import { type TransportLayout } from '../../helpers/transportLayout';
import { useHasTransportMeter } from '../../hooks/useHasTransportMeter';
import { type useTransportState } from '../../hooks/useTransportState';
import { type useWorkspaceState } from '../../hooks/useWorkspaceState';
import { ToolSelector } from '../ToolSelector';

import { AutoScrollToggle } from './AutoScrollToggle';
import { PlayheadDisplay } from './PlayheadDisplay';
import { TransportControls } from './TransportControls';
import { TransportMoreMenu, type TransportMoreMenuProps } from './TransportMoreMenu';
import { TransportOutputMeter } from './TransportOutputMeter';
import { TransportReadoutWell } from './TransportReadoutWell';

const READOUT_CLEARS_TRANSPORT_BAR_OFFSET = 17;

type TransportActionRowProps = {
    layout: TransportLayout;
    transport: ReturnType<typeof useTransportState>;
    timeDisplayMode: ReturnType<typeof useWorkspaceState>['timeDisplayMode'];
    isAudioRecording: boolean;
    anyTrackArmed: boolean;
    anyMidiTrackArmed: boolean;
    hasTimelineSurface: boolean;
    rippleEditing: boolean;
    more: Omit<TransportMoreMenuProps, 'rippleEditing'>;
};

/** The bar's second row: tools, transport keys and readouts, and the view controls, as the layout allows. */
export const TransportActionRow = ({
    layout,
    transport,
    timeDisplayMode,
    isAudioRecording,
    anyTrackArmed,
    anyMidiTrackArmed,
    hasTimelineSurface,
    rippleEditing,
    more,
}: TransportActionRowProps): ReactElement => {
    const narrowRow = layout === 'narrow';
    const fullRow = layout === 'wide';
    const rowRippleToggle = fullRow ? toggleRippleEditing : undefined;
    const hasTransportMeter = useHasTransportMeter();
    const playheadDisplay = <PlayheadDisplay tempo={transport.tempo} timeDisplayMode={timeDisplayMode} />;

    return (
        <div
            className="transport-bar__action-row daw-panel-surface rounded-lg"
            data-tooltips-below
            data-selection-delete-scope=""
        >
            <Row className="transport-bar__action-left min-w-0">
                {narrowRow ? (
                    <div className="transport-bar__playhead">
                        <TransportReadoutWell>{playheadDisplay}</TransportReadoutWell>
                    </div>
                ) : null}
                {!narrowRow ? <ToolSelector rippleEditing={rippleEditing} onToggleRipple={rowRippleToggle} /> : null}
            </Row>

            <TransportControls
                isPlaying={transport.isPlaying}
                isRecording={transport.isRecording}
                isAudioRecording={isAudioRecording}
                isLooping={transport.isLooping}
                overdubEnabled={transport.overdubEnabled}
                showOverdub={anyMidiTrackArmed}
                anyTrackArmed={anyTrackArmed}
                metronomeEnabled={transport.metronomeEnabled}
                metronomeVolume={transport.metronomeVolume}
                punchInEnabled={transport.punchInEnabled}
                countInEnabled={transport.countInEnabled}
                countInBars={transport.countInBars}
                loopOnly={layout === 'narrow'}
                holdsRippleAndFollow={!fullRow}
                hasTimelineSurface={hasTimelineSurface}
                readouts={
                    narrowRow ? null : (
                        <TransportReadoutWell>
                            {playheadDisplay}
                            <TempoEditor popoverSideOffset={READOUT_CLEARS_TRANSPORT_BAR_OFFSET} />
                        </TransportReadoutWell>
                    )
                }
            />

            <Row justify="end" gap={3} className="transport-bar__action-right">
                {fullRow ? <AutoScrollToggle /> : null}
                {narrowRow ? <TransportMoreMenu {...more} rippleEditing={rippleEditing} /> : null}
                {hasTransportMeter ? <TransportOutputMeter /> : null}
            </Row>
        </div>
    );
};
