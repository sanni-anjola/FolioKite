use super::*;
use tauri::ipc::{InvokeBody, Request};

#[derive(Serialize)]
pub(super) struct Info {
    id: u64,
    name: String,
    bytes: u64,
    pages: u32,
    image: bool,
    repaired: bool,
    #[serde(rename = "readOnly")]
    read_only: Option<&'static str>,
    reader: bool,
    fields: Option<Vec<forms::Widget>>,
    permissions: Option<Permissions>,
}

const TOO_MANY: &str = "Close a tab before you open more files.";

// Only a token and display name cross the bridge. Never accept a path
// from the password dialog, and bind retries to the selected revision.
#[derive(Clone, Serialize)]
pub(super) struct Challenge {
    challenge: u64,
    name: String,
    retry: bool,
    #[serde(skip)]
    path: PathBuf,
    #[serde(skip)]
    bytes: u64,
    #[serde(skip)]
    modified: std::time::SystemTime,
}

impl Challenge {
    fn new(path: PathBuf, challenge: u64) -> Result<Self> {
        let meta = path.metadata().map_err(|_| "This PDF is unavailable.")?;
        let modified = meta
            .modified()
            .map_err(|_| "Can't check the file's modification time.")?;
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        Ok(Self {
            challenge,
            name,
            retry: false,
            path,
            bytes: meta.len(),
            modified,
        })
    }
    fn check(&self) -> Result<()> {
        if self
            .path
            .metadata()
            .is_ok_and(|m| m.len() == self.bytes && m.modified().ok() == Some(self.modified))
        {
            Ok(())
        } else {
            Err("The selected PDF changed. Reopen it before entering its password.".into())
        }
    }
}
enum Selection {
    Ready(Vec<Document>),
    Locked(PathBuf),
    Open(u64),
}
#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum OpenReply {
    Ready(Vec<Info>),
    Locked(Challenge),
    /// The file is open already, in the tab with this ID.
    Open {
        open: u64,
    },
}

impl Session {
    fn inputs(&self, id: u64) -> Result<Inputs> {
        // The pages people arrange are those of the latest version.
        let (key, primary) = self.docs.latest(id).ok_or("This document has closed.")?;
        primary.editable()?;
        let mut files = self.docs.added(id);
        files.insert(key, primary);
        Ok(files)
    }
}

#[tauri::command]
pub(super) async fn open_pdf(
    app: AppHandle,
    session: State<'_, Session>,
    source: String,
    append: Option<u64>,
    layout: Option<Layout>,
    recent: Option<u64>,
    progress: Channel<String>,
) -> Result<OpenReply> {
    if let Some(id) = append {
        session.get(id)?.editable()?;
    } else if session.docs.full() {
        return Err(TOO_MANY.into());
    }
    let binary = engine(&app)?;
    let cancel = session.begin()?;
    session.locked.lock().unwrap().take();
    let paths = match source.as_str() {
        "system" => session.inbox.take().into_iter().collect(),
        "drop" => std::mem::take(&mut *session.dropped.lock().unwrap()),
        _ => vec![],
    };
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Selection> {
        let paths = match source.as_str() {
            "sample" => {
                return Ok(Selection::Ready(vec![Document::sample(
                    binary,
                    include_bytes!("../../public/alpine.pdf"),
                    &cancel,
                )?]));
            }
            "drop" | "system" => paths,
            // The window names a file by its key. Only this app knows the path.
            "recent" => vec![
                app.state::<library::Library>()
                    .path(recent.ok_or("Choose a file.")?)?,
            ],
            "picker" | "images" | "merge" => {
                let picker = app.dialog().file();
                let picker = match source.as_str() {
                    "images" => picker.add_filter("Images", &["jpg", "jpeg", "png"]),
                    "merge" => picker.add_filter("PDF", &["pdf"]),
                    _ => picker.add_filter("PDF and images", &["pdf", "png", "jpg", "jpeg"]),
                };
                picker
                    .blocking_pick_files()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|f| f.into_path().map_err(|_| "Choose local files."))
                    .collect::<std::result::Result<Vec<_>, _>>()?
            }
            _ => return Err("Unknown source.".into()),
        };
        if paths.len() == 1 {
            let file = &paths[0];
            let _ = progress.send("Opening file 1 of 1".into());
            let single = append.is_none()
                && source != "merge"
                && file
                    .extension()
                    .is_some_and(|s| s.eq_ignore_ascii_case("pdf"));
            if single
                && let Ok(path) = dunce::canonicalize(file)
                && let Some(id) = app
                    .state::<Session>()
                    .docs
                    .whose(|d| d.location() == Some(&path) && d.fingerprint().is_ok())
            {
                return Ok(Selection::Open(id));
            }
            let doc = if single {
                match Document::open_reader(binary.clone(), file.clone(), &cancel) {
                    Err(e) if e == PASSWORD_REQUIRED => {
                        return Ok(Selection::Locked(
                            dunce::canonicalize(file).map_err(|_| "This PDF is unavailable.")?,
                        ));
                    }
                    other => other,
                }
            } else {
                Document::import(
                    binary.clone(),
                    file.clone(),
                    layout.unwrap_or_default(),
                    &cancel,
                )
            }
            .map_err(|e| {
                if e == "Cancelled" {
                    e
                } else {
                    format!(
                        "{} · {e}",
                        file.file_name().unwrap_or_default().to_string_lossy()
                    )
                }
            })?;
            return Ok(Selection::Ready(vec![doc]));
        }
        let layout = layout.unwrap_or_default();
        let total = paths.len();
        let docs = parallel_try(&paths, &cancel, |file, done| {
            let _ = progress.send(format!("Opening file {} of {total}", done + 1));
            Document::import(binary.clone(), file.clone(), layout, &cancel).map_err(|e| {
                if e == "Cancelled" {
                    e
                } else {
                    format!(
                        "{} · {e}",
                        file.file_name().unwrap_or_default().to_string_lossy()
                    )
                }
            })
        })?;
        Ok(Selection::Ready(docs))
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let docs = result.map_err(|_| "Couldn’t open these files.")??;
    if flag.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    match docs {
        Selection::Locked(path) => challenge_for(&session, path).map(OpenReply::Locked),
        Selection::Open(open) => Ok(OpenReply::Open { open }),
        Selection::Ready(docs) => install(&session, docs, append),
    }
}

