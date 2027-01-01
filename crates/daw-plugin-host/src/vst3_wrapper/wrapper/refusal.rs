//! Refusal reporting and out-of-service state.

use super::*;

impl super::Vst3Wrapper {
    /// Record a refused process call, and wake the control path the first time.
    ///
    /// Audio thread. One release store, and only on the first refusal: a plugin
    /// refusing every block latches once and then costs one bool test.
    pub(in crate::vst3_wrapper) fn latch_process_refusal(&mut self) {
        if self.process_refused {
            return;
        }
        self.process_refused = true;
        signal_pending_process_refusal();
    }

    /// Say out loud what the audio thread and the plugin's callbacks recorded.
    ///
    /// The audio thread cannot report anything itself — it may not allocate or
    /// take the I/O lock — so what it saw is left as a flag for the control path
    /// to read. The restart flags this host does not act on are named for the
    /// same reason: a behaviour difference nobody prints has no evidence of
    /// itself. Both are latched, so a plugin that misbehaves on every block still
    /// produces one line.
    pub(in crate::vst3_wrapper) fn report_plugin_observations(&mut self) {
        if self.process_refused && !self.process_refusal_reported {
            self.process_refusal_reported = true;
            eprintln!(
                "[VST3] '{}' refused a process call; blocks pass through it unprocessed",
                self.instance.name()
            );
        }

        self.report_dropped_values();

        if let Some(report) = self.take_layout_refusal_report() {
            eprintln!("{report}");
        }

        let unhandled = self.instance.host.state.unhandled_restart_flags();
        if unhandled != self.reported_restart_flags {
            self.reported_restart_flags = unhandled;
            eprintln!(
                "[VST3] '{}' asked for restart flags this host does not act on: {unhandled:#010x}",
                self.instance.name()
            );
        }
    }

    /// Say how many parameter values were lost. Apart from the other
    /// observations because `Drop` says these too: an offline instance gets no
    /// reporting visit.
    pub(in crate::vst3_wrapper) fn report_dropped_values(&mut self) {
        for report in self.take_dropped_value_reports() {
            eprintln!("{report}");
        }
    }

    /// The lines saying how many writes and processor reports were refused,
    /// each kind the first time it is asked after its first loss. **Control
    /// path only.**
    pub(in crate::vst3_wrapper) fn take_dropped_value_reports(&mut self) -> Vec<String> {
        let mut reports = Vec::new();
        let edits = self.instance.host.state.dropped_parameter_edits();
        if edits != 0 && !self.dropped_edits_reported {
            self.dropped_edits_reported = true;
            reports.push(format!(
                "[VST3] '{}': {edits} parameter edits so far were never taken by its processor",
                self.instance.name()
            ));
        }

        let lost = self.instance.host.state.dropped_controller_updates();
        if lost != 0 && !self.dropped_reports_reported {
            self.dropped_reports_reported = true;
            reports.push(format!(
                "[VST3] '{}': {lost} processor reports so far never reached the plugin's editor",
                self.instance.name()
            ));
        }
        reports
    }
    pub(in crate::vst3_wrapper) fn report_layout_refusal(&mut self, reason: &Vst3Error) {
        self.layout_refusal = Some(reason.to_string());
        self.layout_refusal_reported = false;
        self.processing.request_stop();
        signal_pending_process_refusal();
        signal_pending_service_change();
    }
    /// The line saying this slot is out of service for a layout the host
    /// refused, the first time it is asked after the refusal; `None` once it
    /// has been taken, or while no refusal stands. **Control path only.**
    pub fn take_layout_refusal_report(&mut self) -> Option<String> {
        if self.layout_refusal_reported {
            return None;
        }
        let report = self.layout_refusal_line()?;
        self.layout_refusal_reported = true;
        Some(report)
    }

    /// The line naming the layout the host refused and what happens to the
    /// slot's blocks, while a refusal stands.
    pub(in crate::vst3_wrapper) fn layout_refusal_line(&self) -> Option<String> {
        let reason = self.layout_refusal.as_ref()?;
        let suffix = format!("; {}", self.unserved_block_handling());
        let reason_budget = MAX_LAYOUT_REFUSAL_LINE_BYTES.saturating_sub(suffix.len());
        Some(format!(
            "{}{suffix}",
            truncate_utf8_with_ellipsis(reason, reason_budget)
        ))
    }

    /// What a slot out of service does with its blocks.
    pub(in crate::vst3_wrapper) fn unserved_block_handling(&self) -> &'static str {
        if self.fails_silent() {
            "its blocks are silenced"
        } else {
            "its blocks pass through unprocessed"
        }
    }

    /// The reason this slot is out of service now, or `None` while it is
    /// served. A refused layout outranks a refused start.
    pub(in crate::vst3_wrapper) fn out_of_service_reason(&self) -> Option<String> {
        if let Some(line) = self.layout_refusal_line() {
            return Some(line);
        }
        // A found refusal is current only while the plugin is still not in the
        // processing state.
        let refused_now = self.start_refusal_signalled && !self.processing.is_processing();
        // The refused-start path hands the engine's input back for every
        // plugin, instrument or not (`pass_through`).
        refused_now.then(|| crate::traits::PROCESSING_START_REFUSED_REASON.to_string())
    }
}
