use super::BacteriaEngine;

#[cfg(test)]
mod tests;

/// Routing mode — how the band chains are wired to each other.
///
/// `Parallel` and `MidSide` split first and combine after, so the chains never
/// see each other's output. `Serial` chains them instead: the whole signal
/// enters band 0's chain and each band's output is the next band's input, the
/// device output being the last band's. That is what a Serial/Parallel switch
/// means wherever a host offers one over a rack of effect lanes — Ableton's
/// Effect Rack chains, Bitwig's FX Chain against its FX Layer, which is the
/// convention `NodeGraphEditor.tsx` names as this panel's model — and the
/// panel promises nothing narrower than "choose how the bands behave".
///
/// The crossover therefore has nothing to do under `Serial`: a chain carries
/// one signal, not a set of slices, so `crossoverFreq*` shapes nothing while
/// this mode is selected. `bandCount` still decides how many chains are in the
/// cascade. This is the mode's definition rather than a gap in it — the
/// alternative, injecting each band's slice at its own stage, would need every
/// slice delayed by the chain built ahead of it, which is six more delay lines
/// as long as the whole cascade.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum RoutingMode {
    Serial,
    Parallel,
    MidSide,
}

impl RoutingMode {
    pub(super) fn from_index(i: u32) -> Self {
        match i {
            0 => Self::Serial,
            1 => Self::Parallel,
            _ => Self::MidSide,
        }
    }
}

impl BacteriaEngine {
    pub(super) fn process_bands(&mut self, in_l: f32, in_r: f32) -> (f32, f32) {
        // Check if any band is soloed
        let any_solo = self.bands[..self.band_count].iter().any(|b| b.solo);

        // Process each band and sum
        let mut sum_l = 0.0_f32;
        let mut sum_r = 0.0_f32;

        match self.routing {
            RoutingMode::Parallel => {
                for b in 0..self.band_count {
                    if any_solo && !self.bands[b].solo {
                        self.bands[b].skip_sample();
                        continue;
                    }
                    let offsets = self.band_mod_offsets(b);
                    let (bl, br) =
                        self.bands[b].process_sample(self.bands_l[b], self.bands_r[b], offsets);
                    sum_l += bl;
                    sum_r += br;
                }
            }
            RoutingMode::Serial => {
                // The chain carries the whole signal, not a slice of it:
                // band 0 processes the input, band 1 processes band 0's
                // output, and the device output is the last band's. This
                // arm used to be written alongside `Parallel` and summed
                // slices exactly like it, so selecting Serial — which is
                // the shipped patch default — changed nothing at all.
                //
                // The crossover still ran above and its slices are
                // deliberately left unread here rather than the split being
                // skipped: its biquads would otherwise sit frozen on
                // whatever was in flight and replay it the moment the mode
                // changed back, which is the same stale-state fault the
                // alignment rings are kept moving for.
                let mut chain_l = in_l;
                let mut chain_r = in_r;
                for b in 0..self.band_count {
                    let (bl, br) = if self.bands[b].contributes(any_solo) {
                        let offsets = self.band_mod_offsets(b);
                        self.bands[b].process_sample(chain_l, chain_r, offsets)
                    } else {
                        // Bypassing a link in a chain passes the signal on;
                        // it does not cut it. Still routed through the
                        // band's alignment so the cascade's total delay —
                        // the number the host was given — does not move
                        // when a band is soloed or muted.
                        self.bands[b].pass_through_sample(chain_l, chain_r)
                    };
                    chain_l = bl;
                    chain_r = br;
                }
                sum_l = chain_l;
                sum_r = chain_r;
            }
            RoutingMode::MidSide => {
                // Encode to M/S
                let mid = (in_l + in_r) * 0.5;
                let side = (in_l - in_r) * 0.5;

                // Process mid through band 0, side through band 1
                let (pm, _) = if self.band_count > 0 {
                    let offsets = self.band_mod_offsets(0);
                    self.bands[0].process_sample(mid, mid, offsets)
                } else {
                    (mid, mid)
                };
                let (ps, _) = if self.band_count > 1 {
                    let offsets = self.band_mod_offsets(1);
                    self.bands[1].process_sample(side, side, offsets)
                } else {
                    (side, side)
                };

                let pm = self.mid_alignment.process(pm, &self.ms_kernels);
                let ps = self.side_alignment.process(ps, &self.ms_kernels);

                // Decode back to L/R
                sum_l = pm + ps;
                sum_r = pm - ps;

                // M/S only drives bands 0 and 1. The rest still have to
                // advance, or switching back to Parallel replays whatever
                // they were holding when the mode changed.
                for b in 2..self.band_count {
                    self.bands[b].skip_sample();
                }
            }
        }
        (sum_l, sum_r)
    }
}
