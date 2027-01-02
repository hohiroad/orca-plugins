import type { InboxNote, SnapshotLabels } from '../protocol.ts'
import { findOnlyPullRequest, refKey, type PullRequestRef } from './pull-request.ts'

export interface LabelGroup {
  github: string
  shown: string
}

export function parseLabelGroups(setting: string): LabelGroup[] {
  return setting.split('\n').flatMap((line) => {
    const at = line.lastIndexOf('=')
    const github = (at < 0 ? line : line.slice(0, at)).trim()
    const shown = at < 0 ? github : line.slice(at + 1).trim()
    return github && shown ? [{ github, shown }] : []
  })
}

const linked = new WeakMap<InboxNote, PullRequestRef | null>()

/** GitHub allows no longer names, and can answer nothing at all to a query that has one. */
const MAX_OWNER_LENGTH = 39
const MAX_REPO_LENGTH = 100

export function linkedPullRequest(note: InboxNote): PullRequestRef | null {
  let ref = linked.get(note)
  if (ref === undefined) {
    const asksForNoApproval = note.approval === 'content' || note.approval === 'none'
    ref = findOnlyPullRequest(asksForNoApproval ? { ...note, approval: undefined } : note)
    if (ref && (ref.owner.length > MAX_OWNER_LENGTH || ref.repo.length > MAX_REPO_LENGTH)) ref = null
    linked.set(note, ref)
  }
  return ref
}

export function labelNotes(
  notes: readonly InboxNote[],
  groups: readonly LabelGroup[],
  labelsOf: (key: string) => readonly string[] | undefined
): SnapshotLabels {
  const names = [...new Set(groups.map((g) => g.shown))]
  if (names.length === 0) return { names, byNote: {} }
  const byNote = new Map<string, string[]>()
  for (const note of notes) {
    const ref = linkedPullRequest(note)
    const onGitHub = new Set((ref && labelsOf(refKey(ref)))?.map((l) => l.toLowerCase()))
    const shown = names.filter((name) => groups.some((g) => g.shown === name && onGitHub.has(g.github.toLowerCase())))
    if (shown.length > 0) byNote.set(note.id, shown)
  }
  return { names, byNote: Object.fromEntries(byNote) }
}

export function labelsQuery(refs: readonly PullRequestRef[]): string {
  const asked = refs.map(
    (r, i) =>
      `p${i}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.repo)}) { pullRequest(number: ${r.number}) { labels(first: 50) { nodes { name } } } }`
  )
  return `query { ${asked.join(' ')} }`
}

export function readLabelsAnswer(answer: unknown, refs: readonly PullRequestRef[]): Map<string, string[]> {
  const data = (answer as { data?: Record<string, { pullRequest?: { labels?: { nodes: { name: string }[] } } | null } | null> | null } | null)?.data
  if (!data) throw new Error('GitHub did not return the labels')
  return new Map(
    refs.flatMap((ref, i) => {
      const labels = data[`p${i}`]?.pullRequest?.labels
      return labels ? [[refKey(ref), labels.nodes.map((n) => n.name)] as const] : []
    })
  )
}
