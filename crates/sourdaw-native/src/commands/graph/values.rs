//! Value laws and mapping results shared by the lower graph owners.

use super::wire::StripReportPayload;
use crate::commands::graph_refusals::ValueRefusal;
use daw_engine::scheduler::GraphCommand;

pub(crate) fn finite(value: f64, what: &str) -> Result<f64, ValueRefusal> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(ValueRefusal::NotFinite {
            what: what.to_string(),
        })
    }
}

pub(crate) fn seconds_to_frames(
    seconds: f64,
    sample_rate: f32,
    what: &str,
) -> Result<u64, ValueRefusal> {
    let seconds = finite(seconds, what)?;
    if seconds < 0.0 {
        return Err(ValueRefusal::Negative {
            what: what.to_string(),
        });
    }
    // `as u64` saturates, so anything at or past 2^64 would arrive as
    // u64::MAX — a real frame at the end of time — instead of a refusal.
    // Every f64 below 2^64 converts faithfully, so the comparison is exact.
    let frames = (seconds * f64::from(sample_rate)).round();
    if frames >= 18_446_744_073_709_551_616.0 {
        return Err(ValueRefusal::ExceedsFrameRange {
            what: what.to_string(),
        });
    }
    Ok(frames as u64)
}

pub(in crate::commands::graph) struct MappedBatch {
    pub(in crate::commands::graph) ops: Vec<GraphCommand>,
    pub(in crate::commands::graph) reports: Vec<StripReportPayload>,
    pub(in crate::commands::graph) loop_enabled: Option<bool>,
    pub(in crate::commands::graph) authored_loop_frames_match: Option<bool>,
}

// `GraphCommand` carries whole clips and has no `Debug`; tests only need
// enough shape to satisfy `expect_err`.

impl std::fmt::Debug for MappedBatch {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("MappedBatch")
            .field("ops", &self.ops.len())
            .field("reports", &self.reports)
            .field("loop_enabled", &self.loop_enabled)
            .field(
                "authored_loop_frames_match",
                &self.authored_loop_frames_match,
            )
            .finish()
    }
}
