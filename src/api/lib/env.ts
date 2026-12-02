/**
 * Hono の Env。`c.env` は Worker のバインディング（`cloudflare.config.ts` から生成される `Cloudflare.Env`）。
 *
 * app（`OpenAPIHono<Env>`）、ミドルウェア、ハンドラ（`RouteHandler<typeof route, Env>`）で共有する。
 */
export type Env = { Bindings: Cloudflare.Env }