fn install(session: &Session, docs: Vec<Document>, append: Option<u64>) -> Result<OpenReply> {
    if docs.is_empty() {
        return Ok(OpenReply::Ready(vec![]));
    }
    let mut owner = append;
    if let Some(id) = append {
        session.get(id)?.editable()?;
    } else if session.docs.full() {
        return Err(TOO_MANY.into());
    }
    let mut info = vec![];
    for d in docs {
        let id = session.next.fetch_add(1, Ordering::Relaxed);
        info.push(Info {
            id,
            name: d.name.clone(),
            bytes: d.source_bytes(),
            pages: d.pages,
            image: d.is_image(),
            repaired: d.repaired,
            read_only: d.read_only,
            reader: !d.is_image(),
            fields: d.form.as_ref().map(|form| form.widgets().to_vec()),
            permissions: d.permissions,
        });
        match owner {
            Some(owner) => session.docs.add(owner, [(id, Arc::new(d))]),
            None => {
                session.docs.open(id, Arc::new(d));
                owner = Some(id);
            }
        }
    }
    Ok(OpenReply::Ready(info))
}

fn challenge_for(session: &Session, path: PathBuf) -> Result<Challenge> {
    let prompt = Challenge::new(path, session.next.fetch_add(1, Ordering::Relaxed))?;
    *session.locked.lock().unwrap() = Some(prompt.clone());
    Ok(prompt)
}

#[tauri::command]
pub(super) fn forget_challenge(session: State<Session>, challenge: u64) {
    let mut slot = session.locked.lock().unwrap();
    if slot.as_ref().is_some_and(|c| c.challenge == challenge) {
        slot.take();
    }
}

#[tauri::command]
pub(super) fn lock_pdf(
    session: State<Session>,
    library: State<library::Library>,
    id: u64,
) -> Result<Challenge> {
    let job = session.job.lock().unwrap();
    if job.is_some() {
        return Err("Finish the current job before locking.".into());
    }
    // Drop the reader even if the source was changed, removed or ejected.
    let path = session.get(id)?.lock_path();
    close_pdf(session.clone(), library, id);
    challenge_for(&session, path?)
}

