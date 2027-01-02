import { MAX_AI_REPLY_LENGTH, MAX_TITLE_LENGTH, type InboxNote, type PullRequestTarget } from '../protocol.ts'

export interface PullRequestRef {
  owner: string
  repo: string
  number: number
}

const OTHER_SITE_LINK = /https?:\/\/(?!(?:www\.)?github\.com\/)(?:(?![,;|]|https?:\/\/github)[\w\-.~:/?#@!$&*+=%]|(?<=[=/])https?:\/\/)+/gi
const PULL_REQUEST_LINK = /(?<![\w.\-/@])(?:https?:\/\/)?(?:www\.)?github\.com\/([a-z\d][a-z\d-]*)\/([\w.-]+)\/pull\/(\d{1,9})(?![\d…])/gi
/** GitHub notices a push a few seconds after it, when the note may already have been sent. */
const PUSH_NOTICE_MS = 60_000

type SenderTexts = Pick<InboxNote, 'title' | 'body' | 'replies'>

function textsOf(note: SenderTexts): string[] {
  // A title taken from the body's first line can end in the middle of a link.
  const texts = note.title && note.body.startsWith(note.title) ? [note.body] : [note.title, note.body]
  texts.push(...(note.replies ?? []).filter((r) => r.from === 'ai').map((r) => r.text))
  return texts
}

export function findOnlyPullRequest(note: SenderTexts & Pick<InboxNote, 'approval'>): PullRequestRef | null {
  if (note.approval === 'content' || note.approval === 'none') return null
  const mayHaveLostLinks = [note.title.length >= MAX_TITLE_LENGTH && note.title, ...textsOf(note).filter((t) => t.length >= MAX_AI_REPLY_LENGTH)].some((t) => t && t.endsWith('…'))
  if (mayHaveLostLinks && note.approval !== 'pr') return null
  return findLinkedPullRequest(note)
}

export function findLinkedPullRequest(note: SenderTexts): PullRequestRef | null {
  const found = new Map<string, PullRequestRef>()
  for (const match of textsOf(note).join('\n').replace(OTHER_SITE_LINK, ' ').matchAll(PULL_REQUEST_LINK)) {
    const ref = { owner: match[1], repo: match[2], number: Number(match[3]) }
    found.set(refKey(ref), ref)
  }
  return found.size === 1 ? [...found.values()][0] : null
}

/** GitHub does not tell upper from lower case in these names. */
export function refKey(ref: PullRequestRef): string {
  return pullRequestLabel(ref).toLowerCase()
}

export function pullRequestLabel(ref: PullRequestRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`
}

/** Never later than when it reached this machine, so a sender's fast clock does not cover later commits. */
export function senderLastSaidAt(note: InboxNote): number {
  if (note.saidAt !== undefined) return note.saidAt
  const answers = (note.replies ?? []).filter((r) => r.from === 'ai').map((r) => r.at)
  return Math.max(note.createdAt, ...answers)
}

export const PULL_REQUEST_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id title state viewerDidAuthor headRefOid
      viewerLatestReview { state commit { oid } }
      commits(last: 1) { nodes { commit { oid committedDate checkSuites(first: 20) { nodes { createdAt } } } } }
    }
  }
}`

export const APPROVE_MUTATION = `mutation($id: ID!, $head: GitObjectID!) {
  addPullRequestReview(input: { pullRequestId: $id, commitOID: $head, event: APPROVE }) { pullRequestReview { state } }
}`

interface PullRequestAnswer {
  data?: {
    viewer?: { login?: string }
    repository?: {
      pullRequest?: {
        id: string
        title: string
        state: string
        viewerDidAuthor: boolean
        headRefOid: string
        viewerLatestReview: { state: string; commit: { oid: string } | null } | null
        commits: { nodes: { commit: { oid: string; committedDate: string; checkSuites: { nodes: { createdAt: string }[] } | null } }[] }
      } | null
    } | null
  }
}

export function judgePullRequest(answer: unknown, ref: PullRequestRef, saidAt: number): { target: PullRequestTarget; id?: string } {
  const label = pullRequestLabel(ref)
  const data = (answer as PullRequestAnswer | null)?.data
  const pr = data?.repository?.pullRequest
  const unavailable = (message: string) => ({ target: { state: 'unavailable' as const, message } })
  if (!pr) return unavailable(`GitHub did not return ${label}`)
  if (pr.state !== 'OPEN') return unavailable(`${label} is ${pr.state.toLowerCase()}`)
  if (pr.viewerDidAuthor) return unavailable(`${label} is your own, and GitHub does not let you approve it`)

  const about = { label, title: pr.title, head: pr.headRefOid, login: data?.viewer?.login ?? 'you' }
  if (pr.viewerLatestReview?.state === 'APPROVED' && pr.viewerLatestReview.commit?.oid === pr.headRefOid) {
    return { target: { state: 'approved', ...about } }
  }
  const commit = pr.commits.nodes[0]?.commit
  if (!commit || commit.oid !== pr.headRefOid) return unavailable(`GitHub did not say when ${label} last changed`)
  // A commit can be pushed long after it was made; its first check suite dates the push.
  const suites = (commit.checkSuites?.nodes ?? []).map((s) => Date.parse(s.createdAt))
  const pushedAt = suites.length > 0 ? Math.min(...suites) - PUSH_NOTICE_MS : 0
  const changedAt = Math.max(Date.parse(commit.committedDate), pushedAt)
  if (!(changedAt <= saidAt)) return { target: { state: 'stale', ...about } }
  return { target: { state: 'ready', ...about }, id: pr.id }
}
