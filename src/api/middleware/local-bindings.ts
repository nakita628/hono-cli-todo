import type { SQLInputValue } from 'node:sqlite'

import type { MiddlewareHandler } from 'hono'

import type { Env } from '@/api/lib'

/** Miniflare がローカルの D1 の SQLite ファイルを置くディレクトリ（cwd からの相対パス）。 */
const D1_FILES = '.cloudflare/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite'

/**
 * `hono request ... src/api/index.ts`（Node 上で env なしに `app.request()`）のときだけ、
 * ローカルの D1（実体は SQLite ファイル）を `node:sqlite` で直接開いて `c.env.DB` に入れる。
 * Workers ランタイム（本番 / `pnpm dev`）では何もしない。
 *
 * Miniflare（workerd）を起動すると 1 リクエストごとに 1 秒近くかかるので、ファイルを直接開く。
 */
export const localBindings: MiddlewareHandler<Env> = async (c, next) => {
  if (navigator.userAgent === 'Cloudflare-Workers') return next()

  const { globSync } = await import('node:fs')
  const { DatabaseSync } = await import('node:sqlite')

  // ファイル名は Miniflare が決めたハッシュなので、マイグレーション済み（`d1_migrations` がある）のものを探す
  const file = globSync(D1_FILES).find((file) => {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'd1_migrations'").get()
    } finally {
      db.close()
    }
  })
  if (!file)
    throw new Error('ローカルの D1 がありません。先に pnpm local:migrate を実行してください')

  const db = new DatabaseSync(file)
  // D1 の API のうち、`@effect/sql-d1` が呼ぶ `prepare(sql).bind(...values).all()` / `.raw()` だけを実装する
  const d1 = {
    prepare: (sql: string) => ({
      bind: (...values: SQLInputValue[]) => ({
        all: async () => ({ results: db.prepare(sql).all(...values), success: true, meta: {} }),
        raw: async () => {
          const statement = db.prepare(sql)
          statement.setReturnArrays(true)
          return statement.all(...values)
        },
      }),
    }),
  }
  try {
    // 使うメソッドに絞った実装なので、ここだけ D1Database として渡す
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    c.env = { DB: d1 as unknown as D1Database }
    await next()
  } finally {
    db.close()
  }
}
