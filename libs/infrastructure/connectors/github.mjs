/**
 * GitHub code host connector (first code-host connector).
 *
 * Read-only curated toolset over the GitHub REST API with the user's token
 * (from the OS keychain): repo, branches, pull requests, commits, changed
 * files and a diff summary. No write operations in this round.
 */
import { defineConnector, defineTool } from './contracts.mjs'

export function parseRepo(repo) {
  if (!repo) return null
  if (typeof repo === 'object' && repo.owner && repo.name) return repo
  const m = String(repo).trim().match(/^([^/\s]+)\/([^/\s]+)$/)
  return m ? { owner: m[1], name: m[2].replace(/\.git$/, '') } : null
}

export function createGitHubCodeHostConnector({ token = '', repo = null, fetchImpl = fetch, baseUrl = 'https://api.github.com', id = 'github', projectId = null } = {}) {
  const base = String(baseUrl || 'https://api.github.com').replace(/\/$/, '')
  const target = parseRepo(repo)

  async function api(path, { method = 'GET', accept = 'application/vnd.github+json' } = {}) {
    if (!token) throw new Error('GitHub connector needs a token')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20000)
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Accept: accept, Authorization: `Bearer ${token}`, 'User-Agent': 'calvin', 'X-GitHub-Api-Version': '2022-11-28' },
        signal: controller.signal,
      })
      if (!res.ok) {
        let detail = `GitHub HTTP ${res.status}`
        try {
          const err = await res.json()
          if (err?.message) detail = `GitHub HTTP ${res.status}: ${err.message}`
        } catch {
          /* ignore */
        }
        throw new Error(detail)
      }
      return res
    } finally {
      clearTimeout(timer)
    }
  }

  async function json(path) {
    const res = await api(path)
    return res.json()
  }

  function needRepo(args) {
    if (!token) throw new Error('GitHub connector needs a token')
    const r = parseRepo(args?.repo) || target
    if (!r) throw new Error('No GitHub repository is linked to this project')
    return r
  }

  const read = (name, description, handler) => defineTool({ name, kind: 'code_host', capability: 'read', description, handler })
  const readDiff = (name, description, handler) => defineTool({ name, kind: 'code_host', capability: 'read-diff', description, handler })

  const tools = [
    read('get_repo', 'Get the linked GitHub repository', async (args = {}) => {
      const r = needRepo(args)
      const data = await json(`/repos/${r.owner}/${r.name}`)
      return { fullName: data.full_name, defaultBranch: data.default_branch, private: data.private, description: data.description, htmlUrl: data.html_url }
    }),
    read('list_branches', 'List branches of the linked repository', async (args = {}) => {
      const r = needRepo(args)
      const data = await json(`/repos/${r.owner}/${r.name}/branches?per_page=20`)
      return (data || []).map((b) => ({ name: b.name, sha: b.commit?.sha || null }))
    }),
    read('list_pull_requests', 'List pull requests (state open/closed/all)', async (args = {}) => {
      const r = needRepo(args)
      const state = ['open', 'closed', 'all'].includes(args.state) ? args.state : 'open'
      const data = await json(`/repos/${r.owner}/${r.name}/pulls?state=${state}&per_page=20`)
      return (data || []).map((p) => ({ number: p.number, title: p.title, state: p.state, branch: p.head?.ref || null, url: p.html_url, updatedAt: p.updated_at }))
    }),
    read('get_pull_request', 'Get one pull request', async (args = {}) => {
      const r = needRepo(args)
      if (!Number.isInteger(Number(args.number))) throw new Error('pull request number is required')
      const p = await json(`/repos/${r.owner}/${r.name}/pulls/${Number(args.number)}`)
      return { number: p.number, title: p.title, state: p.state, body: p.body, branch: p.head?.ref, base: p.base?.ref, additions: p.additions, deletions: p.deletions, changedFiles: p.changed_files, url: p.html_url }
    }),
    read('list_commits', 'List recent commits (optionally on a branch)', async (args = {}) => {
      const r = needRepo(args)
      const q = new URLSearchParams({ per_page: '20' })
      if (args.branch) q.set('sha', String(args.branch))
      const data = await json(`/repos/${r.owner}/${r.name}/commits?${q.toString()}`)
      return (data || []).map((c) => ({ sha: c.sha, message: String(c.commit?.message || '').split('\n')[0], author: c.commit?.author?.name || null, date: c.commit?.author?.date || null }))
    }),
    readDiff('list_changed_files', 'List files changed by a pull request', async (args = {}) => {
      const r = needRepo(args)
      if (!Number.isInteger(Number(args.number))) throw new Error('pull request number is required')
      const data = await json(`/repos/${r.owner}/${r.name}/pulls/${Number(args.number)}/files?per_page=100`)
      return (data || []).map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions }))
    }),
    readDiff('get_diff_summary', 'Summarise what a pull request changed (files, additions, deletions)', async (args = {}) => {
      const r = needRepo(args)
      if (!Number.isInteger(Number(args.number))) throw new Error('pull request number is required')
      const p = await json(`/repos/${r.owner}/${r.name}/pulls/${Number(args.number)}`)
      const files = (await json(`/repos/${r.owner}/${r.name}/pulls/${Number(args.number)}/files?per_page=100`)) || []
      return {
        number: p.number,
        title: p.title,
        branch: p.head?.ref,
        additions: p.additions,
        deletions: p.deletions,
        changedFiles: p.changed_files,
        files: files.slice(0, 30).map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
      }
    }),
  ]

  const connector = defineConnector({
    id,
    kind: 'code_host',
    provider: 'github',
    capabilities: ['read', 'read-diff'],
    tools,
    callTool: (name, args) => {
      const tool = tools.find((t) => t.name === name)
      if (!tool) throw new Error(`"${name}" is not in the github code_host toolset`)
      return tool.handler(args)
    },
    status: () => ({ ok: Boolean(token && target), detail: token ? (target ? `GitHub ${target.owner}/${target.name}` : 'GitHub token set; no repo linked') : 'GitHub not connected', capabilities: ['read', 'read-diff'] }),
  })
  return Object.assign(connector, { projectId, repo: target })
}
