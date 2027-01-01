mod rescan;
mod resolution;
mod vetting;

pub(crate) use self::rescan::rescan_plugin_file;
pub(crate) use self::rescan::PluginRescan;
pub(crate) use self::resolution::resolve_plugin_registry_entry;
pub(crate) use self::vetting::authorize_plugin_file;
pub(crate) use self::vetting::refuse_if_quarantined;
pub(crate) use self::vetting::VettedRegistryEntry;

#[cfg(test)]
pub(crate) use self::rescan::pick_rescanned_bundle_row;
#[cfg(test)]
pub(crate) use self::rescan::rescanned_row;
#[cfg(test)]
pub(crate) use self::rescan::RescanFailure;
#[cfg(test)]
pub(crate) use self::resolution::resolve_registry_entry;
