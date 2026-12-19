import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGitHubCodeHostConnector, parseRepo } from '../connectors/github.mjs'
import { ConnectorRegistry } from '../connectors/contracts.mjs'

function mockFetch() {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers })
    const u = new URL(url)
    let body = {}
    if (u.pathname === '/repos/acme/app') body = { full_name: 'acme/app', default_branch: 'main', private: true, description: 'Demo', html_url: 'https://github.com/acme/app' }
    else if (u.pathname === '/repos/acme/app/branches') body = [{ name: 'main', commit: { sha: 'abc' } }]
    else if (u.pathname === '/repos/acme/app/pulls') body = [{ number: 7, title: 'Add v2 routes', state: 'open', head: { ref: 'feat/v2' }, html_url: 'https://github.com/acme/app/pull/7', updated_at: '2026-12-19T10:00:00Z' }]
    else if (u.pathname === '/repos/acme/app/pulls/7') body = { number: 7, title: 'Add v2 routes', state: 'open', body: 'Moves routes', head: { ref: 'feat/v2' }, base: { ref: 'main' }, additions: 42, deletions: 3, changed_files: 2, html_url: 'https://github.com/acme/app/pull/7' }
    else if (u.pathname === '/repos/acme/app/pulls/7/files') body = [{ filename: 'src/routes.js', status: 'modified', additions: 40, deletions: 3 }, { filename: 'README.md', status: 'modified', additions: 2, deletions: 0 }]
    else if (u.pathname === '/repos/acme/app/commits') body = [{ sha: 'def', commit: { message: 'Add v2 routes\n\nDetails', author: { name: 'Alex', date: '2026-12-19T10:00:00Z' } } }]
    return { ok: true, status: 200, json: async () => body }
  }
  return { fetchImpl, calls }
}

test('parseRepo accepts owner/name strings and objects', () => {
  assert.deepEqual(parseRepo('acme/app'), { owner: 'acme', name: 'app' })
  assert.deepEqual(parseRepo('acme/app.git'), { owner: 'acme', name: 'app' })
  assert.deepEqual(parseRepo({ owner: 'acme', name: 'app' }), { owner: 'acme', name: 'app' })
  assert.equal(parseRepo('not-a-repo'), null)
})

test('GitHub connector exposes a curated read-only toolset and calls the REST API', async () => {
  const { fetchImpl, calls } = mockFetch()
  const connector = createGitHubCodeHostConnector({ token: 'ghp_secret', repo: 'acme/app', fetchImpl })
  assert.equal(connector.kind, 'code_host')
  assert.equal(connector.provider, 'github')
  assert.deepEqual([...connector.capabilities].sort(), ['read', 'read-diff'])
  const names = connector.tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['get_diff_summary', 'get_pull_request', 'get_repo', 'list_branches', 'list_changed_files', 'list_commits', 'list_pull_requests'])
  assert.equal(connector.tools.every((t) => t.mode === 'read'), true, 'no write tools')
  assert.equal(names.some((n) => /delete|merge|push|create/i.test(n)), false)

  const repo = await connector.callTool('get_repo', {})
  assert.equal(repo.fullName, 'acme/app')
  assert.equal(calls[0].headers.Authorization, 'Bearer ghp_secret')
  assert.equal(calls[0].headers['User-Agent'], 'calvin')

  const prs = await connector.callTool('list_pull_requests', {})
  assert.equal(prs[0].number, 7)
  const diff = await connector.callTool('get_diff_summary', { number: 7 })
  assert.equal(diff.additions, 42)
  assert.equal(diff.files.length, 2)
  const commits = await connector.callTool('list_commits', { branch: 'feat/v2' })
  assert.equal(commits[0].message, 'Add v2 routes')
  assert.equal(calls.some((c) => c.url.includes('/commits?per_page=20&sha=feat%2Fv2')), true)
})

test('GitHub connector degrades cleanly without a token or repo', async () => {
  const connector = createGitHubCodeHostConnector({ token: '', repo: null, fetchImpl: mockFetch().fetchImpl })
  await assert.rejects(() => connector.callTool('get_repo', {}), /needs a token/)
  const withToken = createGitHubCodeHostConnector({ token: 'ghp_x', repo: null, fetchImpl: mockFetch().fetchImpl })
  await assert.rejects(() => withToken.callTool('get_repo', {}), /No GitHub repository is linked/)
  assert.match(withToken.status().detail, /no repo linked/)
  assert.equal(new ConnectorRegistry({ connectors: [withToken] }).hasCapability('code_host', 'read-diff'), true)
})
