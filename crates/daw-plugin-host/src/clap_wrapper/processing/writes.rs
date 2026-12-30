//! Retention of parameter writes the plugin has not taken, and their reporting.

use super::super::host_events::BlockHostWrites;
use super::super::instance::ClapWrapper;
use crate::traits::signal_pending_process_refusal;

impl ClapWrapper {
    /// Keep the writes of a block the plugin was not handed for the next one.
    /// `host_writes` carries every write the block admitted, led by the held
    /// writes that fitted beside them, and a resend among those stays one. A
    /// write a later one in the list replaces is skipped, so a parameter there
    /// is no room for is counted once. **Audio thread.**
    pub(in crate::clap_wrapper) fn keep_unhanded_writes(&mut self, host_writes: BlockHostWrites) {
        // SAFETY: `host_writes` describes `parameter_scratch` or nothing, and
        // the loop below writes only `held_host_writes`, never the scratch.
        let written = unsafe { host_writes.as_slice() };
        let dropped_before = self.held_host_writes.dropped;
        for (index, write) in written.iter().enumerate() {
            let replaced = written[index + 1..]
                .iter()
                .any(|later| later.param_id == write.param_id);
            if replaced {
                continue;
            }
            let resend = host_writes.resends & (1 << index) != 0;
            self.held_host_writes
                .hold(write.param_id, write.value, resend);
        }
        self.signal_first_dropped_write(dropped_before);
    }

    /// Settle the writes of a failed call, leaving out those `moved` marks by
    /// index: a resend has had its second attempt and is counted as lost, and
    /// every other write waits for a success. **Audio thread.**
    pub(in crate::clap_wrapper) fn keep_failed_writes(
        &mut self,
        host_writes: BlockHostWrites,
        moved: u64,
    ) {
        // SAFETY: as in `keep_unhanded_writes`.
        let written = unsafe { host_writes.as_slice() };
        let dropped_before = self.held_host_writes.dropped;
        for (index, write) in written.iter().enumerate() {
            if moved & (1 << index) != 0 {
                continue;
            }
            if host_writes.resends & (1 << index) != 0 {
                self.held_host_writes.dropped = self.held_host_writes.dropped.saturating_add(1);
                continue;
            }
            // Only a later write that is itself kept replaces this one.
            let replaced = written
                .iter()
                .enumerate()
                .skip(index + 1)
                .any(|(later, other)| {
                    other.param_id == write.param_id && moved & (1 << later) == 0
                });
            if replaced {
                continue;
            }
            self.held_host_writes
                .hold(write.param_id, write.value, true);
        }
        self.signal_first_dropped_write(dropped_before);
    }

    /// Wake the control path to report the first lost write. **RT-safe.**
    pub(in crate::clap_wrapper) fn signal_first_dropped_write(&self, dropped_before: u32) {
        if dropped_before == 0 && self.held_host_writes.dropped != 0 {
            signal_pending_process_refusal();
        }
    }

    /// One line per kind of value the plugin never took, each the first
    /// time it is asked after such a loss. **Control path only.**
    pub fn take_dropped_value_reports(&mut self) -> Vec<String> {
        let mut reports = Vec::new();
        let held = &mut self.held_host_writes;
        if held.dropped > 0 && !held.dropped_reported {
            held.dropped_reported = true;
            reports.push(format!(
                "[CLAP] '{}': {} parameter writes so far were never taken by the plugin",
                self.name, held.dropped
            ));
        }
        if self.withheld_midi > 0 && !self.withheld_midi_reported {
            self.withheld_midi_reported = true;
            reports.push(format!(
                "[CLAP] '{}' takes no MIDI on its note port; {} controller, pitch-bend and pressure messages were withheld from it",
                self.name, self.withheld_midi
            ));
        }
        reports
    }

    /// Say which values the plugin never took. Apart from the other
    /// observations because `Drop` says these too: what it counts there has no
    /// reporting visit left.
    pub(in crate::clap_wrapper) fn report_dropped_values(&mut self) {
        for report in self.take_dropped_value_reports() {
            eprintln!("{report}");
        }
    }

    /// Say out loud what the audio thread recorded.
    ///
    /// The audio thread cannot report anything itself — it may not allocate or
    /// take the I/O lock — so what it saw is left as a flag for the control path
    /// to read. Latched, so a plugin that fails every block still produces one
    /// line.
    pub(in crate::clap_wrapper) fn report_plugin_observations(&mut self) {
        self.report_dropped_values();
        if !self.process_refused || self.process_refusal_reported {
            return;
        }
        self.process_refusal_reported = true;
        eprintln!(
            "[CLAP] '{}' failed a process call; the host did not use its output for those blocks",
            self.name
        );
    }
}
