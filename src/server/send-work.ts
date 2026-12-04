import type { LaunchRefusalReason } from '../shared/post-refusals.ts'
import { launchModelsOf, type Settings } from '../host/settings.ts'
import { isGithubRepo } from '../shared/github.ts'
import type { Harness } from '../shared/layout.ts'
import { linkState, T3Error, type T3Port, type T3Project } from './t3-port.ts'
import { isAllowlisted } from './writer.ts'

/** The harness each T3 provider instance runs (hub plan §2.1); T3 Code for one devchat does not know. */
export const harnessOf = (providerInstanceId: string): Harness =>
  providerInstanceId === 'claudeAgent' ? 'claude' : providerInstanceId === 'codex' ? 'codex' : 't3'

/** The harness a launch model runs in: its provider instance's, the part before the slash. */
export const modelHarness = (model: string) => harnessOf(model.slice(0, model.indexOf('/')))

/** A project Send work can start a thread in: its T3 ID, T3's title for it, and its repo as `<owner>/<name>`. */
export type LaunchProject = { projectId: string; title: string; repo: string }

/**
 * Why a Send work request is refused, in fixed words the route answers with (never T3's text):
 * - `machine`: not a machine of the host's map.
 * - `offline`, `link-expired`: T3 cannot reach the machine now (hub plan §3.5).
 * - `project`: the project is not in the machine's T3 project list now.
 * - `repo`: the project names no GitHub repo (its canonical key is not `github.com/<owner>/<name>`), or its owner is off the allowlist.
 * - `model`: not one of the host's launch models.
 * - `t3`: T3 did not list the links or the projects, or ran out of time.
 */
export type LaunchRefusal = LaunchRefusalReason

/**
 * A project's repo as the board names it, when it may appear on the board (§5): T3's
 * `repositoryIdentity` owner and name, as GitHub would name them, with the owner on the allowlist,
 * and its canonical key `github.com/<owner>/<name>`, so the same names on another host never pass.
 * The key is compared ignoring case: GitHub's names are, and T3's key can differ in case from them.
 */
export function eligibleRepo(project: T3Project, allowlist: readonly string[]) {
  const { canonicalKey, owner, name } = project.repository ?? {}
  if (canonicalKey === undefined || owner === undefined || name === undefined) return null
  const repo = `${owner}/${name}`
  const onGithub = canonicalKey.toLowerCase() === `github.com/${repo}`.toLowerCase()
  return onGithub && isGithubRepo(repo) && isAllowlisted(repo, allowlist) ? repo : null
}

type SendWorkOptions = {
  t3: Pick<T3Port, 'links' | 'projects'>
  settings: Pick<Settings, 'machines' | 'allowlist' | 'launchModels'>
  now?: () => Date
}

/**
 * What Send work can offer, and the server's check of a request (hub plan §3.4): the host's machine
 * map, each machine with whether T3 can reach it now (one links read, by H2b's rules); the projects
 * on one machine whose repo may appear on the board, read on demand and only from a reachable
 * machine; and the host's launch models. `check` makes the same reads for one request, so the route
 * starts nothing T3 does not list now. A lost connection, or any T3 failure, is `t3`.
 */
export function createSendWork({ t3, settings, now = () => new Date() }: SendWorkOptions) {
  const models = launchModelsOf(settings)

  /** Each machine of the map, in name order, with its state now; null when T3 did not list the links. */
  async function machines() {
    let read
    try {
      read = await t3.links()
    } catch (error) {
      if (error instanceof T3Error) return null
      throw error
    }
    const at = now()
    return {
      host: read.environmentId,
      machines: Object.entries(settings.machines).sort(([a], [b]) => a.localeCompare(b))
        .map(([name, env]) => ({ name, env, state: linkState({ env, host: read.environmentId, links: read.links, now: at }) })),
    }
  }

  /** Every project T3 lists on a reachable machine of the map, or why none can be read. */
  async function listed(machine: string): Promise<{ env: string; list: T3Project[] } | { refused: LaunchRefusal }> {
    if (!Object.hasOwn(settings.machines, machine)) return { refused: 'machine' }
    const known = await machines()
    const found = known?.machines.find(({ name }) => name === machine)
    if (!known || !found) return { refused: 't3' }
    if (found.state !== 'reachable') return { refused: found.state }
    try {
      // T3 takes no `environmentId` for its own machine ("Omit for this one").
      return { env: found.env, list: await t3.projects(found.env === known.host ? {} : { environmentId: found.env }) }
    } catch (error) {
      if (error instanceof T3Error) return { refused: 't3' }
      throw error
    }
  }

  /** The projects on a reachable machine whose repo may appear on the board, by repo, or why none can be read. */
  async function projects(machine: string): Promise<{ projects: LaunchProject[] } | { refused: LaunchRefusal }> {
    const read = await listed(machine)
    if ('refused' in read) return read
    const eligible = read.list.flatMap((project) => {
      const repo = eligibleRepo(project, settings.allowlist)
      return repo ? [{ projectId: project.projectId, title: project.title, repo }] : []
    })
    return { projects: eligible.sort((a, b) => a.repo.localeCompare(b.repo) || a.title.localeCompare(b.title)) }
  }

  return {
    models,
    machines,
    projects,
    /**
     * The server's check before the writer posts a launch root (hub plan §3.4.6): the model is one of
     * the host's, the machine is in the map and reachable, and the project is in that machine's list
     * now with an allowlisted repo. Answers the root's `env` and `repo`, or why not.
     */
    async check({ machine, project, model }: { machine: string; project: string; model: string }): Promise<{ env: string; repo: string } | { refused: LaunchRefusal }> {
      if (!models.includes(model)) return { refused: 'model' }
      const read = await listed(machine)
      if ('refused' in read) return read
      const found = read.list.find(({ projectId }) => projectId === project)
      if (!found) return { refused: 'project' }
      const repo = eligibleRepo(found, settings.allowlist)
      return repo ? { env: read.env, repo } : { refused: 'repo' }
    },
  }
}

export type SendWork = ReturnType<typeof createSendWork>
