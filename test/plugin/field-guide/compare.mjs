// Compares a fresh Field Guide recording with the checked-in one (see record.mjs).
//
//   node test/plugin/field-guide/compare.mjs <dir with guide.json, hook.json, migrate.json, rollback.json>
//
// Field Guide stamps each record with the time and gives evidence, annotation, and retirement
// records random or time-derived IDs, so each file is compared after three rewrites:
// - a list of entries with such IDs (a record's trigger annotations) is sorted by its content, time
//   first, because Field Guide orders entries of the same time by their random IDs;
// - every ISO timestamp becomes its rank among the file's distinct timestamps, so recency order
//   still counts but the clock does not;
// - every evidence, annotation, and retirement ID becomes a number in order of first use, so the
//   references between records still count but the values do not.
// Store files recorded as text (migrate.json) are compared as the JSON they hold.
// Guidance IDs, fingerprints, texts, states, and hook output compare as recorded. For each file
// that differs it prints the first differing line, and then it exits 1.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const timestamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu
const generatedId = /\b(?:evidence|annotation|retirement):v1:[0-9a-f-]+/gu

const isGenerated = (value) => typeof value === 'string' && new RegExp(`^${generatedId.source}$`, 'u').test(value)
const withoutId = ({ id, ...rest }) => JSON.stringify(rest)

/** `value` with JSON text parsed and lists of generated-ID entries sorted by their content. */
const canonical = (value) => {
  if (typeof value === 'string' && value.startsWith('{')) {
    try { return canonical(JSON.parse(value)) } catch { return value }
  }
  if (Array.isArray(value)) {
    const items = value.map(canonical)
    const generated = items.length > 1 && items.every((item) => isGenerated(item?.id))
    return generated ? items.sort((left, right) => withoutId(left).localeCompare(withoutId(right))) : items
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonical(item)]))
  return value
}

/** A recording's text with times replaced by their order and generated IDs by their first use. */
export const comparable = (text) => {
  const ranks = new Map([...new Set(text.match(timestamp))].sort().map((time, index) => [time, `<time ${index}>`]))
  const ids = new Map()
  return text
    .replace(timestamp, (time) => ranks.get(time))
    .replace(generatedId, (id) => {
      if (!ids.has(id)) ids.set(id, `<id ${ids.size}>`)
      return ids.get(id)
    })
}

const [fresh] = process.argv.slice(2)
if (!fresh) throw new Error('usage: node test/plugin/field-guide/compare.mjs <dir>')
const here = fileURLToPath(new URL('.', import.meta.url))
let same = true
for (const name of ['guide.json', 'hook.json', 'migrate.json', 'rollback.json']) {
  const [checkedIn, recorded] = [here, fresh].map((dir) => comparable(JSON.stringify(canonical(JSON.parse(readFileSync(join(dir, name), 'utf8'))), null, 1)).split('\n'))
  const line = checkedIn.findIndex((text, index) => text !== recorded[index])
  if (line === -1 && checkedIn.length === recorded.length) {
    console.log(`${name}: same`)
    continue
  }
  same = false
  const at = line === -1 ? Math.min(checkedIn.length, recorded.length) : line
  console.log(`${name}: differs at line ${at + 1}\n  checked in: ${checkedIn[at] ?? '(end)'}\n  fresh:      ${recorded[at] ?? '(end)'}`)
}
process.exitCode = same ? 0 : 1
