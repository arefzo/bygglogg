import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDrawing, scopeProjectsToSelection } from '../src/store.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const PDF = 'data:application/pdf;base64,JVBERi0xLjQK';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test('scopeProjectsToSelection respects a valid selection only', () => {
  const projects = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(scopeProjectsToSelection(projects, 'all'), projects);
  assert.deepEqual(scopeProjectsToSelection(projects, undefined), projects);
  assert.deepEqual(scopeProjectsToSelection(projects, 'b'), [{ id: 'b' }]);
  assert.deepEqual(scopeProjectsToSelection(projects, 'gone'), projects);
});

test('normalizeDrawing flattens the legacy nested shape', () => {
  const legacy = {
    id: 'drw_1', projectId: 'a', uploadedBy: 'u1', uploadedAt: '2026-01-01T00:00:00.000Z',
    file: { name: 'plan.ifc', type: 'application/octet-stream', size: 42, dataUrl: 'data:application/octet-stream;base64,AA==' },
  };
  const flat = normalizeDrawing(legacy);
  assert.equal(flat.name, 'plan.ifc');
  assert.equal(flat.category, 'ifc');
  assert.equal(flat.size, 42);
  assert.equal(flat.dataUrl, legacy.file.dataUrl);
  assert.equal('file' in flat, false);
});

