use std::collections::HashMap;

use automerge::transaction::Transactable;
use automerge::{AutoCommit, AutoSerde, Change};

use crate::schema::{
    DocId, DOC_PREFIX_ROOT, KEY_ASSETS, KEY_CONNECTIONS, KEY_CREATED_AT, KEY_ID, KEY_MARKERS,
    KEY_NAME, KEY_PROJECT, KEY_ROUTING, KEY_SAMPLE_RATE, KEY_TEMPO_MAP, KEY_TIME_SIGNATURE_MAP,
    KEY_TRACKS, KEY_TRANSPORT, KEY_UPDATED_AT,
};

mod bundle;
mod error;

pub use bundle::MergeResult;
pub use error::DocumentStoreError;

use self::error::{document_not_found, wrote};

/// Manages a set of linked Automerge documents forming a DAW project.
///
/// The multi-document model splits the project into a root document (metadata,
/// track registry, routing, markers, transport) plus child documents for each
/// track, MIDI clip, and automation lane. This enables selective sync and
/// independent history compaction.
pub struct DocumentStore {
    docs: HashMap<DocId, AutoCommit>,
    root_id: DocId,
}

impl DocumentStore {
    /// Create a new project with a root document.
    pub fn create_project(name: &str, sample_rate: u32) -> Result<Self, DocumentStoreError> {
        let root_id = DOC_PREFIX_ROOT.to_string();
        let mut root = AutoCommit::new();

        let project = wrote(
            root.put_object(automerge::ROOT, KEY_PROJECT, automerge::ObjType::Map),
            KEY_PROJECT,
        )?;

        let project_id = uuid::Uuid::new_v4().to_string();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64;

        wrote(root.put(&project, KEY_ID, project_id), KEY_ID)?;
        wrote(root.put(&project, KEY_NAME, name), KEY_NAME)?;
        wrote(
            root.put(&project, KEY_SAMPLE_RATE, sample_rate as i64),
            KEY_SAMPLE_RATE,
        )?;
        wrote(root.put(&project, KEY_CREATED_AT, now), KEY_CREATED_AT)?;
        wrote(root.put(&project, KEY_UPDATED_AT, now), KEY_UPDATED_AT)?;

        // Initialize empty maps for collections
        for key in [
            KEY_TRACKS,
            KEY_MARKERS,
            KEY_ASSETS,
            KEY_TRANSPORT,
            KEY_TEMPO_MAP,
            KEY_TIME_SIGNATURE_MAP,
        ] {
            wrote(root.put_object(&project, key, automerge::ObjType::Map), key)?;
        }

        // `routing.connections` hangs off the object id the write just handed
        // back, so it can no longer be skipped because a separate read-back of
        // `routing` failed.
        let routing = wrote(
            root.put_object(&project, KEY_ROUTING, automerge::ObjType::Map),
            KEY_ROUTING,
        )?;
        wrote(
            root.put_object(&routing, KEY_CONNECTIONS, automerge::ObjType::Map),
            KEY_CONNECTIONS,
        )?;

        let mut docs = HashMap::new();
        docs.insert(root_id.clone(), root);

        Ok(Self { docs, root_id })
    }

    /// Get a reference to the root document ID.
    pub fn root_id(&self) -> &DocId {
        &self.root_id
    }

    /// Get a reference to a document by ID.
    pub fn get_doc(&self, id: &str) -> Option<&AutoCommit> {
        self.docs.get(id)
    }

    /// Get a mutable reference to a document by ID.
    pub fn get_doc_mut(&mut self, id: &str) -> Option<&mut AutoCommit> {
        self.docs.get_mut(id)
    }

    /// Insert or replace a document.
    pub fn insert_doc(&mut self, id: DocId, doc: AutoCommit) {
        self.docs.insert(id, doc);
    }

    /// Create a new empty child document and insert it.
    pub fn create_child_doc(&mut self, id: DocId) -> &mut AutoCommit {
        self.docs
            .entry(id)
            .insert_entry(AutoCommit::new())
            .into_mut()
    }

    /// Remove a document by ID.
    pub fn remove_doc(&mut self, id: &str) -> Option<AutoCommit> {
        self.docs.remove(id)
    }

    /// List all document IDs.
    pub fn doc_ids(&self) -> Vec<&DocId> {
        self.docs.keys().collect()
    }

