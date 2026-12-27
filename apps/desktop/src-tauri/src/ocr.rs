use super::*;
use foliokite_engines::document::ocr::{Engine, Input, Job, MISSING, Summary, Word};
use tauri::ipc::{InvokeBody, Request};

pub(super) fn local_engine(app: &AppHandle) -> Result<Engine> {
    let resources = app
        .path()
        .resource_dir()
        .map_err(|_| MISSING)?
        .join("engine");
    let resources = if cfg!(windows) {
        resources.join("ocr")
    } else {
        resources
    };
    let mut candidates = Vec::new();
    candidates.push(Engine {
        binary: resources.join(if cfg!(windows) {
            "tesseract.exe"
        } else {
            "tesseract"
        }),
        data: resources.join("tessdata"),
    });
    #[cfg(all(target_os = "macos", debug_assertions))]
    for prefix in ["/opt/homebrew", "/usr/local"] {
        candidates.push(Engine {
            binary: PathBuf::from(prefix).join("bin/tesseract"),
            data: PathBuf::from(prefix).join("share/tessdata"),
        });
    }
    #[cfg(target_os = "linux")]
    for data in [
        "/usr/share/tesseract-ocr/5/tessdata",
        "/usr/share/tessdata",
        "/usr/share/tesseract/tessdata",
    ] {
        candidates.push(Engine {
            binary: "/usr/bin/tesseract".into(),
            data: data.into(),
        });
    }
    #[cfg(all(windows, debug_assertions))]
    if let Some(dir) = std::env::var_os("ProgramFiles") {
        let root = PathBuf::from(dir).join("Tesseract-OCR");
        candidates.push(Engine {
            binary: root.join("tesseract.exe"),
            data: root.join("tessdata"),
        });
    }
    candidates
        .into_iter()
        .find(Engine::available)
        .ok_or_else(|| MISSING.into())
}

pub(super) struct Active {
    doc: Arc<Document>,
    job: Job,
    pending: Option<u32>,
    cancel: Flag,
}

#[derive(Serialize)]
pub(super) struct ResultInfo {
    output: Option<Output>,
    summary: Summary,
}

#[tauri::command]
pub(super) async fn ocr_begin(
    app: AppHandle,
    session: State<'_, Session>,
    id: u64,
    plan: Rotation,
) -> Result<()> {
    let doc = session.get(id)?;
    let engine = local_engine(&app)?;
    let cancel = session.begin()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        doc.start_ocr(engine, plan, &cancel).map(|job| Active {
            doc,
            job,
            pending: None,
            cancel,
        })
    })
    .await
    .map_err(|_| "Couldn’t start OCR.".to_string())
    .and_then(|r| r);
    match result {
        Ok(active) => {
            *session.ocr.lock().unwrap() = Some(Arc::new(Mutex::new(active)));
            Ok(())
        }
        Err(e) => {
            session.job.lock().unwrap().take();
            Err(e)
        }
    }
}

fn active(session: &Session) -> Result<Arc<Mutex<Active>>> {
    session
        .ocr
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "OCR has stopped.".into())
}

#[tauri::command]
pub(super) async fn ocr_page(session: State<'_, Session>, number: u32) -> Result<Response> {
    let state = active(&session)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| "OCR stopped.")?;
        let Active {
            job,
            doc,
            pending,
            cancel,
        } = &mut *guard;
        if pending.is_some() {
            return Err("Finish the previous OCR page first.".into());
        }
        if job.step(doc, number, Input::Auto, cancel)? {
            return Ok(Response::new(Vec::<u8>::new()));
        }
        *pending = Some(number);
        doc.for_render(number, cancel).map(Response::new)
    })
    .await
    .map_err(|_| "Couldn’t read this page.")?
}

#[tauri::command]
pub(super) async fn ocr_feed(session: State<'_, Session>, request: Request<'_>) -> Result<()> {
    let state = active(&session)?;
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("Expected OCR image data.".into());
    };
    let bytes = raw.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| "OCR stopped.")?;
        let Active {
            job,
            doc,
            pending,
            cancel,
        } = &mut *guard;
        let n = pending.take().ok_or("No pending page.")?;
        let input = if bytes == [0] {
            Input::Existing
        } else {
            Input::Png(&bytes)
        };
        job.step(doc, n, input, cancel).map(|_| ())
    })
    .await
    .map_err(|_| "Couldn’t recognize this page.")?
}

#[tauri::command]
pub(super) async fn ocr_finish(session: State<'_, Session>, id: u64) -> Result<ResultInfo> {
    let state = session
        .ocr
        .lock()
        .unwrap()
        .take()
        .ok_or("OCR has stopped.")?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let active = Arc::try_unwrap(state)
            .map_err(|_| "OCR is still busy.")?
            .into_inner()
            .map_err(|_| "OCR stopped.")?;
        if active.pending.is_some() {
            return Err("A page has not been processed.".into());
        }
        active.job.finish(&active.doc, &active.cancel)
    })
    .await;
    let mut lease = session.job.lock().unwrap();
    let cancel = lease.take().ok_or("OCR stopped.")?;
    let (prepared, summary) = result.map_err(|_| "Couldn’t finish OCR.")??;
    session.get(id)?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let output = prepared.map(|result| {
        let id = session.next.fetch_add(1, Ordering::Relaxed);
        let info = Output {
            id,
            bytes: result.pdf.bytes,
            profile: None,
            limit: None,
        };
        *session.result.lock().unwrap() = Some((id, Arc::new(result)));
        info
    });
    Ok(ResultInfo { output, summary })
}

#[tauri::command]
pub(super) async fn ocr_abort(session: State<'_, Session>) -> Result<()> {
    let state = session.ocr.lock().unwrap().take();
    if let Some(state) = state {
        if let Some(flag) = session.job.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
        let _ = tauri::async_runtime::spawn_blocking(move || drop(state)).await;
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn ocr_words(
    session: State<'_, Session>,
    id: u64,
    number: u32,
) -> Result<Vec<Word>> {
    let result = session.prepared(id)?;
    tauri::async_runtime::spawn_blocking(move || result.pdf.recognized_words(number))
        .await
        .map_err(|_| "Couldn’t load the recognized text.")?
}
