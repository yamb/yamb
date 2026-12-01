import assert from 'node:assert/strict';
import test from 'node:test';

import { yamb } from '../../src/index.js';
import { blogWith, postData, storageWith } from '../perf/fixture.js';

const precise = '2026-11-01T12:00:00.000000001Z';
const rows = Array.from(['a', 'b', 'c'], (id, i) => ({
  ...postData(128, i),
  id,
  uri: `2026/11/baseline-${i}`,
  updatedAt: precise
}));

async function opened(t, select, config = {}) {
  const storage = { ...storageWith(rows), select };
  const blog = await blogWith([], { storage, ...config });

  t.after(() => blog.close());

  return blog;
}

function source(records, seen = {}) {
  return (query, fields, options) => {
    seen.calls = [...(seen.calls ?? []), { query, fields, options }];

    return {
      async *[Symbol.asyncIterator]() {
        seen.opened = (seen.opened ?? 0) + 1;

        try {
          yield* structuredClone(records);
        } finally {
          seen.closed = (seen.closed ?? 0) + 1;
        }
      }
    };
  };
}

test('legacy storage rejects new operations and keeps the existing ones', async (t) => {
  const blog = await blogWith(rows);
  t.after(() => blog.close());

  for (const query of [{ any: ['x'] }, { any: [] }, { ids: ['a'] }, { ids: [] }]) {
    assert.throws(() => blog.all(query), { code: 'YAMB_STORAGE_UNSUPPORTED' });
  }

  assert.throws(() => blog.published.select('id'), { code: 'YAMB_STORAGE_UNSUPPORTED' });

  const posts = await Array.fromAsync(blog.published);
  assert.deepEqual(
    posts.map((post) => post.id),
    ['a', 'b', 'c']
  );
  assert.equal(await blog.published.tagged('javascript').count(), 3);
});

test('invalid predicates and fields fail query validation before storage is asked', async (t) => {
  const seen = {};
  const blog = await opened(t, source(rows, seen));

  for (const query of [
    { any: 'svg' },
    { any: [''] },
    { any: ['x'.repeat(65)] },
    { any: Array(51).fill('svg') },
    { ids: 'a' },
    { ids: [''] },
    { ids: [1] },
    { ids: ['x'.repeat(65)] },
    { ids: Array(51).fill('a') }
  ]) {
    assert.throws(() => blog.all(query), { code: 'YAMB_QUERY_VALIDATION' });
  }

  for (const fields of [[], ['text'], ['id', 'options'], ['__proto__'], [['id']]]) {
    assert.throws(() => blog.all().select(...fields), { code: 'YAMB_QUERY_VALIDATION' });
  }

  assert.equal(seen.calls, undefined);
});

test('select forwards query, distinct fields and selection, and captures a live related list', async (t) => {
  const seen = {};
  const blog = await opened(t, source(rows, seen));
  const post = blog.build({ title: 'Links', links: { related: ['a', 'b'] } });
  const visible = blog.all({ status: 'published', ids: post.links.related, any: ['svg'] });

  post.links.related.push('c');
  await Array.fromAsync(visible.order('title').offset(1).limit(2).select('id', 'uri', 'id'));

  const [{ query, fields, options }] = seen.calls;
  assert.deepEqual(query, { status: 'published', ids: ['a', 'b'], any: ['svg'] });
  assert.deepEqual(fields, ['id', 'uri']);
  assert.deepEqual(options, { order: 'title', offset: 1, limit: 2, signal: undefined });
});

test('rows are plain, hold only the selected fields and keep instant precision', async (t) => {
  const blog = await opened(
    t,
    source([rows[0], { ...rows[1], status: 'draft', publishedAt: undefined }])
  );
  const all = ['id', 'uri', 'slug', 'title', 'status', 'createdAt', 'updatedAt', 'publishedAt'];
  const [full, draft] = await Array.fromAsync(blog.all().select(...all));
  const post = await blog.find('a');

  for (const field of all) {
    assert.equal(String(full[field]), String(post[field]));
  }

  assert.deepEqual(Object.keys(full), all);
  assert.equal(Object.getPrototypeOf(full), Object.prototype);
  assert.ok(full.updatedAt instanceof Temporal.Instant);
  assert.equal(full.updatedAt.toString(), precise);
  assert.equal(Object.hasOwn(draft, 'publishedAt'), false);

  const [only] = await Array.fromAsync(blog.all().select('updatedAt'));
  assert.deepEqual(Object.keys(only), ['updatedAt']);
});

test('a corrupt selected field fails as a storage read and an unselected one does not', async (t) => {
  const blog = await opened(t, source([{ ...rows[0], title: '' }]));

  await assert.rejects(Array.fromAsync(blog.all().select('id', 'title')), {
    code: 'YAMB_STORAGE_READ',
    details: { id: 'a', uri: rows[0].uri, field: 'title' }
  });
  assert.deepEqual(await Array.fromAsync(blog.all().select('id')), [{ id: 'a' }]);
});

test('traversals are lazy and independent, and zero limit reads nothing', async (t) => {
  const seen = {};
  const blog = await opened(t, source(rows, seen));
  const selected = blog.all().select('id');

  assert.equal(seen.opened, undefined);
  assert.deepEqual(await Array.fromAsync(blog.all().limit(0).select('id')), []);
  assert.equal(seen.calls, undefined);

  const a = selected[Symbol.asyncIterator]();
  const b = selected[Symbol.asyncIterator]();
  const first = await a.next();
  const second = await a.next();
  const other = await b.next();
  assert.deepEqual([first.value.id, second.value.id, other.value.id], ['a', 'b', 'a']);
  assert.equal(seen.opened, 2);

  await a.return();
  await b.return();
  assert.equal(seen.closed, 2);
});

test('break, abort and failure release the cursor and keep the native reason', async (t) => {
  const seen = {};
  const blog = await opened(t, source(rows, seen));

  for await (const _ of blog.all().select('id')) {
    break;
  }

  assert.equal(seen.closed, 1);

  for (const reason of [new Error('stop'), null, 'stop']) {
    const controller = new AbortController();
    const selected = blog.all({}, { signal: controller.signal }).select('id');
    const { closed, opened: before } = seen;

    await assert.rejects(
      async () => {
        for await (const _ of selected) {
          controller.abort(reason);
        }
      },
      (error) => error === reason
    );
    assert.equal(seen.closed, closed + 1);

    await assert.rejects(Array.fromAsync(selected), (error) => error === reason);
    assert.equal(seen.opened, before + 1);
  }

  const failure = new Error('read failed');
  const failing = await opened(t, async function* () {
    yield rows[0];
    throw failure;
  });

  await assert.rejects(Array.fromAsync(failing.all().select('id')), (error) => error === failure);
});

test('select requires an open blog at traversal', async () => {
  const blog = yamb({ storage: { ...storageWith(rows), select: source(rows) } });

  await assert.rejects(Array.fromAsync(blog.all().select('id')), { code: 'YAMB_NOT_OPEN' });
});
