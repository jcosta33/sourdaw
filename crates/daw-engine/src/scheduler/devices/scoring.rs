//! The Tuner body, its control-thread telemetry and the names it refuses.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::primitives::sanitize::sanitize_block;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicI32;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// The Tuner parameter names [`ScoringBody`] refuses at both of its doors —
/// the live [`ScoringBody::set_param`] and the record's
/// [`ScoringBody::load_patch`].
///
/// `instrument` allocates when it lands. Its arm calls
/// `PolyStringTracker::set_guitar_standard` or `set_bass_4`, and both go
/// through `set_strings` (`crates/scoring/src/poly.rs`), which builds a fresh
/// `Vec` of targets, of band-pass filters and of detectors, one analysis
/// buffer per string, a position table and a scratch window — plus a
/// `YinDetector` per string, each of which allocates five `Vec`s of its own.
///
/// `poly` is a bool store, but what it stores is the enable on the tracker
/// those strings were built for, and the bass configuration allocates *inside*
/// `process`: `set_strings` sizes every per-string buffer for the lowest
/// string's band, so at 88.2 and 96 kHz the A1, D2 and G2 detectors are each
/// handed a window twice the length their own FFT scratch was built for and
/// `YinDetector::detect` resizes it on the audio thread
/// (`crates/scoring/src/yin.rs`, issue #4209). Arming the tracker is therefore
/// the same hazard one hop later rather than a safe write.
///
/// Unlike [`BACTERIA_CONTROL_THREAD_ONLY`], whose name is *allowed* on the
/// control thread and lands through [`BacteriaBody::load_patch`], these two
/// are refused on BOTH doors. The reason is not which thread may run the
/// allocation but that neither name belongs to this device: the Tuner's
/// descriptor (`native-scoring`,
/// `src/modules/Arrangement/models/PluginDescriptors/NativeDspDescriptors.ts`)
/// declares `a4_hz`, `mute` and `tone` and nothing else, no producer spells
/// either name, and the native Tuner is the monophonic analyser. A record or a
/// live write carrying one is a producer that lost track of the device, and
/// admitting it on the record door would arm a tracker the very next callback
/// allocates for.
pub(in crate::scheduler::devices) const SCORING_NATIVE_REFUSED: &[&str] = &["poly", "instrument"];
/// One coherent-enough reading of what the Tuner heard, in plain numbers.
///
/// `Copy` and field-for-field the atomics below, so a control-thread caller
/// reads the channel once and then works from a value nothing can move under
/// it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ScoringReading {
    pub active: bool,
    pub frequency: f32,
    pub cents: f32,
    pub confidence: f32,
    pub note_index: u32,
    pub octave: i32,
    pub midi_note: i32,
}

/// Where the Tuner publishes what it heard, for a reader on another thread.
///
/// This is the real-time-to-control seam for a body whose whole product is a
/// reading rather than a signal. One writer — [`ScoringBody::process`], on the
/// audio thread, once per block — and any number of readers on the command
/// thread ([`GraphRegistry::scoring_readings`],
/// `crates/sourdaw-native/src/commands/graph.rs`). Atomics only: no lock a
/// callback could be made to wait on, and no allocation, because a publish
/// happens inside the render callback (ADR 0020).
///
/// A read may tear across fields — a frequency from one block beside a note
/// index from the next. That is accepted rather than fenced, because this is a
/// meter and not project truth: the worst a torn read shows is one animation
/// frame of a needle placed against the previous detection, which the next
/// frame corrects. Nothing downstream stores it, and nothing decides anything
/// from it. A seam that had to be coherent would need a sequence counter, and
/// paying for one here would put a retry loop on the reader to fix a pixel.
///
/// The three `f32` fields travel as `f32::to_bits`, because the platform's
/// atomics are integer-width: there is no `AtomicF32` in `core`, and a
/// bit-pattern round trip is exact for every finite value and every NaN
/// payload the detector can produce.
#[derive(Debug, Default)]
pub struct ScoringTelemetry {
    active: AtomicBool,
    frequency: AtomicU32,
    cents: AtomicU32,
    confidence: AtomicU32,
    note_index: AtomicU32,
    octave: AtomicI32,
    midi_note: AtomicI32,
}

impl ScoringTelemetry {
    /// Publish what `engine` is currently holding.
    ///
    /// `Relaxed` throughout: the fields carry no ordering claim about one
    /// another (see the struct doc on tearing), and there is no other memory
    /// whose visibility this publish is meant to release.
    ///
    /// Real-time safe — seven integer stores, no allocation, no lock.
    pub fn publish(&self, engine: &scoring::ScoringEngine) {
        self.frequency
            .store(engine.frequency.to_bits(), Ordering::Relaxed);
        self.cents.store(engine.cents.to_bits(), Ordering::Relaxed);
        self.confidence
            .store(engine.confidence.to_bits(), Ordering::Relaxed);
        self.note_index
            .store(engine.note_index as u32, Ordering::Relaxed);
        self.octave.store(engine.octave, Ordering::Relaxed);
        self.midi_note.store(engine.midi_note, Ordering::Relaxed);
        self.active.store(engine.active, Ordering::Relaxed);
    }

