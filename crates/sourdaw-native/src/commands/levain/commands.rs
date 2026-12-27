use serde_json::Value;

use super::bank::LevainBankLayout;
use crate::state::AppState;

// ── Command bodies ──────────────────────────────────────────────────────────

/// Open an empty Levain bank under `bank_key`, replacing any bank already
/// there. Returns `{ "bankKey": … }`.
pub async fn begin_levain_bank(
    bank_key: String,
    instrument_id: String,
    state: &AppState,
) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    banks
        .begin(&bank_key, &instrument_id)
        .map_err(|error| error.to_string())?;
    Ok(serde_json::json!({ "bankKey": bank_key }))
}

/// Register one decoded file into a staged Levain bank. `pcm` is interleaved
/// f32 little-endian at `sample_rate`, `channels` 1 or 2. Returns
/// `{ "frames": n }`.
pub async fn register_levain_sample(
    bank_key: String,
    sample_id: String,
    sample_rate: f64,
    channels: u32,
    pcm: Vec<u8>,
    state: &AppState,
) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    let frames = banks
        .add_sample(&bank_key, &sample_id, sample_rate, channels, &pcm)
        .map_err(|error| error.to_string())?;
    Ok(serde_json::json!({ "frames": frames }))
}

/// Close a staged Levain bank against its zone layout, after which a device
/// naming this bank key can be built. Returns the bank's own totals.
pub async fn commit_levain_bank(
    bank_key: String,
    layout: Value,
    state: &AppState,
) -> Result<Value, String> {
    let layout: LevainBankLayout = serde_json::from_value(layout).map_err(|error| {
        format!("levain bank '{bank_key}' carries a layout this backend cannot read: {error}")
    })?;
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    banks
        .commit(&bank_key, layout)
        .map_err(|error| error.to_string())
}

/// Drop the Levain bank under `bank_key`, with its material and every
/// conversion of it. Returns `{ "bankKey": …, "released": bool }`.
///
/// This is how the renderer's decoded-bank lease reaches the native side: the
/// store holds a bank until this command takes it away, so a release that
/// never arrives is a bank that never goes. Releasing a key this process does
/// not hold answers `released: false`, not an error.
pub async fn release_levain_bank(bank_key: String, state: &AppState) -> Result<Value, String> {
    let mut banks = state
        .levain_banks
        .lock()
        .map_err(|error| format!("Failed to lock levain banks: {error}"))?;
    let released = banks.release(&bank_key);
    Ok(serde_json::json!({ "bankKey": bank_key, "released": released }))
}
