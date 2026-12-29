use super::*;
use foliokite_engines::document::signatures::{Choices, Identity};
use tauri_plugin_dialog::MessageDialogButtons;

pub(super) fn worker(app: &AppHandle) -> Result<PathBuf> {
    let bin = engines(app)
        .ok_or("Cannot find app resources.")?
        .join("signatures")
        .join(if cfg!(windows) {
            "signatures.exe"
        } else {
            "signatures"
        });
    Ok(bin)
}

// Keep the document lease and cancellation flag through the native dialogs.
async fn job<T: Send + 'static>(
    session: State<'_, Session>,
    id: u64,
    task: impl FnOnce(Arc<Document>, Flag) -> Result<T> + Send + 'static,
) -> Result<T> {
    let doc = session.get(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || task(doc, cancel)).await;
    session.job.lock().unwrap().take();
    session.get(id)?;
    result.map_err(|_| "Signature operation failed.")?
}

#[tauri::command]
pub(super) async fn verify_signatures(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    choose_root: bool,
) -> Result<Option<serde_json::Value>> {
    job(session, id, move |doc, cancel| {
        let root = if choose_root {
            let Some(file) = app
                .dialog()
                .file()
                .add_filter("Public CA certificate", &["cer", "crt", "der", "pem"])
                .blocking_pick_file()
            else {
                return Ok(None);
            };
            let path = file
                .into_path()
                .map_err(|_| "Choose a local CA certificate.")?;
            if !path.is_file() {
                return Err("Choose a local CA certificate.".into());
            }
            Some(path)
        } else {
            None
        };
        doc.verify_signatures(&worker(&app)?, root.as_deref(), &cancel)
            .map(Some)
    })
    .await
}

#[tauri::command]
pub(super) async fn digital_ids(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
) -> Result<Vec<Identity>> {
    let worker = worker(&app)?;
    let choices = job(session.clone(), id, move |doc, cancel| {
        doc.digital_ids(&worker, &cancel)
    })
    .await?;
    let ids = choices.identities.clone();
    *session.identities.lock().unwrap() = Some((id, choices));
    Ok(ids)
}

#[tauri::command]
pub(super) async fn sign_pdf(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    fingerprint: String,
    progress: Channel<String>,
) -> Result<Option<Saved>> {
    let approval = session
        .identities
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(k, _)| *k == id)
        .ok_or("Choose a digital ID again.")?
        .1
        .select(&fingerprint)?;
    job(session, id, move |doc, cancel| {
        let state = app.state::<Session>();
        if state.docs.is_dirty(id) {
            return Err("Save your changes and reopen the saved PDF before signing.".into());
        }
        let base = doc
            .name
            .get(..doc.name.len().saturating_sub(4))
            .unwrap_or("PDF");
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(format!("{base}-signed.pdf"))
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut dest = file.into_path().map_err(|_| "Choose a local folder.")?;
        if dest.extension().is_none() {
            dest.set_extension("pdf");
        }
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let identity = &approval.identity;
        let filename = doc.name.replace(char::is_control, " ");
        let message = format!(
            "Sign all {} pages of {} with {}?\n\nCertificate SHA-256\n{}\n\n{}",
            doc.pages,
            filename,
            identity.name,
            identity.fingerprint,
            "This signs a separate copy without a page mark. Confirm the document and digital ID."
        );
        let confirmed = app
            .dialog()
            .message(message)
            .title("Confirm digital signature")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Sign copy".into(),
                "Cancel".into(),
            ))
            .blocking_show();
        if !confirmed {
            return Ok(None);
        }
        state.get(id)?;
        let bytes = doc.sign_copy(&worker(&app)?, &approval, &dest, &cancel, |s| {
            let _ = progress.send(s.into());
        })?;
        app.state::<library::Library>().copied(id, &dest);
        Ok(Some(Saved {
            print_id: None,
            name: dest
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            bytes,
        }))
    })
    .await
}

pub(super) type Pending = Mutex<Option<(u64, Choices)>>;