    /// Read the channel once, as one value.
    pub fn snapshot(&self) -> ScoringReading {
        ScoringReading {
            active: self.active.load(Ordering::Relaxed),
            frequency: f32::from_bits(self.frequency.load(Ordering::Relaxed)),
            cents: f32::from_bits(self.cents.load(Ordering::Relaxed)),
            confidence: f32::from_bits(self.confidence.load(Ordering::Relaxed)),
            note_index: self.note_index.load(Ordering::Relaxed),
            octave: self.octave.load(Ordering::Relaxed),
            midi_note: self.midi_note.load(Ordering::Relaxed),
        }
    }
}
/// The Tuner, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's
/// analysis window, its two autocorrelation buffers and the poly tracker's
/// per-string state would set the size of every command the engine sends.
///
/// This hosts [`scoring::ScoringEngine`] rather than
/// `scoring::ScoringInstance`, which is the wasm binding: the instance owns its
/// own pair of output buffers so a worklet can read back through a pointer,
/// and a host handed the callback's own pair has nothing to do with them.
///
/// The audio it is handed leaves unchanged — the analyser is an insert that
/// listens. What it produces is the reading on [`Self::telemetry`], which
/// leaves the audio thread through atomics rather than over a port: the native
/// session has no worklet `MessagePort`, and the renderer already polls the
/// engine's transport once an animation frame
/// (`engine_transport_position`, `crates/sourdaw-native/src/commands/engine_transport.rs`),
/// so the reading rides that poll rather than waking the renderer per block.
pub struct ScoringBody {
    engine: scoring::ScoringEngine,
    telemetry: Arc<ScoringTelemetry>,
}

impl ScoringBody {
    /// Build the analyser on the control thread — `ScoringEngine::new`
    /// allocates the analysis ring, the extraction window, YIN's and MPM's
    /// autocorrelation buffers and the poly tracker's per-string state, none of
    /// which the audio thread may do (ADR 0020).
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            engine: scoring::ScoringEngine::new(sample_rate),
            telemetry: Arc::new(ScoringTelemetry::default()),
        }
    }

    /// Analyse the block and hand it on.
    ///
    /// One `process` call for the whole callback rather than fixed runs, unlike
    /// every other body here: the analyser's hop is sample-counted inside
    /// `ScoringEngine::process` (`AnalysisBuffer::push` answers when a hop has
    /// filled), so the call length does not move an analysis tick and a block
    /// split into runs would produce the same detections at the same samples.
    ///
    /// The samples are then scrubbed of non-finite values exactly as the
    /// worklet scrubs its own output before returning it
    /// (`ScoringInstance::process`). The scrubbed count is dropped here for the
    /// reason [`GlutenBody::process`] gives: the web path reports it as device
    /// health over a port this body does not have.
    ///
    /// The reading is published after the scrub, once per block, so a
    /// control-side reader taking it between callbacks sees the newest
    /// detection this body has made.
    ///
    /// Nothing here allocates: the engine's state is all preallocated, the
    /// scrub is in place, and the publish is seven integer stores.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.engine.process(left, right);
        sanitize_block(left);
        sanitize_block(right);
        self.telemetry.publish(&self.engine);
    }

    /// Write one of the analyser's own parameters by name, from the audio
    /// thread.
    ///
    /// Real-time safe, and the refusal is part of what makes it so. The name
    /// arrives inline in the command ([`BuiltinParamName`]) and
    /// `ScoringEngine::set_param` resolves it by comparison, but not every arm
    /// it resolves to is a field write: the two names in
    /// [`SCORING_NATIVE_REFUSED`] are dropped here rather than forwarded,
    /// because `instrument` rebuilds the poly tracker's per-string state as it
    /// lands and `poly` arms detectors that resize their own scratch inside
    /// `process`. The comparison is against borrowed `&str`s, so the refusal
    /// itself owns nothing.
    ///
    /// Everything forwarded is a field write or a fixed-size retune of state
    /// the constructor already built: the concert-A reference, the transpose
    /// and capo offsets, the tone generator and the output mute.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if SCORING_NATIVE_REFUSED.contains(&name) {
            return;
        }
        self.engine.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// The two [`SCORING_NATIVE_REFUSED`] names are dropped here too — this is
    /// the one body whose refusal is not about which thread may allocate but
    /// about what the device is, so a persisted record naming the poly tracker
    /// leaves the native Tuner the monophonic analyser it is rather than
    /// building strings the next callback would allocate for. Refused on this
    /// door on its own account, against the engine directly as
    /// [`BacteriaBody::load_patch`] writes it, so the record door does not
    /// hold only for as long as the live one happens to.
    ///
    /// Ordered through [`precedence_first`] and
    /// [`BuiltinEffectType::patch_precedence`] like every other body's patch,
    /// even though this type's law is empty and the ordering is the identity:
    /// one code path, so a future aliasing pair is answered where the others
    /// are.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Scoring.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            if SCORING_NATIVE_REFUSED.contains(&name) {
                continue;
            }
            self.engine.set_param(name, value);
        }
    }

    /// A second handle on this body's detection channel.
    ///
    /// Taken control-side before the body crosses the ring
    /// ([`PluginCore::scoring_telemetry`]), because afterwards the body belongs
    /// to the audio thread and nothing on this side can reach it again.
    pub(in crate::scheduler::devices) fn telemetry(&self) -> Arc<ScoringTelemetry> {
        Arc::clone(&self.telemetry)
    }
}

#[cfg(test)]
mod tests;
