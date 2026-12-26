//! Target-independent NAM admission: one bounded scan of the model text, the
//! per-architecture structural and cost plan, and its memory envelope. Native
//! admission adds the capture-rate check, the per-sample work policy and the
//! instance ledger; the WaveNet parse runs the shared part alone, so a shape
//! that would overrun memory is refused before any buffer is built on either
//! target.
use super::NamModelError;

mod plan;
mod scan;

#[cfg(not(target_arch = "wasm32"))]
pub use plan::NativeNamPlan;
pub(super) use scan::admit_wavenet;
#[cfg(not(target_arch = "wasm32"))]
pub(super) use scan::{Scan, ScannedModel};

pub(super) const MIB: u64 = 1024 * 1024;
/// The parser envelope charges serde_json's 64-bit `Value` slot on every
/// target, so the browser and native admit the same documents.
const VALUE_SLOT: u64 = 32;
#[cfg(not(target_arch = "wasm32"))]
const _: () = assert!(std::mem::size_of::<serde_json::Value>() == 32);

/// Why NAM admission refused a model or a native preparation. Admission runs
/// on the control path only, so the owned variants never reach a callback.
#[derive(Clone, Debug, PartialEq)]
pub enum NamAdmissionError {
    /// A structural, cost, ledger or lifecycle policy; the reason names the
    /// field or limit that refused.
    Refused(&'static str),
    /// Another preparation already holds the native transaction.
    PreparationActive,
    /// A newer request superseded this preparation.
    Superseded,
    /// The config block is not valid JSON; carries the parser's detail.
    ConfigJson(String),
    /// The version, activation grammar or full model parse refused the file.
    Model(Box<NamModelError>),
}

impl core::fmt::Display for NamAdmissionError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("Native NAM refused: ")?;
        match self {
            Self::Refused(reason) => f.write_str(reason),
            Self::PreparationActive => f.write_str("preparation already active"),
            Self::Superseded => f.write_str("superseded preparation"),
            Self::ConfigJson(detail) => f.write_str(detail),
            Self::Model(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for NamAdmissionError {}

impl NamAdmissionError {
    pub(super) fn model(error: NamModelError) -> Self {
        Self::Model(Box::new(error))
    }
}

pub(super) fn refuse(reason: &'static str) -> NamAdmissionError {
    NamAdmissionError::Refused(reason)
}
pub(super) fn add(a: u64, b: u64) -> Result<u64, NamAdmissionError> {
    a.checked_add(b).ok_or_else(|| refuse("charge overflow"))
}
pub(super) fn mul(a: u64, b: u64) -> Result<u64, NamAdmissionError> {
    a.checked_mul(b).ok_or_else(|| refuse("charge overflow"))
}
fn bounded(value: u64, ceiling: u64, name: &'static str) -> Result<u64, NamAdmissionError> {
    if value == 0 || value > ceiling {
        return Err(refuse(name));
    }
    Ok(value)
}

#[cfg(test)]
mod tests;
