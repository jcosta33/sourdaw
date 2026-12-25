import { type ReactElement } from 'react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { DawMetricCluster } from '#/components/daw/DawMetricCluster';
import { Row } from '#/components/layout';

import { useStatusBarMetricRefs } from '../hooks/useStatusBarMetricRefs';
import { useStatusBarMetrics } from '../hooks/useStatusBarMetrics';

import { AudioStatus } from './AudioStatus';
import { CvOutputStatusBadge } from './CvOutputStatusBadge';
import { MidiStatusBadge } from './MidiStatusBadge';
import { MonitorStatusBadge } from './MonitorStatusBadge';
import { CollaborationButton, SelectionReadout } from './StatusBarReadouts';

const openThirdPartyLicenses = (): void => {
    window.open('/legal/THIRD-PARTY-NOTICES.md', '_blank');
};

export const StatusBar = (): ReactElement => {
    const refs = useStatusBarMetricRefs();
    useStatusBarMetrics(refs);

    return (
        // A plain <footer aria-label> is a contentinfo landmark — reachable on demand,
        // silent otherwise. role="status" here made the whole subtree an aria-live
        // region while useStatusBarMetrics rewrites CPU / memory / latency / master-level
        // text nodes at animation-frame rate, so a screen reader narrated meter noise
        // continuously during playback. role="status" is now scoped to the one readout
        // that changes at human pace and carries meaning: the clip-selection label.
        <footer
            aria-label="Application status"
            className="@container h-5 shrink-0 text-[11px] tabular-nums text-text-tertiary"
        >
            {/* As the footer narrows, latency leaves first, then the sample rate, both of which the card
                holds, then the meter's label and drawn bar. The output level in dB always stays. */}
            <Row className="h-full gap-[18px] whitespace-nowrap px-2 @max-[680px]:gap-2 @max-[400px]:gap-1.5">
                <AudioStatus refs={refs} onOpenLicenses={openThirdPartyLicenses} />
                {/* Shown by the frame tick only while the main thread is busy. */}
                <span ref={refs.cpuAlert} data-testid="status-cpu-alert" className="min-w-0 truncate" hidden />
                {/* The names are spoken and not drawn, and stand outside the figures, which scripts read bare. */}
                <span className="@max-[830px]:hidden">
                    <span className="sr-only">Sample rate </span>
                    <span ref={refs.sampleRate} data-testid="status-sample-rate">
                        –
                    </span>
                </span>
                <span className="@max-[900px]:hidden">
                    <span className="sr-only">Output latency </span>
                    <span ref={refs.latency} data-testid="status-latency">
                        –
                    </span>
                </span>
                <DawMetricCluster
                    aria-hidden="true"
                    label={<span className="@max-[770px]:hidden">Out</span>}
                    meter={
                        <DawMeterBar
                            className="w-16 @max-[770px]:hidden"
                            fillRef={refs.masterLevelBar}
                            fillClassName="duration-75"
                        />
                    }
                    value={
                        <span
                            ref={refs.masterLevelText}
                            data-testid="status-level"
                            // The word "Out" leaves a narrow bar, so the figure names itself on hover.
                            title="Output level"
                            className="w-[9ch] text-right"
                        >
                            {/* Before the first meter tick, no output level has been measured. */}
                            n/a
                        </span>
                    }
                />
                <div className="flex-1" />
                <MonitorStatusBadge />
                <CvOutputStatusBadge />
                <MidiStatusBadge />
                <CollaborationButton />
                <SelectionReadout />
            </Row>
        </footer>
    );
};
