use super::state::GraphRegistry;
use super::strips::{StripKind, VcaEntry};

impl GraphRegistry {
    pub(in crate::commands::graph) fn has_vca(&self, vca_id: &str) -> bool {
        self.vcas.contains_key(vca_id)
    }

    pub(in crate::commands::graph) fn vca(&self, vca_id: &str) -> Option<&VcaEntry> {
        self.vcas.get(vca_id)
    }

    pub(in crate::commands::graph) fn vca_count(&self) -> usize {
        self.vcas.len()
    }

    pub(in crate::commands::graph) fn insert_vca(&mut self, vca_id: String, entry: VcaEntry) {
        self.vcas.insert(vca_id, entry);
    }

    pub(in crate::commands::graph) fn any_soloed(&self) -> bool {
        self.vcas.values().any(|vca| vca.soloed) || self.strips.values().any(|strip| strip.soloed)
    }

    pub(in crate::commands::graph) fn set_strip_vca_multiplier(
        &mut self,
        strip_id: &str,
        multiplier: f32,
    ) -> bool {
        let Some(strip) = self.strips.get_mut(strip_id) else {
            return false;
        };
        strip.vca_multiplier = multiplier;
        true
    }

    pub(in crate::commands::graph) fn assign_strip_vca(
        &mut self,
        strip_id: &str,
        vca_id: Option<String>,
    ) -> Option<(StripKind, usize)> {
        let strip = self.strips.get_mut(strip_id)?;
        strip.vca_id = vca_id;
        Some((strip.kind, strip.native_id))
    }

    pub(in crate::commands::graph) fn set_strip_solo(
        &mut self,
        strip_id: &str,
        soloed: bool,
    ) -> Option<(StripKind, usize)> {
        let strip = self.strips.get_mut(strip_id)?;
        strip.soloed = soloed;
        Some((strip.kind, strip.native_id))
    }

    pub(in crate::commands::graph) fn set_strip_solo_safe(
        &mut self,
        strip_id: &str,
        solo_safe: bool,
    ) -> Option<(StripKind, usize)> {
        let strip = self.strips.get_mut(strip_id)?;
        strip.solo_safe = solo_safe;
        Some((strip.kind, strip.native_id))
    }

    pub(in crate::commands::graph) fn set_vca_mute(
        &mut self,
        vca_id: &str,
        muted: bool,
    ) -> Option<usize> {
        let vca = self.vcas.get_mut(vca_id)?;
        vca.muted = muted;
        Some(vca.native_id)
    }

    pub(in crate::commands::graph) fn set_vca_solo(
        &mut self,
        vca_id: &str,
        soloed: bool,
    ) -> Option<usize> {
        let vca = self.vcas.get_mut(vca_id)?;
        vca.soloed = soloed;
        Some(vca.native_id)
    }

    pub(in crate::commands::graph) fn remove_vca_and_detach(
        &mut self,
        vca_id: &str,
    ) -> Option<usize> {
        let vca = self.vcas.remove(vca_id)?;
        for strip in self.strips.values_mut() {
            if strip.vca_id.as_deref() == Some(vca_id) {
                strip.vca_id = None;
            }
        }
        Some(vca.native_id)
    }
}
