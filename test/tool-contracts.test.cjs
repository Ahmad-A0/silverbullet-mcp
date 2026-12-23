const { test } = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const { startHarness } = require('./helpers/harness.cjs');

async function setup(t, env) {
  const h = await startHarness(t, '', { env });
  const session = await h.initialize();
  const listed = await h.rpc('tools/list', {}, session);
  const ajv = new Ajv({ strict: false });
  const validators = new Map(listed.json.result.tools.map(tool => {
    assert.ok(tool.outputSchema, `${tool.name} has an output schema`);
    return [tool.name, ajv.compile(tool.outputSchema)];
  }));
  async function call(name, args, error = false) {
    const response = await h.rpc('tools/call', { name, arguments: args }, session);
    const result = response.json.result;
    assert.ok(result, JSON.stringify(response.json));
    if (error) assert.equal(result.isError, true, JSON.stringify(result));
    else {
      assert.ok(!result.isError, JSON.stringify(result));
      const valid = validators.get(name);
      assert.ok(valid(result.structuredContent), `${name}: ${JSON.stringify(valid.errors)}`);
      assert.equal(result.content[0].type, 'text');
    }
    return result;
  }
  return { ...h, call };
}

test('edit-note previews and applies multiple original-snapshot edits with literal replacements', async t => {
  const h = await setup(t);
  const original = 'First: alpha\r\nSecond: beta\r\n';
  h.notes.set('Test.md', original);
  const args = { filename: 'Test.md', edits: [
    { oldText: 'alpha', newText: 'beta' },
    { oldText: 'beta', newText: "$& $$ $' $` $1" },
  ] };
  const preview = (await h.call('edit-note', { ...args, dryRun: true })).structuredContent;
  assert.equal(preview.applied, false);
  assert.match(preview.diff, /-First: alpha/);
  assert.equal(h.notes.get('Test.md'), original);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
  const applied = (await h.call('edit-note', { ...args, expectedRevision: preview.revision })).structuredContent;
  assert.equal(applied.applied, true);
  assert.equal(h.notes.get('Test.md'), "First: beta\r\nSecond: $& $$ $' $` $1\r\n");
  assert.notEqual(applied.revision, preview.revision);
  const writes = h.requests.filter(r => r.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].ifMatch, preview.revision);
});

test('bad, ambiguous, overlapping, stale, and unsupported edits never write', async t => {
  const h = await setup(t);
  h.notes.set('Test.md', 'hello hello');
  for (const edits of [
    [{ oldText: 'hello', newText: 'x' }],
    [{ oldText: 'hello', newText: 'x', expectedMatches: 2 }, { oldText: 'absent', newText: 'x' }],
    [{ oldText: 'hello hello', newText: 'x' }, { oldText: 'hello', newText: 'x', expectedMatches: 2 }],
    [{ oldText: 'Hello', newText: 'x' }],
    [{ oldText: '', newText: 'x' }],
  ]) {
    await h.call('edit-note', { filename: 'Test.md', edits }, true);
    assert.equal(h.notes.get('Test.md'), 'hello hello');
  }
  const read = (await h.call('read-note', { filename: 'Test.md' })).structuredContent;
  h.notes.set('Test.md', 'new content');
  await h.call('edit-note', { filename: 'Test.md', expectedRevision: read.revision,
    edits: [{ oldText: 'new', newText: 'old' }] }, true);
  h.controls.etags = false;
  await h.call('edit-note', { filename: 'Test.md', edits: [{ oldText: 'new', newText: 'old' }] }, true);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
});

