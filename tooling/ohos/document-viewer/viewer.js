const target = document.getElementById('document');
const format = new URLSearchParams(location.search).get('format');

function short(error) {
  const text = (error && error.message) || String(error);
  return String(text).split('\n')[0].slice(0, 160);
}

function report(status) {
  target.dataset.status = status;
  window.DshDocumentViewer?.postMessage(status);
}

// Failures carry their stage so the app can say where rendering stopped:
// report('failed:' + ...) with stage[, detail].
function fail(stage, error) {
  const detail = short(error);
  throw new Error(detail ? stage + ':' + detail : stage);
}

function loadScript(path) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = path;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
}

async function showWord(data) {
  try {
    await loadScript('jszip.min.js');
  } catch (error) { fail('jszip', error); }
  try {
    await loadScript('docx-preview.min.js');
  } catch (error) { fail('docx-lib', error); }
  // The containing WebView blocks navigation too, including links in files.
  target.addEventListener('click', (event) => {
    if (event.target.closest('a')) event.preventDefault();
  });
  try {
    await window.docx.renderAsync(data, target, null, {
      className: 'word-page',
      inWrapper: false,
      ignoreWidth: true,
      ignoreHeight: true,
      breakPages: false,
      renderAltChunks: false,
    });
  } catch (error) { fail('docx', error); }
}

async function showPdf(data) {
  let pdfjs;
  try {
    pdfjs = await import('./pdfjs/legacy/build/pdf.mjs');
  } catch (error) { fail('pdf-import', error); }
  const asset = (path) => new URL(`pdfjs/${path}`, document.baseURI).href;
  try {
    pdfjs.GlobalWorkerOptions.workerSrc = asset('legacy/build/pdf.worker.mjs');
  } catch (error) { fail('pdf-worker', error); }
  let pdf;
  try {
    pdf = await pdfjs.getDocument({
      data,
      cMapUrl: asset('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: asset('standard_fonts/'),
      wasmUrl: asset('wasm/'),
      isEvalSupported: false,
    }).promise;
  } catch (error) { fail('pdf-open', error); }

  async function render(slot, page) {
    const original = page.getViewport({ scale: 1 });
    const width = Math.min(1800, slot.clientWidth * Math.min(2, devicePixelRatio));
    const viewport = page.getViewport({ scale: width / original.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    slot.style.aspectRatio = `${original.width} / ${original.height}`;
    if (slot.dataset.visible !== 'false') slot.replaceChildren(canvas);
  }

  const firstSlot = document.createElement('section');
  target.append(firstSlot);
  let firstSize;
  try {
    const first = await pdf.getPage(1);
    firstSize = first.getViewport({ scale: 1 });
    await render(firstSlot, first);
  } catch (error) { fail('pdf-first', error); }
  // Keep canvases only near the viewport so a long report does not retain
  // a full-resolution bitmap for every page.
  const observer = new IntersectionObserver(async (entries) => {
    for (const entry of entries) {
      const slot = entry.target;
      slot.dataset.visible = String(entry.isIntersecting);
      if (!entry.isIntersecting) {
        slot.replaceChildren();
        continue;
      }
      try {
        const pending = await pdf.getPage(Number(slot.dataset.page));
        if (slot.dataset.visible === 'true') await render(slot, pending);
      } catch (error) {
        report('failed:pdf-page:' + short(error));
      }
    }
  }, { rootMargin: '600px' });
  for (let page = 2; page <= pdf.numPages; page++) {
    const slot = document.createElement('section');
    slot.style.aspectRatio = `${firstSize.width} / ${firstSize.height}`;
    slot.dataset.page = page;
    target.append(slot);
    observer.observe(slot);
  }
}

async function start() {
  try {
    target.classList.add(format);
    let response;
    try {
      response = await fetch('document');
    } catch (error) { fail('fetch', error); }
    if (!response.ok) fail('fetch-http', new Error(String(response.status)));
    const data = await response.arrayBuffer();
    if (format === 'pdf') {
      await showPdf(data);
    } else {
      await showWord(data);
    }
    report('ready');
  } catch (error) {
    report('failed:' + short(error));
  }
}

start();
