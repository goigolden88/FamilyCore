/**
 * Подставной GitHub для тестов ядра: Git Data API по HTTP, с настоящим
 * правилом — коммит на старом родителе ветку не сдвигает.
 */

import { blobSha } from '../core/github.ts'

/** Типов node в проекте нет. */
declare const setImmediate: (run: () => void) => void

export function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

export const steps = async (count: number) => {
  for (let i = 0; i < count; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** `next` — случайность задержек; `arrived` — что случилось, пока запрос был в пути. */
export function github(next: () => number, arrived: (path: string, method: string) => Promise<void> = async () => {}) {
  const blobs = new Map<string, string>()
  const trees = new Map<string, Record<string, string>>([['t0', {}]])
  const commits = new Map<string, { tree: string; parent: string | null }>([['c0', { tree: 't0', parent: null }]])
  let head = 'c0'
  let refused = 0

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  async function answer(path: string, method: string, body: Record<string, unknown>): Promise<Response> {
    const last = path.split('/').at(-1)?.split('?')[0] ?? ''
    if (path.includes('/git/ref/')) return json({ object: { sha: head } })
    if (path.includes('/git/blobs/')) {
      const bytes = new TextEncoder().encode(blobs.get(last) ?? '')
      return json({ encoding: 'base64', content: btoa(String.fromCharCode(...bytes)) })
    }
    if (path.includes('/git/trees') && method === 'GET') {
      const files = trees.get(commits.get(last)?.tree ?? '') ?? {}
      return json({ tree: Object.entries(files).map(([name, sha]) => ({ path: name, sha, type: 'blob' })) })
    }
    if (path.includes('/git/trees')) {
      const files = { ...trees.get(commits.get(body.base_tree as string)?.tree ?? '') }
      for (const file of body.tree as { path: string; content: string }[]) {
        const sha = await blobSha(file.content)
        blobs.set(sha, file.content)
        files[file.path] = sha
      }
      trees.set(`t${trees.size}`, files)
      return json({ sha: `t${trees.size - 1}` })
    }
    if (path.includes('/git/commits')) {
      commits.set(`c${commits.size}`, { tree: body.tree as string, parent: (body.parents as string[])[0] ?? null })
      return json({ sha: `c${commits.size - 1}` })
    }
    // Сдвиг ветки: только вперёд от нынешней головы.
    if (commits.get(body.sha as string)?.parent !== head) {
      refused += 1
      return json({ message: 'Update is not a fast forward' }, 422)
    }
    head = body.sha as string
    return json({})
  }

  const fetch = (async (url: string, init: RequestInit = {}) => {
    await steps(Math.floor(next() * 6))
    await arrived(url, init.method ?? 'GET')
    const reply = await answer(url, init.method ?? 'GET', init.body ? JSON.parse(init.body as string) : {})
    await steps(Math.floor(next() * 6))
    return reply
  }) as unknown as typeof globalThis.fetch

  return {
    fetch,
    refused: () => refused,
    /** Сколько коммитов в ветке, вместе с самым первым. */
    commits: () => {
      let count = 0
      for (let at: string | null = head; at !== null; at = commits.get(at)?.parent ?? null) count += 1
      return count
    },
    paths: () => Object.keys(trees.get(commits.get(head)?.tree ?? '') ?? {}).sort(),
    file: (path: string) => blobs.get(trees.get(commits.get(head)?.tree ?? '')?.[path] ?? '') ?? '',
    text: () => {
      const files = trees.get(commits.get(head)?.tree ?? '') ?? {}
      return Object.values(files)
        .map((sha) => blobs.get(sha))
        .join('\n')
    },
  }
}
