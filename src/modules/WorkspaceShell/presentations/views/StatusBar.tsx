import { type ReactElement } from 'react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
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
            // Takes focus from the Audio status card after a mouse user's close; Tab then starts at its first key.
            tabIndex={-1}
            className="@container min-h-5 shrink-0 text-[11px] leading-5 tabular-nums text-text-tertiary outline-none"
        >
            {/* As the footer narrows, latency leaves first, then the sample rate, both of which the card
                holds. What still does not fit goes onto further lines of the same height, never cut off. */}
            <Row
                wrap
                className="min-h-5 gap-x-[18px] whitespace-nowrap px-2 @max-[680px]:gap-x-2 @max-[400px]:gap-x-1.5"
            >
                <AudioStatus refs={refs} onOpenLicenses={openThirdPartyLicenses} />
                {/* Shown by the frame tick only while the main thread is busy. Its width holds "100%", so that
                    a changing load does not move the line breaks. */}
                <span
                    ref={refs.cpuAlert}
                    data-testid="status-cpu-alert"
                    className="min-w-[10.5ch] text-state-danger"
                    hidden
                />
                {/* The names are spoken and not drawn, and stand outside the figures, which scripts read bare. */}
                <span className="@max-[830px]:hidden">
                    <span className="sr-only">Sample rate </span>
                    <span ref={refs.sampleRate} data-testid="status-sample-rate">
                        –
                    </span>
                </span>
                <span className="@max-[900px]:hidden">
                    <span className="sr-only">Output latency </span>
                    <span ref={refs.latency} data-testid="status-latency" className="inline-block min-w-[6.5ch]">
                        –
                    </span>
                </span>
                {/* One item, so that a line never breaks between the word, the meter and the figure. */}
                <Row aria-hidden="true" gap={1} shrink={false} className="h-5">
                    <span>Out</span>
                    <DawMeterBar className="w-16" fillRef={refs.masterLevelBar} fillClassName="duration-75" />
                    <span
                        ref={refs.masterLevelText}
                        data-testid="status-level"
                        title="Output level"
                        className="w-[9ch] text-right"
                    >
                        {/* Before the first meter tick, no output level has been measured. */}
                        n/a
                    </span>
                </Row>
                {/* Sends what follows to the right edge. Its margin cancels the gap before it, so that it never
                    starts a line: what wraps starts at the left. */}
                <div className="-ml-[18px] flex-1 @max-[680px]:-ml-2 @max-[400px]:-ml-1.5" />
                <MonitorStatusBadge />
                <CvOutputStatusBadge />
                <MidiStatusBadge />
                <CollaborationButton />
                <SelectionReadout />
            </Row>
        </footer>
    );
};
