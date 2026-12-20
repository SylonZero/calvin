/**
 * Learned rituals — markdown ritual files Calvin wrote itself, stored in
 * userData (never the repo). The store only reads/writes files; validation
 * (the curated-toolset check) happens before a file is written.
 *
 * Previous versions are kept under <dir>/versions/<id>.<timestamp>.md.bak so
 * an "improve ritual X" never loses the earlier definition.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadRitualsFromDir } from './rituals.mjs'

export function learnedRitualsDir({ env = process.env, settingsFile = null } = {}) {
  if (env.CALVIN_LEARNED_RITUALS_DIR) return env.CALVIN_LEARNED_RITUALS_DIR
  if (settingsFile) return path.join(path.dirname(settingsFile), 'learned-rituals')
  if (env.CALVIN_USER_DATA) return path.join(env.CALVIN_USER_DATA, 'learned-rituals')
  return path.join(os.homedir(), '.calvin', 'learned-rituals')
}

export function createLearnedRitualStore({ dir, now = () => new Date().toISOString() } = {}) {
  if (!dir) throw new Error('learned ritual store needs a directory')
  return {
    dir,
    /** Learned rituals from the directory, each marked `learned: true`. */
    list() {
      return loadRitualsFromDir(dir).map((r) => ({ ...r, learned: true }))
    },
    /** Raw markdown for a ritual id, or null. */
    read(id) {
      const safe = String(id || '').replace(/[^a-z0-9_-]/gi, '')
      if (!safe) return null
      const file = path.join(dir, `${safe}.md`)
      try {
        return fs.readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    /**
     * Write a learned ritual. When a file with the same id exists, its previous
     * contents are copied into versions/ first (never overwritten in place).
     */
    save({ id, markdown }) {
      const safe = String(id || '').replace(/[^a-z0-9_-]/gi, '')
      if (!safe) throw new Error('learned ritual needs an id')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${safe}.md`)
      let versionPath = null
      if (fs.existsSync(file)) {
        const previous = fs.readFileSync(file, 'utf8')
        const versionsDir = path.join(dir, 'versions')
        fs.mkdirSync(versionsDir, { recursive: true })
        const stamp = now().replace(/[:.]/g, '-')
        versionPath = path.join(versionsDir, `${safe}.${stamp}.md.bak`)
        fs.writeFileSync(versionPath, previous, 'utf8')
      }
      fs.writeFileSync(file, String(markdown || ''), 'utf8')
      return { path: file, versionPath }
    },
    versions(id) {
      const safe = String(id || '').replace(/[^a-z0-9_-]/gi, '')
      const versionsDir = path.join(dir, 'versions')
      try {
        return fs
          .readdirSync(versionsDir)
          .filter((n) => n.startsWith(`${safe}.`) && n.endsWith('.md.bak'))
          .sort()
          .map((n) => path.join(versionsDir, n))
      } catch {
        return []
      }
    },
  }
}