test('edit-note uses X-SilverBullet-Revision when the ETag is not accepted by If-Match (SilverBullet 3)', async t => {
  const h = await setup(t);
  h.controls.sb3 = true;
  const read = (await h.call('read-note', { filename: 'Test.md' })).structuredContent;
  assert.match(read.revision, /^"sha256:/);
  const applied = (await h.call('edit-note', { filename: 'Test.md', expectedRevision: read.revision,
    edits: [{ oldText: 'hello', newText: 'hi' }] })).structuredContent;
  assert.equal(applied.applied, true);
  assert.equal(h.notes.get('Test.md'), 'hi world');
  assert.equal(h.requests.filter(r => r.method === 'PUT').at(-1).ifMatch, read.revision);
  await h.call('edit-note', { filename: 'Test.md', expectedRevision: read.revision,
    edits: [{ oldText: 'hi', newText: 'hey' }] }, true);
  assert.equal(h.notes.get('Test.md'), 'hi world');
});

test('write-time revision conflict preserves a concurrent external change', async t => {
  const h = await setup(t);
  h.controls.beforeWrite = (name, notes) => notes.set(name, 'external update');
  const result = await h.call('edit-note', { filename: 'Test.md', edits: [{ oldText: 'hello', newText: 'hi' }] }, true);
  assert.match(result.content[0].text, /Revision conflict/);
  assert.equal(h.notes.get('Test.md'), 'external update');
});

test('explicit match counts work and unchanged edits skip writes', async t => {
  const h = await setup(t);
  h.notes.set('Test.md', 'same same');
  const same = (await h.call('edit-note', { filename: 'Test.md', edits: [{ oldText: 'same', newText: 'same', expectedMatches: 2 }] })).structuredContent;
  assert.equal(same.applied, false);
  assert.equal(same.changed, false);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
  const changed = (await h.call('edit-note', { filename: 'Test.md', edits: [{ oldText: 'same', newText: '', expectedMatches: 2 }] })).structuredContent;
  assert.deepEqual(changed.replacements, [2]);
  assert.equal(h.notes.get('Test.md'), ' ');
});

test('read, list, search, batch, create, delete and legacy replacement return valid structured results', async t => {
  const h = await setup(t);
  let read = (await h.call('read-note', { filename: 'Test.md', limit: 5 })).structuredContent;
  assert.equal(read.content, 'hello'); assert.equal(read.nextOffset, 5);
  read = (await h.call('read-note', { filename: 'Test.md', offset: 5 })).structuredContent;
  assert.equal(read.content, ' world'); assert.equal(read.nextOffset, null);
  const list = (await h.call('list-notes', { limit: 1 })).structuredContent;
  assert.equal(list.notes.length, 1); assert.ok(list.nextCursor);
  const next = (await h.call('list-notes', { limit: 1, cursor: list.nextCursor })).structuredContent;
  assert.notEqual(list.notes[0].name, next.notes[0].name); assert.equal(next.nextCursor, null);
  await h.call('list-notes', { namePattern: '^absent' });
  const batch = (await h.call('read-multiple-notes', { filenames: ['Test.md'], contentLimit: 3 })).structuredContent;
  assert.equal(batch.notes[0].content, 'hel'); assert.equal(batch.notes[0].truncated, true);
  const summary = (await h.call('read-multiple-notes', { filenames: ['Test.md'], format: 'summary', contentLimit: 3 })).structuredContent;
  assert.equal(summary.notes[0].contentPreview, 'hel');
  assert.equal(summary.notes[0].truncated, true);
  await h.call('read-multiple-notes', { namePattern: '^absent' });
  const partial = (await h.call('read-multiple-notes', { filenames: ['missing.md', 'Test.md'] })).structuredContent;
  assert.equal(partial.summary.errorCount, 1);
  await h.call('search-notes', { query: 'hello' });
  await h.call('search-notes', { query: '[' , useRegex: false });
  const replaced = (await h.call('search-replace-note', { filename: 'Test.md', searchPattern: '(hello)', replaceText: 'HELLO', useRegex: true, replaceAll: false })).structuredContent;
  assert.equal(replaced.replacements, 1, 'capture groups are not replacements');
  await h.call('search-replace-note', { filename: 'Test.md', searchPattern: 'absent', replaceText: '' });
  await h.call('create-note', { filename: 'New.md', content: 'new' });
  await h.call('delete-note', { filename: 'New.md' });
});

test('invalid patterns and limits are explicit tool errors', async t => {
  const h = await setup(t);
  for (const [name, args] of [
    ['search-replace-note', { filename: 'Test.md', searchPattern: '[', replaceText: 'x', useRegex: true }],
    ['search-notes', { query: '[' }], ['search-notes', { query: 'hello', page: 0 }],
    ['search-notes', { query: 'hello', maxResults: 0.5 }],
    ['list-notes', { limit: 0 }], ['list-notes', { cursor: '!' }],
    ['read-note', { filename: 'Test.md', offset: -1 }],
    ['read-multiple-notes', { namePattern: '[' }],
    ['edit-note', { filename: 'Test.md', edits: [{ oldText: 'hello', newText: 'hi' }], dryrun: true }],
    ['edit-note', { filename: 'Test.md', edits: [{ oldText: 'hello', newText: 'hi', expectedMatch: 2 }] }],
  ]) await h.call(name, args, true);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
});

test('create-note stops on read errors and cannot overwrite a racing create', async t => {
  const h = await setup(t);
  h.controls.readStatus = 403;
  await h.call('create-note', { filename: 'New.md', content: 'new' }, true);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
  h.controls.readStatus = null;
  h.controls.beforeWrite = (name, notes) => notes.set(name, 'external create');
  await h.call('create-note', { filename: 'New.md', content: 'new' }, true);
  assert.equal(h.notes.get('New.md'), 'external create');
  assert.equal(h.requests.find(r => r.method === 'PUT').ifNoneMatch, '*');
});

test('search results bound match snippets and report failed reads', async t => {
  const h = await setup(t);
  h.notes.set('Test.md', Array.from({ length: 30 }, () => `hello ${'x'.repeat(2500)}`).join('\n'));
  const found = (await h.call('search-notes', { query: 'hello', maxMatchesPerNote: 2, concise: false })).structuredContent;
  assert.equal(found.results[0].score, 30);
  assert.equal(found.results[0].matches.length, 2);
  assert.equal(found.results[0].matchesTruncated, true);
  assert.ok(found.results[0].matches.every(match => match.content.length <= 2000));
  h.controls.readStatus = 503;
  const failed = await h.call('search-notes', { query: 'absent', enableCaching: false });
  assert.ok(failed.structuredContent.errors.length > 0);
  assert.match(failed.content[0].text, /incomplete/);
});


test('exact editing preserves BOM, Unicode, line endings, and the missing final newline', async t => {
  const h = await setup(t);
  h.notes.set('Test.md', '\uFEFFTitle\r\n  α😀');
  await h.call('edit-note', { filename: 'Test.md', edits: [{ oldText: 'α😀', newText: 'β😀' }] });
  assert.equal(h.notes.get('Test.md'), '\uFEFFTitle\r\n  β😀');
});

test('MD_ONLY_EDITS restricts search-replace-note and edit-note to .md notes, like create-note and delete-note', async t => {
  const h = await setup(t, { MD_ONLY_EDITS: 'true' });
  for (const filename of ['_plug/x.plug.js', 'Library/std.lua', 'Test.MD.bak']) {
    h.notes.set(filename, 'original');
    await h.call('search-replace-note', { filename, searchPattern: 'original', replaceText: 'changed' }, true);
    await h.call('edit-note', { filename, edits: [{ oldText: 'original', newText: 'changed' }] }, true);
    assert.equal(h.notes.get(filename), 'original', filename);
  }
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
});

test('search-replace-note and edit-note edit non-.md files unless MD_ONLY_EDITS is set', async t => {
  const h = await setup(t);
  h.notes.set('Library/std.lua', 'original');
  await h.call('search-replace-note', { filename: 'Library/std.lua', searchPattern: 'original', replaceText: 'changed' });
  assert.equal(h.notes.get('Library/std.lua'), 'changed');
  await h.call('edit-note', { filename: 'Library/std.lua', edits: [{ oldText: 'changed', newText: 'edited' }] });
  assert.equal(h.notes.get('Library/std.lua'), 'edited');
});

test('upload-file stores exact bytes, including bodies above the default JSON limit', async t => {
  const h = await setup(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), require('node:crypto').randomBytes(300 * 1024)]);
  const uploaded = (await h.call('upload-file', { filename: 'Attachments/shot.png', content: png.toString('base64') })).structuredContent;
  assert.deepEqual(h.files.get('Attachments/shot.png'), png);
  assert.equal(uploaded.size, png.length);
  assert.equal(uploaded.contentType, 'image/png');
  assert.equal(uploaded.embed, '![[Attachments/shot.png]]');
  const put = h.requests.find(r => r.method === 'PUT');
  assert.equal(put.contentType, 'image/png');
  assert.equal(put.ifNoneMatch, '*');
  await h.call('upload-file', { filename: 'doc.pdf', content: `data:application/pdf;base64,${Buffer.from('%PDF-1.7').toString('base64')}` });
  assert.equal(h.files.get('doc.pdf').toString(), '%PDF-1.7');
  assert.equal(h.requests.filter(r => r.method === 'PUT').at(-1).contentType, 'application/pdf');
});

