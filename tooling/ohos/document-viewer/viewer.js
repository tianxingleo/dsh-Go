const target = document.getElementById('document');
const format = new URLSearchParams(location.search).get('format');

function report(status) {
  target.dataset.status = status;
  window.DshDocumentViewer?.postMessage(status);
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
  await loadScript('jszip.min.js');
  await loadScript('docx-preview.min.js');
  // The containing WebView blocks navigation too, including links in files.
  target.addEventListener('click', (event) => {
    if (event.target.closest('a')) event.preventDefault();
  });
  await window.docx.renderAsync(data, target, null, {
    className: 'word-page',
    inWrapper: false,
    ignoreWidth: true,
    ignoreHeight: true,
    breakPages: false,
    renderAltChunks: false,
  });
}

async function showPdf(data) {
  const pdfjs = await import('./pdfjs/legacy/build/pdf.mjs');
  const asset = (path) => new URL(`pdfjs/${path}`, document.baseURI).href;
  pdfjs.GlobalWorkerOptions.workerSrc = asset('legacy/build/pdf.worker.mjs');
  const pdf = await pdfjs.getDocument({
    data,
    cMapUrl: asset('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('standard_fonts/'),
    wasmUrl: asset('wasm/'),
    isEvalSupported: false,
  }).promise;
  const first = await pdf.getPage(1);
  const firstSize = first.getViewport({ scale: 1 });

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
  await render(firstSlot, first);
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
      } catch (_) {
        report('failed');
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
  target.classList.add(format);
  const response = await fetch('document');
  if (!response.ok) throw new Error('Document unavailable');
  const data = await response.arrayBuffer();
  if (format === 'pdf') {
    await showPdf(data);
  } else {
    await showWord(data);
  }
  report('ready');
}

start().catch(() => report('failed'));
