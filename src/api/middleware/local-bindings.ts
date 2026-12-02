import type * as Fs from 'node:fs'
import type * as Sqlite from 'node:sqlite'

import type { MiddlewareHandler } from 'hono'

import type { AppEnv } from '@/api/lib'

/** Miniflare がローカルの D1（Durable Object）の SQLite ファイルを置くディレクトリ。 */
const D1_DIR = '.cloudflare/state/v3/d1/miniflare-D1DatabaseObject'

/**
 * `hono request ... src/api/index.ts`（Node 上で env なしに `app.request()`）のときだけ、
 * `.cloudflare/state` のローカル D1（実体は SQLite ファイル）を `node:sqlite` で直接開いて `c.env.DB` に入れる。
 * Workers ランタイム（本番 / `pnpm dev`）では何もしない。
 *
 * Miniflare（workerd）を起動すると 1 リクエストごとに 1 秒近くかかるので、ファイルを直接開く。
 */
export const localBindings: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (navigator.userAgent === 'Cloudflare-Workers') return next()

  // `hono request` はアプリを data: URL で import するため、cwd 起点の require で Node の組み込みモジュールを読む。
  // （`node:sqlite` は Workers にないので、静的に import するとビルドが通らない）
  const { createRequire } = await import('node:module')
  const process = await import('node:process')
  const cwd = process.cwd()
  const require = createRequire(`${cwd}/`)
  const { DatabaseSync }: typeof Sqlite = require('node:sqlite')
  const fs: typeof Fs = require('node:fs')

  const file = findD1File(DatabaseSync, fs, `${cwd}/${D1_DIR}`)

  const db = new DatabaseSync(file)
  try {
    c.env = { DB: toD1(db) }
    await next()
  } finally {
    db.close()
  }
}

/**
 * ローカルの D1 の SQLite ファイルを、データベースの中身から探す。
 * ディレクトリ内の `*.sqlite`（`metadata.sqlite` を除く）を読み取り専用で開き、
 * マイグレーション済み（`d1_migrations` テーブルがある）のものを選ぶ。
 */
const findD1File = (
  DatabaseSync: typeof Sqlite.DatabaseSync,
  { existsSync, readdirSync }: typeof Fs,
  dir: string,
) => {
  const candidates = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
        .map((name) => `${dir}/${name}`)
    : []
  const migrated = candidates.filter((file) => {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return (
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
          .get() !== undefined
      )
    } finally {
      db.close()
    }
  })
  const [file, ...rest] = migrated
  if (file === undefined) {
    throw new Error(
      `ローカルの D1 がありません。先に pnpm local:migrate を実行してください: ${dir}`,
    )
  }
  if (rest.length > 0) {
    throw new Error(`ローカルの D1 が複数あり、どれを使うか決められません: ${migrated.join(', ')}`)
  }
  return file
}

/**
 * `node:sqlite` のデータベースを、D1 の API のうち `@effect/sql-d1` が使う部分
 * （`prepare` / `bind` / `all` / `raw` / `run` / `first` / `batch`）だけ持つオブジェクトにする。
 */
const toD1 = (db: Sqlite.DatabaseSync): D1Database => {
  const statement = (sql: string, params: ReadonlyArray<unknown>) => {
    const values = params.map(toInput)
    const rows = (arrays: boolean) => {
      const prepared = db.prepare(sql)
      prepared.setReturnArrays(arrays)
      return prepared.all(...values)
    }
    const result = () => ({ results: rows(false), success: true, meta: {} })
    return {
      bind: (...next: unknown[]) => statement(sql, next),
      all: async () => result(),
      run: async () => result(),
      raw: async () => rows(true),
      first: async () => rows(false)[0] ?? null,
      result,
    }
  }
  // D1Database は戻り値が型引数で決まる（`all<T>()` など）ので、型アサーションなしでは実装できない。
  // ここだけ、使うメソッドに絞った実装を D1Database として渡す。
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return {
    prepare: (sql: string) => statement(sql, []),
    // D1 の batch は 1 つのトランザクションで実行される
    batch: async (statements: ReadonlyArray<ReturnType<typeof statement>>) => {
      db.exec('BEGIN')
      try {
        const results = statements.map((s) => s.result())
        db.exec('COMMIT')
        return results
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  } as unknown as D1Database
}

/** D1 と同じく boolean は 0 / 1 にする（`node:sqlite` は boolean を受け付けない）。 */
const toInput = (value: unknown): Sqlite.SQLInputValue => {
  if (typeof value === 'boolean') return Number(value)
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'string' ||
    value instanceof Uint8Array
  ) {
    return value
  }
  throw new TypeError(`D1 に渡せない型の値です: ${typeof value}`)
}