test('upload-file refuses overwrite by default and replaces with overwrite=true', async t => {
  const h = await setup(t);
  await h.call('upload-file', { filename: 'a.bin', content: Buffer.from('one').toString('base64') });
  const puts = h.requests.filter(r => r.method === 'PUT').length;
  await h.call('upload-file', { filename: 'a.bin', content: Buffer.from('two').toString('base64') }, true);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, puts);
  const replaced = (await h.call('upload-file', { filename: 'a.bin', content: Buffer.from('two').toString('base64'), overwrite: true })).structuredContent;
  assert.equal(h.files.get('a.bin').toString(), 'two');
  assert.equal(replaced.contentType, 'application/octet-stream');
});

test('upload-file rejects notes, unsafe paths, invalid base64 and oversized files without writing', async t => {
  const h = await setup(t, { MAX_UPLOAD_BYTES: '16' });
  const ok = Buffer.from('x').toString('base64');
  for (const args of [
    { filename: 'Note.md', content: ok }, { filename: '/abs.png', content: ok },
    { filename: 'a/../b.png', content: ok }, { filename: 'a//b.png', content: ok },
    { filename: 'bad.png', content: 'not base64!' }, { filename: 'empty.png', content: '====' },
    { filename: 'big.png', content: Buffer.alloc(17).toString('base64') },
  ]) await h.call('upload-file', args, true);
  assert.equal(h.requests.filter(r => r.method === 'PUT').length, 0);
});

test('delete-file removes non-note files and rejects notes, unsafe paths and missing files', async t => {
  const h = await setup(t);
  await h.call('upload-file', { filename: 'Attachments/old.png', content: Buffer.from('png').toString('base64') });
  const deleted = (await h.call('delete-file', { filename: 'Attachments/old.png' })).structuredContent;
  assert.deepEqual(deleted, { filename: 'Attachments/old.png', deleted: true });
  assert.equal(h.files.has('Attachments/old.png'), false);
  for (const filename of ['Test.md', '../x.png', '/x.png', 'Attachments/old.png']) await h.call('delete-file', { filename }, true);
  assert.equal(h.notes.get('Test.md'), 'hello world');
  assert.equal(h.requests.filter(r => r.method === 'DELETE').length, 1);
});
