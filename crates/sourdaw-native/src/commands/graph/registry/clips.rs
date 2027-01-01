use super::state::GraphRegistry;
use super::strips::RealizedClip;
use std::sync::Arc;

impl GraphRegistry {
    pub(in crate::commands::graph) fn strip_clips(
        &self,
        strip_id: &str,
    ) -> Option<&Arc<Vec<RealizedClip>>> {
        self.strips.get(strip_id).map(|strip| &strip.clips)
    }

    pub(in crate::commands::graph) fn push_strip_clip(
        &mut self,
        strip_id: &str,
        clip: RealizedClip,
    ) -> bool {
        let Some(strip) = self.strips.get_mut(strip_id) else {
            return false;
        };
        Arc::make_mut(&mut strip.clips).push(clip);
        true
    }

    pub(in crate::commands::graph) fn take_strip_clips(
        &mut self,
        strip_id: &str,
    ) -> Option<(usize, Arc<Vec<RealizedClip>>)> {
        let strip = self.strips.get_mut(strip_id)?;
        Some((strip.native_id, std::mem::take(&mut strip.clips)))
    }

    pub(in crate::commands::graph) fn replace_strip_clips(
        &mut self,
        strip_id: &str,
        clips: Arc<Vec<RealizedClip>>,
    ) -> bool {
        let Some(strip) = self.strips.get_mut(strip_id) else {
            return false;
        };
        strip.clips = clips;
        true
    }

    #[cfg(test)]
    pub(in crate::commands::graph) fn strip_clips_mut(
        &mut self,
        strip_id: &str,
    ) -> Option<&mut Vec<RealizedClip>> {
        self.strips
            .get_mut(strip_id)
            .map(|strip| Arc::make_mut(&mut strip.clips))
    }
}
