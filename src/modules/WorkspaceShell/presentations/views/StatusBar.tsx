import { type ReactElement } from 'react';

import { Row } from '#/components/layout';

import { useHasTransportMeter } from '../hooks/useHasTransportMeter';
import { useStatusBarMetricRefs } from '../hooks/useStatusBarMetricRefs';

import { AppUpdateBadge } from './AppUpdateBadge';
import { AudioStatus } from './AudioStatus';
import { CvOutputStatusBadge } from './CvOutputStatusBadge';
import { MidiStatusBadge } from './MidiStatusBadge';
import { MonitorStatusBadge } from './MonitorStatusBadge';
import { StatusBarMasterOutput } from './StatusBarMasterOutput';
import { CollaborationButton, NoticesButton, SelectionReadout } from './StatusBarReadouts';

const openThirdPartyLicenses = (): void => {
    window.open('/legal/THIRD-PARTY-NOTICES.md', '_blank');
};

export const StatusBar = (): ReactElement => {
    const { cpuAlertRef, sampleRateRef, latencyRef, ...audioStatusRefs } = useStatusBarMetricRefs();
    const hasTransportMeter = useHasTransportMeter();

    return (
        // A plain <footer aria-label> is a contentinfo landmark — reachable on demand,
        // silent otherwise. role="status" here made the whole subtree an aria-live
        // region while the frame ticks rewrite CPU / memory / latency / master-level
        // text nodes at animation-frame rate, so a screen reader narrated meter noise
        // continuously during playback. role="status" is now scoped to the one readout
        // that changes at human pace and carries meaning: the clip-selection label.
        <footer
            aria-label="Application status"
            // The Audio status card makes it focusable only while it hands it the focus.
            className="@container min-h-5 shrink-0 text-[11px] leading-4 tabular-nums text-text-tertiary focus:outline-none"
        >
            {/* As the footer narrows, latency leaves first, then the sample rate, both of which the card
                holds. What still does not fit goes onto further lines of the same height, never cut off. */}
            <Row
                wrap
                className="min-h-5 gap-x-[18px] whitespace-nowrap px-2 *:my-0.5 @max-[680px]:gap-x-2 @max-[400px]:gap-x-1.5"
            >
                <AudioStatus {...audioStatusRefs} onOpenLicenses={openThirdPartyLicenses} />
                {/* Shown by the frame tick only while the main thread is busy. Its width holds "100%", so that
                    a changing load does not move the line breaks. */}
                <span
                    ref={cpuAlertRef}
                    data-testid="status-cpu-alert"
                    className="min-w-[10.5ch] text-state-danger"
                    hidden
                />
                {/* The names are spoken and not drawn, and stand outside the figures, which scripts read bare. */}
                <span className="@max-[830px]:hidden">
                    <span className="sr-only">Sample rate </span>
                    <span ref={sampleRateRef} data-testid="status-sample-rate">
                        –
                    </span>
                </span>
                <span className="@max-[900px]:hidden">
                    <span className="sr-only">Output latency </span>
                    <span ref={latencyRef} data-testid="status-latency" className="inline-block min-w-[6.5ch]">
                        –
                    </span>
                </span>
                {/* Sends what follows to the right edge. Its margin cancels the gap before it, so that it never
                    starts a line: what wraps starts at the left. */}
                <div className="-ml-[18px] flex-1 @max-[680px]:-ml-2 @max-[400px]:-ml-1.5" />
                {hasTransportMeter ? null : <StatusBarMasterOutput />}
                <MonitorStatusBadge />
                <CvOutputStatusBadge />
                <AppUpdateBadge />
                <NoticesButton />
                <MidiStatusBadge />
                <CollaborationButton />
                <SelectionReadout />
            </Row>
        </footer>
    );
};
