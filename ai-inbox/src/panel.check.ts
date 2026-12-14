import { defineCheck } from 'orca/testing'
import { STORAGE_KEY_NOTES } from './protocol.ts'

const NOW = 1764400000000

export default defineCheck({
  empty: {
    settings: {
      httpEnabled: false,
      localInboxFile: '',
      stateSnapshotFile: '',
      sshTargets: '',
      discoverPairedEnvironments: false
    },
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  },
  populated: {
    settings: {
      httpEnabled: false,
      localInboxFile: '',
      stateSnapshotFile: '',
      sshTargets: '',
      discoverPairedEnvironments: false
    },
    storage: {
      [STORAGE_KEY_NOTES]: [
        {
          id: 'note-1',
          title: 'DB migration review needed',
          body: 'Added NOT NULL column to `users`. Please confirm default value before applying.',
          level: 'blocker',
          source: 'ssh',
          hostId: 'ssh:dev-box',
          hostLabel: 'ssh:dev-box',
          workspaceId: 'repo-1::/home/dev/work/api',
          workspaceName: 'api-refactor',
          branch: 'feat/db-migration',
          filePath: 'db/schema.sql',
          agent: 'claude',
          tags: ['db', 'review'],
          pinned: true,
          read: false,
          archived: false,
          createdAt: NOW - 180000,
          updatedAt: NOW - 180000
        },
        {
          id: 'note-2',
          dedupeKey: 'e2e-approval',
          title: 'Codex: Approval / input required',
          body: 'Waiting for permission to run `pnpm test:e2e`.',
          level: 'warn',
          source: 'agent-event',
          hostId: 'runtime:gpu-srv',
          hostLabel: 'runtime:gpu-srv',
          workspaceId: 'repo-2::/srv/dashboard',
          workspaceName: 'dashboard-v2',
          terminalId: 'term_42',
          agent: 'codex',
          tags: ['blocked'],
          pinned: false,
          read: false,
          archived: false,
          createdAt: NOW - 480000,
          updatedAt: NOW - 60000,
          replies: [
            {
              id: 'reply-1',
              from: 'user',
              at: NOW - 60000,
              text: 'Approved, run the e2e suite.',
              terminalId: 'term_42',
              target: 'dashboard-v2 · term_42 · gpu-srv',
              by: 'desk'
            },
            {
              id: 'reply-2',
              from: 'ai',
              at: NOW - 30000,
              text: 'e2e passed. Ran:\n```sh\npnpm test:e2e --project chromium\n```',
              by: 'codex'
            }
          ]
        }
      ]
    },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'repo-1::/home/dev/work/api',
            kind: 'worktree',
            name: 'api-refactor',
            path: '/home/dev/work/api',
            branch: 'feat/db-migration',
            hostId: 'ssh:dev-box'
          },
          {
            id: 'repo-2::/srv/dashboard',
            kind: 'worktree',
            name: 'dashboard-v2',
            path: '/srv/dashboard',
            branch: 'main',
            hostId: 'runtime:gpu-srv'
          }
        ],
        truncated: false
      }
    }
  }
})
