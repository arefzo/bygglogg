import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test('server enforces roles, project scope, sessions and allowlists', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bygglogg-security-'));
  // Legacy state: unsalted SHA-256 password + plaintext session tokens.
  await writeFile(join(dataDir, 'data.json'), JSON.stringify({
    version: 1,
    revision: 0,
    settings: {},
    projects: [], templates: [], activities: [], entries: [], timeReports: [],
    inspections: [], photos: {}, drawings: [], fika: [],
    users: [{
      id: 'legacy-admin',
      name: 'Legacy Admin',
      email: 'admin@example.test',
      role: 'admin',
      active: true,
      projectIds: [],
      passwordHash: sha256('legacy-password'),
      sessionToken: 'legacy-token',
      sessionTokens: ['legacy-token'],
    }],
  }));

  let child;
  let output = '';
  let baseUrl;

  async function startServer() {
    output = '';
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: dataDir,
        DATABASE_URL: '', BOOTSTRAP_ADMIN_EMAIL: '', BOOTSTRAP_ADMIN_PASSWORD: '',
      },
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

  async function stopServer() {
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  t.after(async () => {
    await stopServer();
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
  async function login(email, password) {
    const response = await post('/api/login', null, { email, password });
    assert.equal(response.status, 200, `login ${email}`);
    return response.json();
  }
  async function mustJson(response, status = 200) {
    assert.equal(response.status, status, await response.clone().text().catch(() => ''));
    return response.json();
  }

  await startServer();

  // Security headers, no /test route, no path traversal.
  const home = await fetch(`${baseUrl}/`);
  assert.match(home.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(`${baseUrl}/test/security.test.mjs`)).status, 404);
  const traversal = await fetch(`${baseUrl}/src/%2e%2e/server.mjs`);
  assert.notEqual(traversal.status, 200);
  assert.doesNotMatch(await traversal.text(), /hashPassword/);

  // Legacy plaintext session is invalid; legacy password logs in and rehashes.
  assert.equal((await api('/api/me', 'legacy-token')).status, 401);
  const admin = await login('admin@example.test', 'legacy-password');
  const adminToken = admin.token;
  let saved = JSON.parse(await readFile(join(dataDir, 'data.json'), 'utf8'));
  assert.match(saved.users[0].passwordHash, /^scrypt\$/);
  assert.equal('sessionToken' in saved.users[0], false);
  assert.equal('sessionTokens' in saved.users[0], false);
  assert.ok(saved.users[0].sessions.every((s) => s.tokenHash !== adminToken && s.expiresAt));

  // Seed projects/template/users through the admin API.
  const projectA = await mustJson(await post('/api/projects', adminToken, { name: 'Project A' }), 201);
  const projectB = await mustJson(await post('/api/projects', adminToken, { name: 'Project B' }), 201);
  const template = await mustJson(await post('/api/templates', adminToken, {
    name: 'Safety', items: [{ group: 'Site', label: 'Access clear' }],
  }), 201);

  async function createUser(name, email, role, projectIds, extra = {}) {
    return mustJson(await post('/api/users', adminToken, {
      name, email, role, projectIds, password: 'password-123', ...extra,
    }), 201);
  }
  const manager = await createUser('Manager', 'manager@example.test', 'arbetsledare', [projectA.id]);
  const worker = await createUser('Worker', 'worker@example.test', 'hantverkare', [projectA.id]);
  const client = await createUser('Client', 'client@example.test', 'klient', [projectA.id]);
  const outsider = await createUser('Outsider', 'outsider@example.test', 'hantverkare', [projectB.id]);

  // Admin UI flow: create without password, then setPassword.
  const uiUser = await mustJson(await post('/api/users', adminToken, {
    name: 'UI User', email: 'ui@example.test', role: 'hantverkare', projectIds: [projectA.id],
  }), 201);
  assert.equal((await put(`/api/users/${uiUser.id}/password`, adminToken, { password: 'short' })).status, 400);
  await mustJson(await put(`/api/users/${uiUser.id}/password`, adminToken, { password: 'ui-password-1' }));

  // Mass assignment on user creation is ignored (id/hash/sessions).
  const forged = await createUser('Forged', 'forged@example.test', 'hantverkare', [projectA.id], {
    id: 'forged-id',
    passwordHash: sha256('attacker-password'),
    sessionToken: 'attacker-token',
    sessionTokens: ['attacker-token'],
    sessions: [{ tokenHash: sha256('attacker-token'), expiresAt: new Date(Date.now() + 86400000).toISOString() }],
  });
  assert.notEqual(forged.id, 'forged-id');
  assert.equal((await api('/api/me', 'attacker-token')).status, 401);
  assert.equal((await post('/api/login', null, { email: 'forged@example.test', password: 'attacker-password' })).status, 401);
  await login('forged@example.test', 'password-123');

  const managerToken = (await login('manager@example.test', 'password-123')).token;
  const workerToken = (await login('worker@example.test', 'password-123')).token;
  const clientToken = (await login('client@example.test', 'password-123')).token;
  const outsiderToken = (await login('outsider@example.test', 'password-123')).token;

  // Worker entry: publish/locked/author/id mass assignment is ignored.
  const entry = await mustJson(await post('/api/entries', workerToken, {
    id: 'crafted"><script>alert(1)</script>',
    projectId: projectA.id, date: '2026-12-11', text: 'Work done', type: 'arbete',
    publish: true, published: true, locked: true, authorId: manager.id,
    comments: [{ userId: manager.id, text: 'forged' }],
  }), 201);
  assert.notEqual(entry.id, 'crafted"><script>alert(1)</script>');
  assert.equal(entry.published, false);
  assert.equal(entry.locked, false);
  assert.equal(entry.authorId, worker.id);
  assert.deepEqual(entry.comments, []);

  const entryB = await mustJson(await post('/api/entries', adminToken, {
    projectId: projectB.id, date: '2026-12-11', text: 'Secret B', publish: true,
  }), 201);
  assert.equal(entryB.published, true);
  await mustJson(await post(`/api/photos/entry/${entry.id}`, workerToken, {
    dataUrl: PNG, name: 'a.png', type: 'image/png', size: 100,
  }), 201);
  await mustJson(await post(`/api/photos/entry/${entryB.id}`, adminToken, {
    dataUrl: PNG, name: 'b.png', type: 'image/png', size: 100,
  }), 201);
  await mustJson(await post('/api/drawings', adminToken, {
    projectId: projectB.id, name: 'b.pdf', type: 'application/pdf', size: 10,
    dataUrl: 'data:application/pdf;base64,JVBERi0xLjQK',
  }), 201);
  await mustJson(await post('/api/fika', adminToken, { title: 'Secret task', projectId: projectB.id }), 201);

  // Klient: no writes, no time, only published scoped entries.
  assert.equal((await post('/api/entries', clientToken, {
    projectId: projectA.id, date: '2026-12-11', text: 'Client entry',
  })).status, 403);
  assert.deepEqual(await mustJson(await api('/api/timeReports', clientToken)), []);
  assert.equal((await put(`/api/users/${admin.user.id}/password`, clientToken, { password: 'hacked-password' })).status, 403);
  assert.equal((await post(`/api/entries/${entry.id}/comments`, clientToken, { text: 'unpublished' })).status, 404);
  let sync = (await mustJson(await api('/api/sync', clientToken))).data;
  assert.deepEqual(sync.entries, []); // entry A not published yet, B out of scope
  assert.deepEqual(sync.timeReports, []);
  assert.deepEqual(sync.projects.map((p) => p.id), [projectA.id]);
  assert.deepEqual(sync.drawings, []);
  assert.deepEqual(sync.fika, []);
  assert.ok(!Object.keys(sync.photos).some((key) => key.includes(entryB.id)));
  assert.ok(sync.users.filter((u) => u.id !== client.id).every((u) => !('email' in u)));

  // Arbetsledare publishes; then klient can read + comment.
  await mustJson(await post('/api/entries/publish', managerToken, {
    projectIds: [projectA.id], date: '2026-12-11',
  }));
  sync = (await mustJson(await api('/api/sync', clientToken))).data;
  assert.deepEqual(sync.entries.map((e) => e.id), [entry.id]);
  assert.ok(Object.keys(sync.photos).some((key) => key.includes(entry.id)));
  await mustJson(await post(`/api/entries/${entry.id}/comments`, clientToken, { text: 'Looks good' }), 201);

  // Hantverkare limits.
  const workerReport = await mustJson(await post('/api/timeReports', workerToken, {
    projectId: projectA.id, date: '2026-12-11', minutes: 480, status: 'inskickad', userId: manager.id,
  }), 201);
  assert.equal(workerReport.userId, worker.id); // forced to self
  const managerReport = await mustJson(await post('/api/timeReports', managerToken, {
    projectId: projectA.id, date: '2026-12-11', minutes: 480, status: 'inskickad',
  }), 201);
  assert.equal((await put(`/api/timeReports/${workerReport.id}/status`, workerToken, { status: 'godkand' })).status, 403);
  assert.equal((await post('/api/users', workerToken, {
    name: 'Evil', email: 'evil@example.test', role: 'admin', projectIds: [],
  })).status, 403);
  assert.equal((await put(`/api/users/${worker.id}`, workerToken, { role: 'admin' })).status, 403);
  assert.equal((await put('/api/settings', workerToken, { companyName: 'Evil AB' })).status, 403);
  assert.equal((await post('/api/entries', workerToken, {
    projectId: projectB.id, date: '2026-12-11', text: 'Out of scope',
  })).status, 403);
  sync = (await mustJson(await api('/api/sync', workerToken))).data;
  assert.deepEqual(sync.projects.map((p) => p.id), [projectA.id]);
  assert.ok(!sync.entries.some((e) => e.id === entryB.id));
  assert.deepEqual(sync.timeReports.map((r) => r.id), [workerReport.id]); // own only
  assert.ok(sync.users.filter((u) => u.id !== worker.id).every((u) => !('email' in u)));

  // Outsider (project B) cannot see project A data.
  sync = (await mustJson(await api('/api/sync', outsiderToken))).data;
  assert.deepEqual(sync.projects.map((p) => p.id), [projectB.id]);
  assert.ok(!sync.entries.some((e) => e.id === entry.id));

  // Inspection: worker runs it, only manager signs.
  const inspection = await mustJson(await post('/api/inspections', workerToken, {
    templateId: template.id, projectId: projectA.id, date: '2026-12-11',
    title: 'Round', inspectorId: manager.id, status: 'signerad', signedBy: manager.id,
  }), 201);
  assert.equal(inspection.inspectorId, worker.id); // forced to self for non-manager
  assert.equal(inspection.status, 'pagaende');
  await mustJson(await put(
    `/api/inspections/${inspection.id}/items/${inspection.items[0].id}`,
    workerToken, { result: 'godkand' },
  ));
  assert.equal((await post(`/api/inspections/${inspection.id}/sign`, workerToken, {})).status, 403);
  assert.equal((await post(`/api/inspections/${inspection.id}/sign`, clientToken, {})).status, 403);

  // Arbetsledare: approve + sign, but no administration, no self-approval.
  await mustJson(await put(`/api/timeReports/${workerReport.id}/status`, managerToken, { status: 'godkand' }));
  assert.equal((await put(`/api/timeReports/${managerReport.id}/status`, managerToken, { status: 'godkand' })).status, 403);
  const signed = await mustJson(await post(`/api/inspections/${inspection.id}/sign`, managerToken, {}));
  assert.equal(signed.status, 'signerad');
  assert.equal(signed.signedBy, manager.id);
  assert.equal((await post('/api/users', managerToken, {
    name: 'Nope', email: 'nope@example.test', role: 'hantverkare', projectIds: [],
  })).status, 403);
  assert.equal((await put('/api/settings', managerToken, { companyName: 'Nope AB' })).status, 403);
  assert.equal((await post('/api/projects', managerToken, { name: 'Nope' })).status, 403);
  assert.equal((await post('/api/templates', managerToken, {
    name: 'Nope', items: [{ label: 'x' }],
  })).status, 403);

  // Admin manages users; deactivation and password change revoke sessions.
  const temp = await createUser('Temp', 'temp@example.test', 'hantverkare', [projectA.id]);
  const tempToken = (await login('temp@example.test', 'password-123')).token;
  assert.equal((await api('/api/me', tempToken)).status, 200);
  await mustJson(await put(`/api/users/${temp.id}`, adminToken, { active: false }));
  assert.equal((await api('/api/me', tempToken)).status, 401);
  assert.equal((await post('/api/login', null, { email: 'temp@example.test', password: 'password-123' })).status, 401);

  await mustJson(await put(`/api/users/${client.id}/password`, adminToken, { password: 'new-client-pass' }));
  assert.equal((await api('/api/me', clientToken)).status, 401);
  await login('client@example.test', 'new-client-pass');

  // Duplicate email and invalid role are rejected.
  assert.equal((await post('/api/users', adminToken, {
    name: 'Dup', email: 'worker@example.test', role: 'hantverkare', projectIds: [],
  })).status, 409);
  assert.equal((await post('/api/users', adminToken, {
    name: 'Bad', email: 'bad@example.test', role: 'superuser', projectIds: [],
  })).status, 400);

  // Login rate limiting: 10 failures lock out even the right password.
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await post('/api/login', null, {
      email: 'outsider@example.test', password: 'wrong-password',
    })).status, 401);
  }
  assert.equal((await post('/api/login', null, {
    email: 'outsider@example.test', password: 'password-123',
  })).status, 429);

  saved = JSON.parse(await readFile(join(dataDir, 'data.json'), 'utf8'));
  assert.ok(saved.users.every((u) => !('sessionToken' in u) && !('sessionTokens' in u)));
  assert.ok(saved.users.filter((u) => u.passwordHash).every((u) => u.passwordHash.startsWith('scrypt$')));
});