#[tauri::command]
pub(super) async fn unlock_pdf(
    app: AppHandle,
    session: State<'_, Session>,
    challenge: u64,
    password: Password,
) -> Result<OpenReply> {
    let engine = engine(&app)?;
    let mut pending = session
        .locked
        .lock()
        .unwrap()
        .as_ref()
        .filter(|c| c.challenge == challenge)
        .cloned()
        .ok_or("This password request expired.")?;
    let cancel = session.begin()?;
    let selected = pending.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        selected.check()?;
        let doc =
            Document::open_with_password(engine, selected.path.clone(), Some(password), &cancel)?;
        selected.check()?;
        Ok(doc)
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let mut slot = session.locked.lock().unwrap();
    if flag.load(Ordering::Relaxed) || !slot.as_ref().is_some_and(|c| c.challenge == challenge) {
        return Err("Cancelled".into());
    }
    match result.map_err(|_| "Couldn’t open this PDF.")? {
        Err(e) if e == WRONG_PASSWORD => {
            pending.retry = true;
            Ok(OpenReply::Locked(pending))
        }
        Err(e) => Err(e),
        Ok(doc) => {
            slot.take();
            install(&session, vec![doc], None)
        }
    }
}

#[tauri::command]
pub(super) fn release_added(session: State<Session>, id: u64) {
    session.docs.release_added(id);
}

#[tauri::command]
pub(super) async fn layout_images(
    session: State<'_, Session>,
    id: u64,
    layout: Layout,
    progress: Channel<String>,
) -> Result<()> {
    let files = session.inputs(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Inputs> {
        let photos: Vec<_> = files.into_iter().filter(|(_, d)| d.is_image()).collect();
        let total = photos.len();
        let fitted = parallel_try(&photos, &cancel, |(key, doc), done| {
            let _ = progress.send(format!("Fitting image {} of {total}", done + 1));
            Ok((*key, Arc::new(doc.relayout(layout, &cancel)?)))
        })?;
        Ok(fitted.into_iter().collect())
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let mut updated = result.map_err(|_| "Couldn’t fit images.")??;
    if flag.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    session.get(id)?;
    if let Some(doc) = updated.remove(&id) {
        session.docs.replace(id, doc);
    }
    session.docs.add(id, updated);
    Ok(())
}

#[tauri::command]
pub(super) async fn export_pages(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    groups: Vec<Vec<Page>>,
    split: bool,
    progress: Channel<String>,
) -> Result<Option<String>> {
    let inputs = session.inputs(id)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>> {
        if split {
            let Some(folder) = app.dialog().file().blocking_pick_folder() else {
                return Ok(None);
            };
            let folder = folder.into_path().map_err(|_| "Choose a local folder.")?;
            return organize::split(&inputs, &groups, &folder, &cancel, |s| {
                let _ = progress.send(s);
            })
            .map(Some);
        }
        if groups.len() != 1 {
            return Err("Choose one page sequence.".into());
        }
        organize::validate(&inputs, &groups[0])?;
        let source = &inputs[&groups[0][0].id];
        let stem = std::path::Path::new(&source.name)
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy();
        let name = if inputs.len() > 1 {
            "Combined.pdf".into()
        } else if source.is_image() {
            format!("{stem}.pdf")
        } else {
            format!("{stem}-pages.pdf")
        };
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PDF", &["pdf"])
            .set_file_name(name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let mut dest = file.into_path().map_err(|_| "Choose a local file.")?;
        if dest.extension().is_none() {
            dest.set_extension("pdf");
        }
        let _ = progress.send("Writing and checking PDF".into());
        let bytes = organize::assemble(&inputs, &groups[0], &dest, &cancel)?;
        Ok(Some(format!(
            "Saved {} · {}",
            dest.file_name().unwrap_or_default().to_string_lossy(),
            size(bytes)
        )))
    })
    .await;
    session.job.lock().unwrap().take();
    result.map_err(|_| "Couldn’t save these pages.")?
}

// Keep the native job lease for the complete sequence, including PDF.js
// rendering. The webview can only write the next preflighted image.
#[tauri::command]
pub(super) async fn start_images(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    pages: Vec<Page>,
    format: String,
    dpi: u16,
) -> Result<bool> {
    let inputs = session.inputs(id)?;
    let flag = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<Batch>> {
        organize::validate(&inputs, &pages)?;
        let ext = match format.as_str() {
            "jpg" => "jpg",
            "png" => "png",
            _ => return Err("Choose PNG or JPG.".into()),
        };
        let Some(dir) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let dir = dir.into_path().map_err(|_| "Choose a local folder.")?;
        Batch::new(&dir, &inputs[&pages[0].id], pages.len(), ext)?
            .with_dpi(dpi)
            .map(Some)
    })
    .await
    .map_err(|_| "Couldn’t start image export.".to_string())
    .and_then(|r| r);
    match result {
        Ok(Some(batch)) if !flag.load(Ordering::Relaxed) => {
            *session.images.lock().unwrap() = Some(batch);
            Ok(true)
        }
        other => {
            session.job.lock().unwrap().take();
            other.map(|_| false)
        }
    }
}

#[tauri::command]
pub(super) async fn write_image(app: AppHandle, request: Request<'_>) -> Result<()> {
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("Expected image bytes.".into());
    };
    let bytes = raw.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Session>();
        let flag = session
            .job
            .lock()
            .unwrap()
            .clone()
            .ok_or("No active job.")?;
        session
            .images
            .lock()
            .unwrap()
            .as_mut()
            .ok_or("No open image folder.")?
            .image(&bytes, &flag)
    })
    .await
    .map_err(|_| "Couldn’t write the image.")?
}

