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
}

impl Session {
    fn inputs(&self, id: u64) -> Result<Inputs> {
        let primary = self.get(id)?;
        let mut files = self.extras.lock().unwrap().clone();
        files.insert(id, primary);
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
    progress: Channel<String>,
) -> Result<Vec<Info>> {
    if let Some(id) = append {
        session.get(id)?;
    }
    let binary = engine(&app)?;
    let cancel = session.begin()?;
    let paths = std::mem::take(&mut *session.dropped.lock().unwrap());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<Document>> {
        let paths = match source.as_str() {
            "sample" => {
                return Ok(vec![Document::sample(
                    binary,
                    include_bytes!("../../public/alpine.pdf"),
                    &cancel,
                )?]);
            }
            "drop" => paths,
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
        let mut docs = Vec::new();
        for (i, file) in paths.iter().enumerate() {
            let _ = progress.send(format!("Opening file {} of {}", i + 1, paths.len()));
            let doc = Document::import(
                binary.clone(),
                file.clone(),
                layout.unwrap_or_default(),
                &cancel,
            )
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
            docs.push(doc);
        }
        Ok(docs)
    })
    .await;
    let mut job = session.job.lock().unwrap();
    let flag = job.take().unwrap();
    let docs = result.map_err(|_| "Couldn’t open these files.")??;
    if flag.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if docs.is_empty() {
        return Ok(vec![]);
    }
    if let Some(id) = append {
        session.get(id)?;
    } else {
        session.result.lock().unwrap().take();
        session.extras.lock().unwrap().clear();
        session.dirty.store(false, Ordering::Relaxed);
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
        });
        if append.is_none() && info.len() == 1 {
            *session.pdf.lock().unwrap() = Some((id, Arc::new(d)));
        } else {
            session.extras.lock().unwrap().insert(id, Arc::new(d));
        }
    }
    Ok(info)
}

#[tauri::command]
pub(super) fn release_added(session: State<Session>, id: u64) {
    if session.get(id).is_ok() {
        session.extras.lock().unwrap().clear();
    }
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
        let mut replacements = Inputs::new();
        let photos: Vec<_> = files.into_iter().filter(|(_, d)| d.is_image()).collect();
        let total = photos.len();
        for (i, (key, doc)) in photos.into_iter().enumerate() {
            let _ = progress.send(format!("Fitting image {} of {total}", i + 1));
            replacements.insert(key, Arc::new(doc.relayout(layout, &cancel)?));
        }
        Ok(replacements)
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
        *session.pdf.lock().unwrap() = Some((id, doc));
    }
    session.extras.lock().unwrap().extend(updated);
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
            "Saved {} · {} bytes",
            dest.file_name().unwrap_or_default().to_string_lossy(),
            bytes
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
    let doc = session
        .get(id)
        .or_else(|e| session.extras.lock().unwrap().get(&id).cloned().ok_or(e))?;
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
