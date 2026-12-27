//! Parameter display text: cached text carried across snapshots and merged after a text pass.

use daw_plugin_host::PluginParameter;
use std::time::Duration;

/// The total time one pass of [`SharedHostedPlugin::fill_parameter_text`] may
/// start new text reads for. A parameter past it shows its plain number, which
/// is the same answer a plugin with no text gives. One read already under way
/// is the plugin's to finish.
pub const PARAMETER_TEXT_BUDGET: Duration = Duration::from_millis(500);

/// The fresh, text-less `snapshot` of a parameter list, with the text already
/// cached for every entry whose id and value, bit for bit, are unchanged.
///
/// A text pass runs after the values are cached and can take up to
/// [`PARAMETER_TEXT_BUDGET`], so caching the bare snapshot would blank every
/// text for that long, and for good where the pass never reaches. A value that
/// changed keeps no text: it described the old value. Only a poll or a state
/// restore carries text forward; a rescan means the plugin may have renamed or
/// rescaled its controls, so the cached text is suspect and is not carried.
pub fn with_unchanged_text_carried(
    cached: &[PluginParameter],
    snapshot: &[PluginParameter],
) -> Vec<PluginParameter> {
    snapshot
        .iter()
        .map(|fresh| {
            let mut entry = fresh.clone();
            let unchanged = cached
                .iter()
                .find(|previous| previous.id == fresh.id)
                .filter(|previous| previous.value.to_bits() == fresh.value.to_bits());
            if let Some(previous) = unchanged {
                entry.display_text = previous.display_text.clone();
            }
            entry
        })
        .collect()
}

/// Give a cached parameter list the text a text pass read for `texted`.
///
/// A text pass runs after the values were cached and can outlast a write, so a
/// text is merged only into the entry with the same id whose cached value is
/// still, bit for bit, the value the text was read for. Any other entry keeps
/// its `display_text`, and so does an entry whose parameter the pass never
/// reached.
pub fn merge_parameter_text(cached: &mut [PluginParameter], texted: &[PluginParameter]) {
    for read in texted {
        let Some(text) = &read.display_text else {
            continue;
        };
        let Some(entry) = cached.iter_mut().find(|entry| entry.id == read.id) else {
            continue;
        };
        if entry.value.to_bits() != read.value.to_bits() {
            continue;
        }
        entry.display_text = Some(text.clone());
    }
}
