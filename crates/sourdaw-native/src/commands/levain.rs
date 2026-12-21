//! The control-side Levain sample-bank store, and the commands that fill and
//! empty it.
//!
//! A sampler sounds the bank loaded into it and nothing else, and loading one
//! is a sequence of allocations the audio thread may not perform (ADR 0020).
//! So the renderer stages a bank here — `begin_levain_bank`, one
//! `register_levain_sample` per decoded file, `commit_levain_bank` carrying the
//! zone layout — and the graph mapper builds each Levain device's instance from
//! the committed bank at strip construction (`commands::graph::map_device`).
//! `release_levain_bank` is the other end of that: the store never evicts, so
//! a bank stands until the renderer's own lease on the instrument ends and
//! releases it.
//!
//! ## One vocabulary, two runtimes
//!
//! The field names a bank arrives under are the worklet's own upload protocol
//! (`src/modules/Levain/repositories/sampleLoader/loadInstrumentFromManifest.ts`
//! posts them; `src/modules/AudioEngine/worklets/levainProcessor.ts` translates
//! them into `LevainInstance` calls). This store accepts the same field
//! vocabulary and translates it identically, so a strip that moves between the
//! browser runtime and the native one sounds the same bank rather than a
//! second reading of it. The three string encodings the worklet translates —
//! `loopMode`, `transitionType`, `dynamic` — are ported verbatim below.
//!
//! ## Rates
//!
//! A bank is authored at whatever rate its files were decoded at, which is not
//! necessarily the rate the engine runs at. Conversion happens here, on the
//! control thread, at build time: the material is resampled once per target
//! rate and cached, because a device built at 48 kHz and another built at the
//! same rate later must not pay for the conversion twice.

mod bank;
mod commands;
mod resample;
mod store;

#[cfg(test)]
mod tests;

pub(crate) use self::bank::LevainBankError;
pub use self::bank::{LevainBankLayout, LevainLegatoTransition, LevainZone};
pub use self::commands::{
    begin_levain_bank, commit_levain_bank, register_levain_sample, release_levain_bank,
};
pub use self::store::LevainBankStore;
