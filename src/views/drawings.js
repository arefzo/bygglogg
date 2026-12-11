// Ritningar – organisera och öppna PDF- och IFC-filer per projekt.

import {
  actions,
  accessibleProjects,
  can,
  currentUser,
  drawingsFor,
  getState,
  projectName,
  session,
  setSession,
  userName,
} from '../store.js';
import { badge, esc, formatDate, formatDateTime, toast } from '../ui.js';
import { readAsDataUrl } from '../image.js';
import { icon } from '../icons.js';

const MAX_FILE_MB = 25;

export function renderDrawings() {
  const state = getState();
  const user = currentUser();
  // The selector lists every accessible project; the shared
  // activeProjectId only narrows which drawings are shown. (Using
  // scopedProjects here would hide the other options once one
  // project is selected.)
  const projects = accessibleProjects(user);
  const selected = session.activeProjectId ?? 'all';
  const activeProjectId = projects.some((project) => project.id === selected) ? selected : 'all';
  const drawings = drawingsFor(activeProjectId !== 'all' ? activeProjectId : null);

  const pdfs = drawings.filter((d) => d.category === 'pdf');
  const ifcs = drawings.filter((d) => d.category === 'ifc');
  const others = drawings.filter((d) => d.category === 'other');

  const canUpload = can('writeDaybook', user);

  return `
    <header class="page-head">
      <div>
        <div class="eyebrow">Dokumenthantering</div>
        <h1>Ritningar</h1>
        <p class="page-sub">Ladda upp, ordna och öppna ritningar och dokument (PDF, IFC och andra filer) per projekt. Filerna sparas på servern.</p>
      </div>
      <div class="page-actions">
        <div class="topbar-field" style="margin-right:8px">
          <span>Projekt</span>
          <select class="select-quiet" data-drawing-project aria-label="Välj projekt för ritningar">
            <option value="all"${activeProjectId === 'all' ? ' selected' : ''}>Alla projekt</option>
            ${projects
              .map(
                (project) =>
                  `<option value="${esc(project.id)}"${project.id === activeProjectId ? ' selected' : ''}>${esc(`${project.number} · ${project.name}`)}</option>`,
              )
              .join('')}
          </select>
        </div>
        ${canUpload ? `<button class="btn btn-primary" data-new-drawing>Ladda upp fil</button>` : ''}
      </div>
    </header>

    <div class="grid grid-3" style="margin-bottom:16px">
      <div class="kpi">
        <span class="kpi-accent steel"></span>
        <div class="kpi-label">Alla ritningar</div>
        <div class="kpi-value">${drawings.length}</div>
        <div class="kpi-meta">${activeProjectId !== 'all' ? esc(projectName(activeProjectId)) : 'alla projekt'}</div>
      </div>
      <div class="kpi">
        <span class="kpi-accent"></span>
        <div class="kpi-label">PDF</div>
        <div class="kpi-value">${pdfs.length}</div>
        <div class="kpi-meta">Öppnas i webbläsaren</div>
      </div>
      <div class="kpi">
        <span class="kpi-accent bad"></span>
        <div class="kpi-label">IFC / BIM</div>
        <div class="kpi-value">${ifcs.length}</div>
        <div class="kpi-meta">Laddas ner för BIM-visare</div>
      </div>
    </div>

    <section class="card">
      <div class="card-head">
        <h2>Filer</h2>
        <span class="hint">${drawings.length} filer · ${drawings.length ? formatBytes(sumSizes(drawings)) : ''}</span>
      </div>
      <div class="card-body tight">
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Filnamn</th><th>Typ</th><th>Projekt</th><th>Storlek</th><th>Laddad</th><th></th></tr></thead>
            <tbody>
              ${drawings.length
                ? drawings
                    .map(
                      (drawing) => {
                        const project = state.projects.find((p) => p.id === drawing.projectId);
                        const isPdf = drawing.category === 'pdf';
                        const isIfc = drawing.category === 'ifc';
                        return `<tr>
                          <td>
                            <div class="strong">${esc(drawing.name)}</div>
                            <div class="small muted">${esc(userName(drawing.uploadedBy))} · ${esc(formatDateTime(drawing.uploadedAt))}</div>
                          </td>
                          <td>
                            ${isPdf ? badge('PDF', 'steel') : isIfc ? badge('IFC', 'bad') : badge('Övrig', 'muted')}
                          </td>
                          <td class="small muted">${project ? esc(project.name) : '–'}</td>
                          <td class="small muted num">${formatBytes(drawing.size)}</td>
                          <td class="small muted">${esc(formatDate(drawing.uploadedAt, { weekday: false }))}</td>
                          <td>
                            <div class="table-actions">
                              ${isPdf
                                ? `<a href="${esc(drawing.dataUrl)}" target="_blank" rel="noopener" class="btn btn-ghost btn-icon btn-sm" title="Öppna PDF" aria-label="Öppna PDF">${icon('download', 14)}</a>`
                                : `<button class="btn btn-ghost btn-icon btn-sm" data-download-drawing="${esc(drawing.id)}" title="Ladda ner" aria-label="Ladda ner">${icon('download', 14)}</button>`}
                              <button class="btn btn-danger btn-icon btn-sm" data-delete-drawing="${esc(drawing.id)}" title="Ta bort" aria-label="Ta bort fil">${icon('trash', 14)}</button>
                            </div>
                          </td>
                        </tr>`;
                      },
                    )
                    .join('')
                : `<tr><td colspan="6" class="empty">Inga filer uppladdade ännu. Klicka på "Ladda upp fil" för att börja.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    ${canUpload
      ? `<section class="card" data-upload-card>
          <div class="card-head"><h2>Ladda upp ny fil</h2></div>
          <div class="card-body stack" style="gap:10px">
            <div class="field">
              <label class="field-label" for="drawing-file">Välj fil (PDF, IFC eller annat)</label>
              <input id="drawing-file" type="file" class="input" accept=".pdf,.ifc,.dwg,.dxf,.png,.jpg,.jpeg,.gif,.webp" multiple data-drawing-file />
              <span class="hint">Max ${MAX_FILE_MB} MB per fil. Välj ett projekt ovan innan du laddar upp. PDF öppnas direkt i webbläsaren; IFC laddas ner och öppnas i en BIM-visare.</span>
            </div>
            <button class="btn btn-primary" data-save-drawing>Ladda upp</button>
          </div>
        </section>`
      : `<section class="card"><div class="card-body empty">
          <p class="muted">Du har inte behörighet att ladda upp filer. Kontakta en administratör.</p>
        </div></section>`
      }
  `;
}

function sumSizes(drawings) {
  return drawings.reduce((sum, d) => sum + Number(d.size || 0), 0);
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'kB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export function mountDrawings(root) {
  const user = currentUser();
  const canUpload = can('writeDaybook', user);

  root.querySelector('[data-drawing-project]')?.addEventListener('change', (event) => {
    setSession({ activeProjectId: event.target.value });
  });

  root.querySelectorAll('[data-download-drawing]').forEach((button) => {
    button.addEventListener('click', () => {
      const drawing = drawingsFor(null).find((d) => d.id === button.dataset.downloadDrawing);
      if (!drawing) return;
      const link = document.createElement('a');
      link.href = drawing.dataUrl;
      link.download = drawing.name;
      link.click();
      toast(`Laddar ner ${drawing.name}.`);
    });
  });

  root.querySelectorAll('[data-delete-drawing]').forEach((button) => {
    button.addEventListener('click', async () => {
      const drawing = drawingsFor(null).find((d) => d.id === button.dataset.deleteDrawing);
      if (!drawing) return;
      if (!window.confirm(`Ta bort filen ${drawing.name}?`)) return;
      try {
        await actions.deleteDrawing(drawing.id);
        toast('Fil borttagen.');
      } catch (e) {
        toast(e?.message || 'Kunde inte ta bort filen.', 'bad');
      }
    });
  });

  if (!canUpload) return;

  const fileInput = root.querySelector('[data-drawing-file]');
  root.querySelector('[data-new-drawing]')?.addEventListener('click', () => {
    root.querySelector('[data-upload-card]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    fileInput?.focus();
  });

  const saveButton = root.querySelector('[data-save-drawing]');
  saveButton?.addEventListener('click', async () => {
    const files = [...(fileInput.files ?? [])];
    if (!files.length) {
      toast('Välj minst en fil.', 'bad');
      return;
    }
    const projectId = session.activeProjectId ?? 'all';
    const accessible = accessibleProjects(currentUser());
    if (!projectId || projectId === 'all' || !accessible.some((project) => project.id === projectId)) {
      toast('Välj ett projekt för filerna innan du laddar upp.', 'bad');
      return;
    }
    saveButton.disabled = true;
    let uploaded = 0;
    try {
      for (const file of files) {
        try {
          if (file.size > MAX_FILE_MB * 1024 * 1024) {
            throw new Error(`Filen är för stor (max ${MAX_FILE_MB} MB).`);
          }
          const type = drawingMime(file);
          let dataUrl = await readAsDataUrl(file);
          // FileReader leaves the MIME empty for IFC/DWG/DXF on many
          // systems; stamp the type we derived from the extension.
          if (/^data:;base64,/.test(dataUrl)) {
            dataUrl = dataUrl.replace(/^data:;base64,/, `data:${type};base64,`);
          }
          await actions.addDrawing({
            projectId,
            name: file.name,
            type,
            size: file.size,
            dataUrl,
          });
          uploaded += 1;
        } catch (e) {
          toast(`${file.name}: ${e?.message || 'Kunde inte ladda upp filen.'}`, 'bad');
        }
      }
      if (uploaded) {
        toast(
          uploaded === 1 ? '1 fil uppladdad.' : `${uploaded} filer uppladdade.`,
          uploaded === files.length ? 'ok' : 'bad',
        );
      }
      if (uploaded === files.length) fileInput.value = '';
    } finally {
      saveButton.disabled = false;
    }
  });
}

const EXT_MIMES = {
  pdf: 'application/pdf',
  ifc: 'application/octet-stream',
  dwg: 'application/octet-stream',
  dxf: 'application/octet-stream',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

function drawingMime(file) {
  if (file.type) return file.type;
  const ext = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  return EXT_MIMES[ext] ?? 'application/octet-stream';
}
