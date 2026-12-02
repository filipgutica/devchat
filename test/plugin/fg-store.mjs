// Synthetic Field Guide stores and bundle records for the migration tests (R3.4).
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// A synthetic Field Guide store (S): memory.md with Field Guide's marker, and annotations.json.
// Each record is `{scope, identity?, subject, text, status?, explicit?, created?, triggers?, confirmed?}`.
export const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const normalized = (text) => text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.!?]+$/u, '')
export const storeFingerprintOf = ({ scope, identity, subject, text }) => `fingerprint:v1:${sha256(JSON.stringify([1, scope === 'shared' ? 'shared' : `project:${identity}`, subject, normalized(text)]))}`
export const idOf = (record) => storeFingerprintOf(record).replace('fingerprint', 'guidance')
let entries = 0
const entryId = () => `annotation:v1:${String(entries += 1).padStart(64, '0')}`
export const writeStore = (dir, records) => {
  mkdirSync(dir, { recursive: true })
  const guidance = records.map(({ scope = 'shared', identity, subject = 'testing', text, status = 'active', explicit = false, created = '2026-11-01' }) => ({
    id: idOf({ scope, identity, subject, text }),
    fingerprint: storeFingerprintOf({ scope, identity, subject, text }),
    scope: scope === 'shared' ? { kind: 'shared' } : { kind: 'project', repositoryIdentity: identity },
    subjectKey: subject,
    learning: text,
    status,
    confidence: 'high',
    examples: [],
    evidenceIds: [],
    independentEvidenceCount: 0,
    transitions: [{ from: null, to: status, reason: 'captured', source: explicit ? 'user' : 'observation', at: `${created}T10:00:00.000Z` }],
    createdAt: `${created}T10:00:00.000Z`,
    updatedAt: `${created}T10:00:00.000Z`,
  }))
  const memory = { schemaVersion: 1, revision: 1, guidance, evidence: [] }
  writeFileSync(join(dir, 'memory.md'), `# Field Guide\n\n<!-- field-guide-memory-json:v1 -->\n\`\`\`json\n${JSON.stringify(memory, null, 2)}\n\`\`\`\n`)
  const annotated = records.map((record, index) => [guidance[index].fingerprint, {
    confirmations: record.confirmed ? [{ id: entryId(), at: '2026-11-01T10:00:00.000Z', seen: [] }] : [],
    triggers: (record.triggers ?? []).map((trigger) => ({ id: entryId(), trigger, at: '2026-11-01T10:00:00.000Z' })),
    acknowledged: [],
    revocations: [],
  }])
  writeFileSync(join(dir, 'annotations.json'), JSON.stringify({ schemaVersion: 1, records: Object.fromEntries(annotated) }))
  return dir
}

/** A shared record of the store. */
export const shared = (text, extra = {}) => ({ scope: 'shared', subject: 'pr-review', text, ...extra })
/** A project record of the store, for a github.com repo. */
export const tools = (identity, text, extra = {}) => ({ scope: 'project', identity: `remote:github.com/${identity}`, subject: 'release-notes', text, ...extra })

/** A record as a bundle holds it. */
export const bundleRecord = ({ id, scope = 'shared', repo, subject = 'pr-review', text, state = 'active', origin = 'inferred', created = '2026-11-01', triggers = [] }) => ({
  id, fingerprint: id.replace('guidance', 'fingerprint'), scope, subject, text, state, origin, created, triggers, ...(repo ? { repo } : {}),
})
export const fid = (n) => `guidance:v1:${String(n).padStart(64, '0')}`
