import type { Context } from '@earendil-works/chord/context'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import type { ConversationDocToken, ConversationId, Tx } from '@earendil-works/pi-durable'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { realpath } from 'node:fs/promises'
import { exec } from '../../lib/exec.ts'
import { contains, git, slowGitTimeoutMs } from '../../lib/git.ts'
import { needsRestart as restartNeeded } from '../../lib/layers.ts'
import type { ExtensionHost } from '../../server/extensions.ts'
import { SubmissionFailed, SubmissionLanded } from './api.ts'
import { failure, resolvePushUrl, resolveRemoteCredential } from './lander.ts'
import type { PendingPr, WorkspaceIndex } from './types.ts'

export const PR_TICK = 5 * 60_000

type Host = Pick<
  ExtensionHost,
  'harness' | 'notice' | 'emit' | 'ultimateRoot' | 'extensions' | 'metadata'
>

type GhPrState = {
  state: string
  mergeCommit: { oid: string } | null
  isDraft: boolean
  mergeable: string
}

export function createPrWatch(options: {
  host: Host
  doc: ConversationDocToken<WorkspaceIndex>
  serializeSourceWrites: <T>(source: string, operation: () => Promise<T>) => Promise<T>
  working: (tx: Tx, id: ConversationId) => Promise<boolean>
  conclude: (tx: Tx, id: ConversationId) => Promise<void>
  release: (ids: ConversationId[], context: Context) => Promise<unknown>
}) {
  const { host, doc, serializeSourceWrites, working, conclude, release } = options
  const index = () => host.harness().snapshot(doc, ROOT_CONVERSATION_ID, context)

  const ghView = async (pending: PendingPr): Promise<GhPrState> => {
    const signal = AbortSignal.timeout(slowGitTimeoutMs)
    const token = await resolveRemoteCredential(pending.source, pending.remote, signal)
    const { stdout } = await exec(
      'gh',
      ['pr', 'view', String(pending.number), '--json', 'state,mergeCommit,isDraft,mergeable'],
      {
        cwd: pending.source,
        signal,
        timeout: slowGitTimeoutMs,
        maxBuffer: 1024 * 1024,
        ...(token ? { env: { ...process.env, GH_TOKEN: token } } : {}),
      },
    )
    return JSON.parse(stdout) as GhPrState
  }

  async function onMerged(pending: PendingPr, state: GhPrState) {
    const signal = AbortSignal.timeout(slowGitTimeoutMs)
    const pushUrl = await resolvePushUrl(pending.source, signal, pending.remote)
    await git(
      { cwd: pending.source, timeout: slowGitTimeoutMs },
      'fetch',
      '-q',
      pushUrl,
      pending.base,
    )
    const fetchedTip = await git(pending.source, 'rev-parse', 'FETCH_HEAD')
    const mergeCommit = state.mergeCommit?.oid
    if (mergeCommit && !(await contains(pending.source, mergeCommit, fetchedTip))) return
    const mergedSha = mergeCommit ?? fetchedTip

    const snapshot = (await index())!
    if (snapshot.queue.some((item) => item.conversationId === pending.conversationId)) return
    if (!snapshot.results[pending.submission]) {
      host.notice(
        `PR #${pending.number} watcher: the landing record for submission ${pending.submission} is gone; re-submit the branch to resume watching`,
      )
      return
    }
    const treeMatches =
      (await git(pending.source, 'rev-parse', `${mergedSha}^{tree}`)) ===
      (await git(pending.source, 'rev-parse', `${pending.tip}^{tree}`))
    const treeDivergence = treeMatches ? undefined : 'the landed tree was never tested here'

    const moved = await serializeSourceWrites(pending.source, async () => {
      const current = await git(pending.source, 'rev-parse', `refs/heads/${pending.base}`)
      if (current === mergedSha) return 'already' as const
      if (await contains(pending.source, current, mergedSha)) {
        const checkoutHoldingTarget = (await git(pending.source, 'worktree', 'list', '--porcelain'))
          .split('\n\n')
          .map((record) => record.split('\n'))
          .find((record) => record.includes(`branch refs/heads/${pending.base}`))?.[0]
          .slice('worktree '.length)
        if (checkoutHoldingTarget)
          await git(
            { cwd: checkoutHoldingTarget, timeout: slowGitTimeoutMs },
            'merge',
            '-q',
            '--ff-only',
            mergedSha,
          )
        else
          await git(
            { cwd: pending.source, timeout: slowGitTimeoutMs },
            'update-ref',
            `refs/heads/${pending.base}`,
            mergedSha,
            current,
          )
        return 'advanced' as const
      }
      if (await contains(pending.source, mergedSha, current)) return 'ahead' as const
      return 'diverged' as const
    })
    const localCommits = moved === 'diverged'
    const advanced = moved !== 'diverged'
    const mergedDivergence = localCommits
      ? `the clone has local commits on ${pending.base}; pull it yourself`
      : treeDivergence

    const concluded = await host.harness().commit(async (tx) => {
      const draft = await tx.doc(doc, ROOT_CONVERSATION_ID)
      const saved = draft.pendingPrs[String(pending.conversationId)]
      if (!saved || saved.submission !== pending.submission) return false
      if (draft.queue.some((item) => item.conversationId === pending.conversationId)) return false
      const result = draft.results[pending.submission]
      if (result === undefined) {
        host.notice(
          `PR #${pending.number} watcher: the landing record for submission ${pending.submission} is gone; re-submit the branch to resume watching`,
        )
        return false
      }
      delete draft.pendingPrs[String(pending.conversationId)]
      const subject = result.subject ?? {}
      result.sha = mergedSha
      result.mergedAt = Date.now()
      if (mergedDivergence) result.divergence = mergedDivergence
      if (!advanced) return false
      const needsRestart =
        (await realpath(pending.source)) === (await realpath(host.ultimateRoot)) &&
        restartNeeded(result.paths ?? [])
      const restartsItself =
        needsRestart &&
        !process.env.ULTIMATE_INSTANCE_OWNER &&
        host.extensions().some((extension) => extension.name === 'update' && extension.enabled)
      if (needsRestart) result.needsRestart = true
      if (restartsItself) result.restartsItself = true
      draft.items[String(pending.conversationId)].landed = mergedSha
      let concludedInThisCommit = false
      if (await working(tx, pending.conversationId))
        draft.items[String(pending.conversationId)].landedOpen = { submission: pending.submission }
      else
        try {
          await conclude(tx, pending.conversationId)
          concludedInThisCommit = true
        } catch (error) {
          host.notice(
            `Not concluding #${pending.conversationId} after its pull request merged: ${String(error)}`,
          )
        }
      const commits = (result.commits ?? []).map((commit) => {
        const space = commit.indexOf(' ')
        return { sha: commit.slice(0, space), subject: commit.slice(space + 1) }
      })
      await host.emit(tx, SubmissionLanded, {
        submission: pending.submission,
        conversationId: pending.conversationId,
        at: result.at,
        sha: mergedSha,
        base: result.base!,
        target: pending.base,
        lander: result.lander,
        divergence: mergedDivergence ?? result.divergence,
        title: subject.title ?? (await tx.doc(host.metadata, pending.conversationId)).title ?? '',
        ...(subject.summary ? { summary: subject.summary } : {}),
        ...(subject.feature ? { feature: subject.feature } : {}),
        commits: commits.slice(0, 10),
        commitCount: commits.length,
        paths: (result.paths ?? []).slice(0, 8),
      })
      return concludedInThisCommit
    }, context)
    if (concluded)
      await release([pending.conversationId], context).catch((error: unknown) => {
        host.notice(
          `Releasing #${pending.conversationId} after its pull request merged failed: ${String(error)}`,
        )
      })
  }

  async function onClosed(pending: PendingPr) {
    await host.harness().commit(async (tx) => {
      const draft = await tx.doc(doc, ROOT_CONVERSATION_ID)
      const saved = draft.pendingPrs[String(pending.conversationId)]
      if (!saved || saved.submission !== pending.submission) return
      delete draft.pendingPrs[String(pending.conversationId)]
      const result = draft.results[pending.submission]
      if (result !== undefined) {
        result.outcome = 'failed'
        result.reason = 'the pull request was closed without merging'
      }
      await host.emit(tx, SubmissionFailed, {
        submission: pending.submission,
        conversationId: pending.conversationId,
        target: pending.base,
        reason: 'the pull request was closed without merging',
      })
    }, context)
  }

  async function reconcilePr(pending: PendingPr): Promise<void> {
    let state: GhPrState
    try {
      state = await ghView(pending)
    } catch (error) {
      const message = `PR #${pending.number} watcher: ${failure(error)}`
      if (pending.notice !== message) {
        host.notice(message)
        await host.harness().commit(async (tx) => {
          const saved = (await tx.doc(doc, ROOT_CONVERSATION_ID)).pendingPrs[
            String(pending.conversationId)
          ]
          if (saved) saved.notice = message
        }, context)
      }
      return
    }
    if (state.state === 'MERGED') return await onMerged(pending, state)
    if (state.state === 'CLOSED') return await onClosed(pending)
  }

  async function reconcileConversation(id: ConversationId): Promise<void> {
    const snapshot = (await index())!
    const pending = snapshot.pendingPrs[String(id)]
    if (pending) await reconcilePr(pending)
  }

  async function tick(): Promise<void> {
    const snapshot = (await index())!
    const pending = Object.values(snapshot.pendingPrs)
    if (!pending.length) return
    await Promise.all(pending.map((record) => reconcilePr(record)))
  }

  return { reconcilePr, reconcileConversation, tick }
}
