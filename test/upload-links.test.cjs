const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { startHarness } = require('./helpers/harness.cjs');

const KEY = 'k'.repeat(40);

async function setup(t, env = {}) {
  const h = await startHarness(t, '', { env: { UPLOAD_PUBLIC_URL: 'https://notes.example/', UPLOAD_SIGNING_KEY: KEY, ...env } });
  const session = await h.initialize();
  async function call(name, args) {
    return (await h.rpc('tools/call', { name, arguments: args }, session)).json.result;
  }
  async function grant(args) {
    const result = await call('create-upload-url', args);
    assert.ok(!result.isError, JSON.stringify(result));
    return result.structuredContent;
  }
  // The URL carries the public host; send it to the local test server instead.
  const put = (url, body, headers = {}) => fetch(url.replace('https://notes.example', h.base), { method: 'PUT', body, headers });
  return { ...h, session, call, grant, put };
}

test('upload URLs are only offered when configured', async t => {
  const plain = await startHarness(t);
  const names = (await plain.rpc('tools/list', {}, await plain.initialize())).json.result.tools.map(tool => tool.name);
  assert.ok(!names.includes('create-upload-url'));
  assert.equal((await fetch(`${plain.base}/.mcp-upload/x.y`, { method: 'PUT', body: 'x' })).status, 404);
  const h = await setup(t);
  const listed = (await h.rpc('tools/list', {}, h.session)).json.result.tools.map(tool => tool.name);
  assert.ok(listed.includes('create-upload-url'));
});

test('a granted URL stores the exact bytes once and then refuses reuse', async t => {
  const h = await setup(t);
  const photo = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), randomBytes(2 * 1024 * 1024)]);
  const g = await h.grant({ filename: 'Attachments/photo.jpg' });
  assert.match(g.uploadUrl, /^https:\/\/notes\.example\/\.mcp-upload\/[\w-]+\.[\w-]+$/);
  assert.equal(g.method, 'PUT');
  assert.equal(g.embed, '![[Attachments/photo.jpg]]');
  assert.match(g.curl, /^curl .* -T <local-file> '/);
  assert.ok(Date.parse(g.expiresAt) > Date.now());
  // The PUT needs no MCP token and accepts any content type, including JSON.
  const response = await h.put(g.uploadUrl, photo, { 'Content-Type': 'application/json' });
  assert.equal(response.status, 201, await response.clone().text());
  const stored = await response.json();
  assert.equal(stored.size, photo.length);
  assert.equal(stored.contentType, 'image/jpeg');
  assert.deepEqual(h.files.get('Attachments/photo.jpg'), photo);
  assert.equal(h.requests.find(r => r.method === 'PUT').contentType, 'image/jpeg');
  assert.equal(h.requests.find(r => r.method === 'PUT').ifNoneMatch, '*');
  assert.equal((await h.put(g.uploadUrl, 'again')).status, 403);
  assert.deepEqual(h.files.get('Attachments/photo.jpg'), photo);
});

test('tampered, foreign, expired, empty and oversized uploads are rejected without writing', async t => {
  const h = await setup(t, { MAX_UPLOAD_BYTES: '1024' });
  const g = await h.grant({ filename: 'a.pdf' });
  const [payload, signature] = g.uploadUrl.split('/').pop().split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), p: 'other.pdf' })).toString('base64url');
  for (const url of [`https://notes.example/.mcp-upload/${forged}.${signature}`, `https://notes.example/.mcp-upload/${payload}`, 'https://notes.example/.mcp-upload/x.y']) {
    assert.equal((await h.put(url, 'pdf')).status, 403);
  }
  assert.equal((await h.put(g.uploadUrl, Buffer.alloc(2048))).status, 413);
  assert.equal((await h.put(g.uploadUrl, '')).status, 400);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
  // Rejected attempts do not use up the URL.
  assert.equal((await h.put(g.uploadUrl, '%PDF')).status, 201);
  assert.equal(h.files.get('a.pdf').toString(), '%PDF');
  const expired = await setup(t, { UPLOAD_URL_TTL_SECONDS: '0' });
  const old = await expired.grant({ filename: 'late.png' });
  const late = await expired.put(old.uploadUrl, 'png');
  assert.equal(late.status, 403);
  assert.match((await late.json()).error, /expired/);
});

test('upload URLs respect overwrite, path rules and racing creates', async t => {
  const h = await setup(t);
  await h.grant({ filename: 'x.png' }).then(g => h.put(g.uploadUrl, 'one'));
  const refused = await h.call('create-upload-url', { filename: 'x.png' });
  assert.equal(refused.isError, true);
  for (const filename of ['Note.md', '../x.png', '/x.png']) assert.equal((await h.call('create-upload-url', { filename })).isError, true);
  const replace = await h.grant({ filename: 'x.png', overwrite: true });
  assert.equal((await h.put(replace.uploadUrl, 'two')).status, 201);
  assert.equal(h.files.get('x.png').toString(), 'two');
  const racing = await h.grant({ filename: 'race.png' });
  h.notes.set('race.png', 'created meanwhile');
  const conflict = await h.put(racing.uploadUrl, 'mine');
  assert.equal(conflict.status, 409);
  assert.equal(h.notes.get('race.png'), 'created meanwhile');
});

test('the server refuses to start with a short signing key', async t => {
  await assert.rejects(startHarness(t, '', { env: { UPLOAD_PUBLIC_URL: 'https://notes.example', UPLOAD_SIGNING_KEY: 'short' } }));
});
