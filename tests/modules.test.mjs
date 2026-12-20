import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('browser imports use one versioned URL per module', () => {
  const index = new URL('../index.html', import.meta.url)
  const entry = readFileSync(index, 'utf8').match(/<script type="module" src="([^"]+)"/)[1]
  const modules = new Map()
  function visit(url) {
    assert.ok(url.searchParams.get('v'), 'Unversioned module ' + url.pathname)
    if (modules.has(url.pathname)) {
      assert.equal(url.href, modules.get(url.pathname))
      return
    }
    modules.set(url.pathname, url.href)
    const source = readFileSync(url, 'utf8')
    for (const [, path] of source.matchAll(/from ['"]([^'"]+\.mjs[^'"]*)['"]/g)) {
      visit(new URL(path, url))
    }
  }
  visit(new URL(entry, index))
})
