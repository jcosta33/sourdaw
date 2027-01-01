use super::super::mic::MAX_MIC_POSITIONS;
use super::super::types::*;
use super::super::zone::SamplePool;
use super::LevainVoice;
use crate::primitives::db_to_linear;

/// Where a zone's velocity layer sits on the normalized CC1 dynamic axis: the
/// midpoint of its authored velocity range.
fn velocity_layer_center(vel: VelRange) -> f32 {
    (vel.lo as f32 + vel.hi as f32) * 0.5 / 127.0
}

impl LevainVoice {
    /// Attach a second, velocity-adjacent zone on mic position `mic` that CC1
    /// can blend towards (audit F6). Independent of `crossfade_playback`,
    /// which legato owns, so the two features never contend for one stream
    /// slot. Production attachments go through
    /// `set_dynamic_layer_following_primary` so the layer shares the primary's
    /// humanized or elapsed recording position.
    pub fn set_dynamic_layer(
        &mut self,
        mic: usize,
        zone: &Zone,
        primary: &Zone,
        note: u8,
        pool: &SamplePool,
    ) {
        let Some(layer) = self.layer_secondary.get_mut(mic) else {
            return;
        };
        layer.configure_with_pool(
            &zone.sample,
            note,
            db_to_linear(zone.gain_db),
            pool,
            self.sample_rate,
        );
        self.layer_primary_center[mic] = velocity_layer_center(primary.vel);
        self.layer_secondary_center[mic] = velocity_layer_center(zone.vel);
        self.layer_attached[mic] = true;
        self.layer_active = true;
    }

    /// Drop the CC1 dynamic-layer attachment, its playback streams and its
    /// blend weights/centres. A retargeted or cleared layer must not leave a
    /// stale stream active at the previous note's pitch.
    pub fn clear_dynamic_layer(&mut self) {
        self.layer_active = false;
        self.layer_attached = [false; MAX_MIC_POSITIONS];
        self.layer_gain_primary = [1.0; MAX_MIC_POSITIONS];
        self.layer_gain_secondary = [0.0; MAX_MIC_POSITIONS];
        self.layer_primary_center = [0.0; MAX_MIC_POSITIONS];
        self.layer_secondary_center = [0.0; MAX_MIC_POSITIONS];
        for layer in self.layer_secondary.iter_mut() {
            layer.active = false;
        }
    }

    pub(super) fn clear_layer_crossfade(&mut self) {
        for layer in self.layer_crossfade_playback.iter_mut() {
            layer.active = false;
        }
        self.layer_crossfade_gain_primary = [1.0; MAX_MIC_POSITIONS];
        self.layer_crossfade_gain_secondary = [0.0; MAX_MIC_POSITIONS];
    }

    /// Attach an adjacent zone to a fresh note, including a humanized one, or
    /// re-attach it after a glide or true-legato transition, at the elapsed
    /// recording position the primary stream reached. The primary's position
    /// is in its own recording's frames; convert that time through the layer's
    /// decoded rate before seeking, exactly as the ready primary was sought. A
    /// layer started at frame zero would miss the primary's recorded start,
    /// whether that offset came from humanization or elapsed playback.
    pub fn set_dynamic_layer_following_primary(
        &mut self,
        mic: usize,
        zone: &Zone,
        primary: &Zone,
        note: u8,
        pool: &SamplePool,
    ) {
        let Some(playback) = self.playback.get(mic) else {
            return;
        };
        let primary_rate = pool
            .get(playback.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        if primary_rate <= 0.0 {
            return;
        }
        let elapsed_secs =
            (playback.position - f64::from(playback.start)) / f64::from(primary_rate);
        let Some(layer) = self.layer_secondary.get_mut(mic) else {
            return;
        };
        layer.configure_with_pool(
            &zone.sample,
            note,
            db_to_linear(zone.gain_db),
            pool,
            self.sample_rate,
        );
        let layer_rate = pool
            .get(layer.sample_id)
            .map_or(self.sample_rate, |sample| sample.sample_rate);
        layer.seek_to(f64::from(layer.start) + elapsed_secs * f64::from(layer_rate));
        self.layer_primary_center[mic] = velocity_layer_center(primary.vel);
        self.layer_secondary_center[mic] = velocity_layer_center(zone.vel);
        self.layer_attached[mic] = true;
        self.layer_active = true;
    }

    /// Update this block's CC1-derived blend weights for the primary zone and
    /// the attached dynamic layer. `cc1` is the engine's smoothed 0..1 CC1
    /// position and spans the whole range across each attached position's
    /// pair, the higher velocity-range centre taking the higher CC1 side. A
    /// no-op on positions without an attached layer.
    pub fn update_dynamic_layer_gains(&mut self, cc1: f32) {
        for mic in 0..MAX_MIC_POSITIONS {
            if !self.layer_attached[mic] {
                continue;
            }
            let (primary, secondary) = super::super::expression::dynamic_layer_gains(
                cc1,
                self.layer_primary_center[mic],
                self.layer_secondary_center[mic],
            );
            self.layer_gain_primary[mic] = primary;
            self.layer_gain_secondary[mic] = secondary;
        }
    }
}
