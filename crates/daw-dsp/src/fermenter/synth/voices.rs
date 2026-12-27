//! Note-on/off routing, MPE expression, and voice capacity.

use super::super::layer::Layer;
use super::super::voice::note_frequency;
use super::{MasterSynth, MAX_LAYERS};

impl MasterSynth {
    pub fn note_on(&mut self, note: u8, velocity: u8) {
        self.note_on_with_channel(note, velocity, 0);
    }

    /// Note-on carrying the MPE member channel that owns the note. Channel 0 is
    /// the non-MPE default and what `note_on` uses.
    pub fn note_on_with_channel(&mut self, note: u8, velocity: u8, channel: u8) {
        // Resolved and recorded **above the playability filter below**, and that
        // placement is the whole point — see `last_played_freq`. A note the
        // player played is a note the player played whether or not any given
        // layer was in range, unmuted and solo-eligible at the time.
        let destination_freq = note_frequency(note);
        let glide_origin = self.last_played_freq.unwrap_or(destination_freq);
        self.last_played_freq = Some(destination_freq);

        let any_solo = self.layers[..self.num_active_layers].iter().any(|l| l.solo);
        let mut playable_layers = [0; MAX_LAYERS];
        let mut playable_count = 0;
        for (index, layer) in self.layers[..self.num_active_layers].iter().enumerate() {
            if layer.muted {
                continue;
            }
            if any_solo && !layer.solo {
                continue;
            }
            if playable_count == self.max_voices {
                break;
            }
            playable_layers[playable_count] = index;
            playable_count += 1;
        }

        self.make_voice_capacity_available(playable_count);
        for layer_index in playable_layers.into_iter().take(playable_count) {
            self.layers[layer_index].note_on_with_channel(note, velocity, channel, glide_origin);
        }
    }

    fn make_voice_capacity_available(&mut self, incoming_voices: usize) {
        let active_voices = self
            .layers
            .iter()
            .map(Layer::active_voice_count)
            .sum::<usize>();
        let voices_to_retire = active_voices
            .saturating_add(incoming_voices)
            .saturating_sub(self.max_voices);

        for _ in 0..voices_to_retire {
            let any_solo = self.layers[..self.num_active_layers]
                .iter()
                .any(|layer| layer.solo);
            let mut hidden_target = None;
            for (layer_index, layer) in self.layers.iter().enumerate() {
                let renderable = layer_index < self.num_active_layers
                    && !layer.muted
                    && (!any_solo || layer.solo);
                if renderable {
                    continue;
                }
                let Some((voice_index, amplitude)) = layer.quietest_active_voice() else {
                    continue;
                };
                if hidden_target.is_none_or(|(_, _, lowest_amplitude)| amplitude < lowest_amplitude)
                {
                    hidden_target = Some((layer_index, voice_index, amplitude));
                }
            }
            if let Some((layer_index, voice_index, _)) = hidden_target {
                self.layers[layer_index].kill_voice(voice_index);
                continue;
            }

            let mut target = None;
            for (layer_index, layer) in self.layers.iter().enumerate() {
                let Some((voice_index, amplitude)) = layer.quietest_active_voice() else {
                    continue;
                };
                if target.is_none_or(|(_, _, lowest_amplitude)| amplitude < lowest_amplitude) {
                    target = Some((layer_index, voice_index, amplitude));
                }
            }
            let Some((layer_index, voice_index, _)) = target else {
                break;
            };
            self.layers[layer_index].move_voice_to_steal_tail(voice_index);
        }
    }

    pub fn note_off(&mut self, note: u8) {
        self.note_off_matching(note, None);
    }

    /// Note-off narrowed to one MPE member channel. `None` releases every voice
    /// at that pitch — see `Layer::note_off_matching`.
    pub fn note_off_matching(&mut self, note: u8, channel: Option<u8>) {
        for layer in &mut self.layers[..self.num_active_layers] {
            layer.note_off_matching(note, channel);
        }
    }

    /// Apply MPE per-note expression to every playable layer holding `note` on
    /// `channel` (audit MD-2). Mirrors `note_on`'s layer fan-out so a stacked
    /// patch bends as one instrument.
    pub fn note_expression(
        &mut self,
        note: u8,
        channel: u8,
        bend_semitones: f32,
        pressure: f32,
        slide: f32,
    ) {
        for layer in &mut self.layers[..self.num_active_layers] {
            layer.note_expression(note, channel, bend_semitones, pressure, slide);
        }
    }

    pub fn active_voice_count(&self) -> usize {
        self.layers[..self.num_active_layers]
            .iter()
            .map(|l| l.active_voice_count())
            .sum()
    }

    pub(super) fn renderable_active_voice_count(&self) -> usize {
        let any_solo = self.layers[..self.num_active_layers]
            .iter()
            .any(|layer| layer.solo);
        self.layers[..self.num_active_layers]
            .iter()
            .filter(|layer| !layer.muted && (!any_solo || layer.solo))
            // A stolen voice fading out in a crossfade slot is still audible
            // output. Counting only playable voices would let the lifecycle
            // check sleep the render path mid-fade, which reintroduces the
            // discontinuity the fade exists to remove.
            .map(|layer| layer.active_voice_count() + layer.fading_steal_tail_count())
            .sum()
    }
}