test('drawings normalize/validate, photos validate, deleteUser works', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bygglogg-uploads-'));
  await writeFile(join(dataDir, 'data.json'), JSON.stringify({
    version: 1,
    revision: 0,
    settings: {},
    projects: [
      { id: 'proj-a', name: 'Project A', number: 'A', status: 'aktiv' },
      { id: 'proj-b', name: 'Project B', number: 'B', status: 'aktiv' },
    ],
    templates: [], activities: [], entries: [], timeReports: [],
    inspections: [], photos: {}, fika: [],
    drawings: [
      { // legacy nested shape, as stored by the old UI
        id: 'legacy-drawing', projectId: 'proj-a',
        uploadedBy: 'legacy-admin', uploadedAt: '2026-01-01T00:00:00.000Z',
        file: { name: 'old.pdf', type: 'application/pdf', size: 9, dataUrl: PDF },
      },
      { // flat shape without category
        id: 'flat-drawing', projectId: 'proj-b', name: 'model.ifc',
        type: 'application/octet-stream', size: 3,
        dataUrl: 'data:application/octet-stream;base64,AAEC',
        uploadedBy: 'legacy-admin', uploadedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
    users: [{
      id: 'legacy-admin', name: 'Legacy Admin', email: 'admin@example.test',
      role: 'admin', active: true, projectIds: [],
      passwordHash: sha256('legacy-password'),
    }],
  }));

  let child;
  let output = '';
  let baseUrl;
  async function startServer() {
    output = '';
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: dataDir, DATABASE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { output += chunk; });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const match = output.match(/Bygglogg körs på http:\/\/[^:]+:(\d+)/);
      if (match) {
        baseUrl = `http://127.0.0.1:${match[1]}`;
        const health = await fetch(`${baseUrl}/api/health`).catch(() => null);
        if (health?.ok) return;
      }
      if (child.exitCode !== null) throw new Error(`Server exited early: ${output}`);
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Server did not start: ${output}`);
  }
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  const api = (path, token, options = {}) => fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(token ? { Authorization: token } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const post = (path, token, body) => api(path, token, { method: 'POST', body: JSON.stringify(body) });
  const put = (path, token, body) => api(path, token, { method: 'PUT', body: JSON.stringify(body) });
  async function mustJson(response, status = 200) {
    assert.equal(response.status, status, await response.clone().text().catch(() => ''));
    return response.json();
  }
  async function login(email, password) {
    return mustJson(await post('/api/login', null, { email, password }));
  }

  await startServer();
  const admin = await login('admin@example.test', 'legacy-password');
  const adminToken = admin.token;
  const worker = await mustJson(await post('/api/users', adminToken, {
    name: 'Worker', email: 'worker@example.test', role: 'hantverkare',
    projectIds: ['proj-a'], password: 'password-123',
  }), 201);
  const workerToken = (await login('worker@example.test', 'password-123')).token;

  // Legacy stored drawings render normalized via sync + GET.
  let sync = (await mustJson(await api('/api/sync', adminToken))).data;
  const legacy = sync.drawings.find((d) => d.id === 'legacy-drawing');
  assert.equal(legacy.name, 'old.pdf');
  assert.equal(legacy.dataUrl, PDF);
  assert.equal(legacy.category, 'pdf');
  assert.equal('file' in legacy, false);
  assert.equal(sync.drawings.find((d) => d.id === 'flat-drawing').category, 'ifc');
  const workerDrawings = await mustJson(await api('/api/drawings', workerToken));
  assert.deepEqual(workerDrawings.map((d) => d.id), ['legacy-drawing']); // scoped

  // Flat upload: category/uploadedBy/uploadedAt/size are server-set.
  const pdf = await mustJson(await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'ritning.pdf', type: 'application/pdf',
    size: 999999, dataUrl: PDF, category: 'ifc', uploadedBy: 'someone-else',
  }), 201);
  assert.equal(pdf.category, 'pdf');
  assert.equal(pdf.uploadedBy, worker.id);
  assert.ok(pdf.uploadedAt);
  assert.equal(pdf.size, Buffer.from(PDF.split(',')[1], 'base64').length);
  assert.equal('file' in pdf, false);

  // Legacy nested upload is accepted and stored flat.
  const ifc = await mustJson(await post('/api/drawings', workerToken, {
    projectId: 'proj-a',
    file: {
      name: 'modell.ifc', type: 'application/octet-stream', size: 3,
      dataUrl: 'data:application/octet-stream;base64,AAEC',
    },
  }), 201);
  assert.equal(ifc.name, 'modell.ifc');
  assert.equal(ifc.category, 'ifc');
  assert.equal('file' in ifc, false);

  // Forged category is derived, not trusted.
  const png = await mustJson(await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'foto.png', type: 'image/png', dataUrl: PNG, category: 'pdf',
  }), 201);
  assert.equal(png.category, 'other');

  // Project is required and must be in scope.
  for (const body of [
    { projectId: 'all', name: 'a.pdf', type: 'application/pdf', dataUrl: PDF },
    { name: 'a.pdf', type: 'application/pdf', dataUrl: PDF },
    { projectId: '', name: 'a.pdf', type: 'application/pdf', dataUrl: PDF },
  ]) {
    const res = await post('/api/drawings', workerToken, body);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Välj ett projekt/);
  }
  assert.equal((await post('/api/drawings', adminToken, {
    projectId: 'all', name: 'a.pdf', type: 'application/pdf', dataUrl: PDF,
  })).status, 400); // even admin must pick a real project
  assert.equal((await post('/api/drawings', workerToken, {
    projectId: 'proj-b', name: 'a.pdf', type: 'application/pdf', dataUrl: PDF,
  })).status, 403);

  // Type/extension mismatches and unsupported types are rejected.
  assert.equal((await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'fake.pdf', type: 'image/png', dataUrl: PNG,
  })).status, 400);
  assert.equal((await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'fake.ifc', type: 'application/pdf', dataUrl: PDF,
  })).status, 400);
  assert.equal((await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'evil.exe', type: 'application/octet-stream',
    dataUrl: 'data:application/octet-stream;base64,TVo=',
  })).status, 400);

  // Oversize (>25 MB decoded) is rejected.
  const big = Buffer.alloc(25 * 1024 * 1024 + 1, 0x25).toString('base64');
  const oversize = await post('/api/drawings', workerToken, {
    projectId: 'proj-a', name: 'big.pdf', type: 'application/pdf',
    dataUrl: `data:application/pdf;base64,${big}`,
  });
  assert.equal(oversize.status, 400);

  // Renaming a legacy drawing rewrites it flat and re-derives category.
  const renamed = await mustJson(await put('/api/drawings/legacy-drawing', adminToken, { name: 'old.ifc' }));
  assert.equal(renamed.name, 'old.ifc');
  assert.equal(renamed.category, 'ifc');
  assert.equal('file' in renamed, false);
  assert.equal((await put(`/api/drawings/${pdf.id}`, workerToken, { projectId: 'all' })).status, 400);

  // Photos: SVG and declared-type mismatch rejected, size is actual.
  const entry = await mustJson(await post('/api/entries', workerToken, {
    projectId: 'proj-a', date: '2026-12-11', text: 'Foto', type: 'arbete',
  }), 201);
  assert.equal((await post(`/api/photos/entry/${entry.id}`, workerToken, {
    dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', name: 'x.svg', type: 'image/svg+xml',
  })).status, 400);
  assert.equal((await post(`/api/photos/entry/${entry.id}`, workerToken, {
    dataUrl: PNG, name: 'x.jpg', type: 'image/jpeg',
  })).status, 400);
  const photo = await mustJson(await post(`/api/photos/entry/${entry.id}`, workerToken, {
    dataUrl: PNG, name: 'x.png', type: 'image/png', size: 999999,
  }), 201);
  assert.equal(photo.size, Buffer.from(PNG.split(',')[1], 'base64').length);
  assert.equal(photo.uploadedBy, worker.id);

  // deleteUser: success, then login fails; self/last-admin denied.
  const temp = await mustJson(await post('/api/users', adminToken, {
    name: 'Temp', email: 'temp@example.test', role: 'hantverkare',
    projectIds: ['proj-a'], password: 'password-123',
  }), 201);
  assert.equal((await api(`/api/users/${temp.id}`, workerToken, { method: 'DELETE' })).status, 403);
  await mustJson(await api(`/api/users/${temp.id}`, adminToken, { method: 'DELETE' }));
  assert.equal((await post('/api/login', null, {
    email: 'temp@example.test', password: 'password-123',
  })).status, 401);
  sync = (await mustJson(await api('/api/sync', adminToken))).data;
  assert.ok(!sync.users.some((u) => u.id === temp.id));
  const selfDelete = await api(`/api/users/${admin.user.id}`, adminToken, { method: 'DELETE' });
  assert.equal(selfDelete.status, 409); // own account / last active admin
});