    /// Apply a remote change to a specific document.
    pub fn apply_change(&mut self, doc_id: &str, change: Change) -> Result<(), DocumentStoreError> {
        let doc = self
            .docs
            .get_mut(doc_id)
            .ok_or_else(|| document_not_found(doc_id))?;
        doc.apply_changes(vec![change])
            .map_err(|source| DocumentStoreError::ApplyChange(Box::new(source)))?;
        Ok(())
    }

    /// Merge another document's state into the local document.
    pub fn merge_doc(
        &mut self,
        doc_id: &str,
        other: &mut AutoCommit,
    ) -> Result<(), DocumentStoreError> {
        let doc = self
            .docs
            .get_mut(doc_id)
            .ok_or_else(|| document_not_found(doc_id))?;
        doc.merge(other)
            .map_err(|source| DocumentStoreError::Merge(Box::new(source)))?;
        Ok(())
    }

    /// Save a single document to binary.
    pub fn save_doc(&mut self, doc_id: &str) -> Option<Vec<u8>> {
        self.docs.get_mut(doc_id).map(|doc| doc.save())
    }

    /// Save all documents as a map of DocId -> binary.
    pub fn save_all(&mut self) -> HashMap<DocId, Vec<u8>> {
        self.docs
            .iter_mut()
            .map(|(id, doc)| (id.clone(), doc.save()))
            .collect()
    }

    /// Export the root document state as a JSON value for the frontend.
    pub fn export_root_json(&self) -> Result<serde_json::Value, DocumentStoreError> {
        let doc = self
            .docs
            .get(&self.root_id)
            .ok_or(DocumentStoreError::RootDocumentNotFound)?;
        let auto_serde = AutoSerde::from(doc);
        serde_json::to_value(&auto_serde).map_err(DocumentStoreError::SerializeRoot)
    }

    /// Export a child document state as a JSON value for the frontend.
    pub fn export_doc_json(&self, doc_id: &str) -> Result<serde_json::Value, DocumentStoreError> {
        let doc = self
            .docs
            .get(doc_id)
            .ok_or_else(|| document_not_found(doc_id))?;
        let auto_serde = AutoSerde::from(doc);
        serde_json::to_value(&auto_serde).map_err(|source| DocumentStoreError::SerializeDocument {
            doc_id: doc_id.to_string(),
            source,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(name: &str) -> DocumentStore {
        DocumentStore::create_project(name, 48000).expect("project creation must succeed")
    }

    #[test]
    fn create_project_has_root_doc() {
        let store = project("Test Project");
        assert_eq!(store.root_id(), "root");
        assert!(store.get_doc("root").is_some());
    }

    /// Every write in `create_project` is checked, so a successful call is a
    /// promise that the whole documented shape is present — including
    /// `routing.connections`, which used to be written only if a separate
    /// read-back of `routing` happened to succeed.
    #[test]
    fn create_project_writes_every_documented_key() {
        let store = project("Key Coverage");
        let json = store.export_root_json().expect("should export JSON");
        let project = &json["project"];

        assert_eq!(project["name"], "Key Coverage");
        assert_eq!(project["sampleRate"], 48000);
        assert!(project["id"].as_str().is_some());
        assert!(project["createdAt"].as_f64().is_some());
        assert!(project["updatedAt"].as_f64().is_some());
        for key in [
            "tracks",
            "routing",
            "markers",
            "assets",
            "transport",
            "tempoMap",
            "timeSignatureMap",
        ] {
            assert!(project[key].is_object(), "missing collection map: {key}");
        }
        assert!(
            project["routing"]["connections"].is_object(),
            "routing.connections must always be initialized"
        );
    }

    #[test]
    fn save_and_load_roundtrip() {
        let mut store = DocumentStore::create_project("Roundtrip Test", 44100)
            .expect("project creation must succeed");
        let bundle = store.save_all();

        let loaded = DocumentStore::load_all(bundle).expect("load should succeed");
        assert_eq!(loaded.root_id(), "root");
        assert!(loaded.get_doc("root").is_some());
    }

    #[test]
    fn create_and_retrieve_child_doc() {
        let mut store = project("Test");
        store.create_child_doc("track_abc".to_string());

        assert!(store.get_doc("track_abc").is_some());
        assert_eq!(store.doc_ids().len(), 2);
    }

    #[test]
    fn export_root_json_works() {
        let store = project("JSON Test");
        let json = store.export_root_json().expect("should export JSON");
        assert!(json["project"]["name"].as_str().is_some());
    }
}