#[tauri::command]
pub(super) fn finish_images(session: State<Session>) -> Result<String> {
    let batch = session
        .images
        .lock()
        .unwrap()
        .take()
        .ok_or("No open image folder.")?;
    session.job.lock().unwrap().take();
    Ok(batch.status())
}

#[tauri::command]
pub(super) async fn image_page(
    session: State<'_, Session>,
    id: u64,
    number: u32,
) -> Result<Response> {
    let doc = session.docs.find(id).ok_or("This document has closed.")?;
    let flag = session
        .job
        .lock()
        .unwrap()
        .clone()
        .ok_or("No active export.")?;
    if session.images.lock().unwrap().is_none() {
        return Err("No active export.".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || doc.for_render(number, &flag))
        .await
        .map_err(|_| "Failed to load page.")??;
    Ok(Response::new(bytes))
}

/// Run independent file jobs across a bounded pool while keeping input order.
fn parallel_try<T: Sync, U: Send>(
    items: &[T],
    cancel: &AtomicBool,
    work: impl Fn(&T, usize) -> Result<U> + Sync,
) -> Result<Vec<U>> {
    use std::sync::atomic::AtomicUsize;
    if items.is_empty() {
        return Ok(vec![]);
    }
    if items.len() == 1 {
        return Ok(vec![work(&items[0], 0)?]);
    }
    let workers = (std::thread::available_parallelism().map_or(2, usize::from) / 2)
        .clamp(1, 4)
        .min(items.len());
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    let slots: Vec<Mutex<Option<Result<U>>>> = (0..items.len()).map(|_| Mutex::new(None)).collect();
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    if cancel.load(Ordering::Relaxed) || failed.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    if idx >= items.len() {
                        break;
                    }
                    let res = work(&items[idx], done.fetch_add(1, Ordering::Relaxed));
                    if res.is_err() {
                        failed.store(true, Ordering::Relaxed);
                    }
                    *slots[idx].lock().unwrap() = Some(res);
                }
            });
        }
    });
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let mut out = Vec::with_capacity(items.len());
    let mut missing = false;
    for slot in slots {
        match slot.into_inner().unwrap() {
            Some(Ok(v)) => out.push(v),
            Some(Err(e)) => return Err(e),
            None => missing = true,
        }
    }
    if missing {
        return Err("Cancelled".into());
    }
    Ok(out)
}

/// A file size the way the rest of the app shows it.
fn size(bytes: u64) -> String {
    let (unit, name) = match bytes {
        1_000_000_000.. => (1e9, "GB"),
        1_000_000.. => (1e6, "MB"),
        _ => (1e3, "KB"),
    };
    let amount = format!("{:.1}", bytes as f64 / unit);
    format!("{} {name}", amount.trim_end_matches(".0"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sizes_read_like_in_the_rest_of_the_app() {
        let sizes = [188_770, 12_000, 2_450_000, 3_000_000_000].map(size);
        assert_eq!(sizes, ["188.8 KB", "12 KB", "2.5 MB", "3 GB"]);
    }
    #[test]
    fn password_prompt_is_bound_to_the_file_and_exposes_only_display_fields() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public/alpine.pdf");
        let mut prompt = Challenge::new(path, 41).unwrap();
        prompt.check().unwrap();
        assert_eq!(
            serde_json::to_value(&prompt).unwrap(),
            serde_json::json!({"challenge":41,"name":"alpine.pdf","retry":false})
        );
        prompt.bytes += 1;
        assert!(prompt.check().is_err());
    }
}
