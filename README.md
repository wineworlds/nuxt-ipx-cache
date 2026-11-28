# @wineworlds/nuxt-ipx-cache

[![npm version](https://img.shields.io/npm/v/@wineworlds/nuxt-ipx-cache.svg)](https://npmjs.com/package/@wineworlds/nuxt-ipx-cache)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Disk cache with load limits in front of the [IPX](https://github.com/unjs/ipx) handler of [`@nuxt/image`](https://image.nuxt.com).

Out of the box, the IPX provider of `@nuxt/image` re-fetches the source image and runs `sharp` on **every** request. A traffic spike (newsletter, campaign, crawler) can saturate memory and the libuv thread pool and take down the whole Node process. This module wraps the original handler and adds:

- **Disk cache.** Responses are stored as files and replayed with the same bytes and headers, including `ETag` and `304 Not Modified`.
- **Single-flight.** Concurrent requests for the same image URL trigger one computation and share the result.
- **Load limits.** A FIFO semaphore limits concurrent computations. A full queue returns `503` with `Retry-After`, and a computation that takes too long returns `504`.
- **Negative cache.** `404`/`403` responses are kept in memory for 60 s, so broken links don't occupy slots.
- **Scheduled cleanup.** A Nitro scheduled task removes entries that have not been read for a while. It is safe to run under `node-cluster`.
- **Debug header.** `x-ipx-cache: HIT | MISS | SHARED`.

Parsing, format selection, storage (`fs`/`http`), `domains`, `alias` and response headers stay with `@nuxt/image`'s own handler. The module only stores and replays what that handler answered.

## Requirements

| | Supported |
|---|---|
| Nuxt | `^4.4` (Nitro 2, `nitropack`) |
| `@nuxt/image` | `>=2.0.0 <2.2.0` (IPX 3) |
| Runtime | Node.js server presets (`node-server`, `node-cluster`) with the `ipx` provider |

`@nuxt/image` 2.2+ ships IPX 4, and Nuxt 5 uses Nitro 3. Neither is supported yet.

## When is the module active?

The cache is active **only** when all of the following are true:

- The build targets a Node.js server preset. It is not `nuxt generate` or another static build.
- `@nuxt/image` registered its IPX handler (provider `ipx`, which is the default on Node presets).
- `ipxFileCache.enabled` is `true`, which is the default.

Otherwise the module is a **no-op** and logs the reason at build time, for example `Cache inactive: static build (nuxt generate / ipxStatic)`. This covers `nuxt generate` / `ipxStatic`, edge/serverless presets, other providers (Cloudinary, imgix, …), and a custom server handler of your own on the IPX route.

The module is also inactive under `nuxi dev` unless you set `dev: true`.

## Setup

```bash
npx nuxi module add @wineworlds/nuxt-ipx-cache
```

or manually:

```bash
pnpm add @wineworlds/nuxt-ipx-cache
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@nuxt/image', '@wineworlds/nuxt-ipx-cache'],
})
```

Module order does not matter. Request an image and check the `x-ipx-cache` header: the first request shows `MISS`, the second `HIT`.

## Options

```ts
export default defineNuxtConfig({
  ipxFileCache: {
    enabled: true,
    dir: '.cache/ipx',
    concurrency: 2,
    maxQueue: 200,
    queueTimeout: 20, // seconds
    totalTimeout: 15, // seconds
    dev: false,
    cleanup: {
      schedule: '0 * * * *', // hourly
      maxAgeDays: 14,
      tmpMaxAgeMinutes: 60,
    },
  },
})
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Turn the cache on or off at build time. |
| `dir` | `'.cache/ipx'` | Cache directory, relative to the **working directory of the server process**, or absolute. Keep it outside `.output` so it survives deploys. |
| `concurrency` | `2` | Concurrent IPX computations per process (at least 1). |
| `maxQueue` | `200` | Waiting computations per process before `503`. |
| `queueTimeout` | `20` | Seconds to wait for a free slot before `503`. |
| `totalTimeout` | `15` | Seconds per computation (fetch + sharp) before `504`. |
| `dev` | `false` | Also cache under `nuxi dev`. |
| `cleanup` | see above | Scheduled cleanup, or `false` to disable it. |

### Runtime overrides

The values are copied to `runtimeConfig.ipxFileCache` and can be overridden with environment variables:

```bash
NUXT_IPX_FILE_CACHE_ENABLED=false   # bypass: the original @nuxt/image handler answers directly
NUXT_IPX_FILE_CACHE_DIR=/var/cache/ipx
NUXT_IPX_FILE_CACHE_CONCURRENCY=4
NUXT_IPX_FILE_CACHE_CLEANUP_MAX_AGE_DAYS=30
NUXT_IPX_FILE_CACHE_CLEANUP=false   # the scheduled task still runs, but does nothing
```

`NUXT_IPX_FILE_CACHE_ENABLED` can only turn the cache **off** at runtime. If the build had `enabled: false`, the handler is not wrapped at all.

## How it works

1. In the Nuxt hook `nitro:build:before`, the module replaces the `@nuxt/image` handler entry for `<ipx.baseURL>/**` with its own handler. The original handler stays importable through an alias. The prerenderer keeps the original handler.
2. A **HIT** reads `<hash>.json` (status and headers) and `<hash>.bin` (body). The key is a sha256 of the request path, so the URL can't escape the cache directory.
3. On a **MISS**, the request waits for a semaphore slot. The original handler then runs on a detached copy of the request without conditional headers, so the full image can be stored and shared with all waiting requests, even after a `504`.
4. Only `200` responses with an `image/*` content type and **no `Vary` header** are written to disk. Writes are atomic (temp file + `rename`).

### Formats with `f_auto`

With `format=auto`, IPX picks the format from the `Accept` header and sets `Vary: Accept`. These responses are **deduplicated** (the single-flight key includes `Accept`) but **not stored on disk**. To get cache hits, use fixed formats, for example `format="webp"` or `<NuxtPicture>` with explicit formats.

### Cleanup

The task `ipx-file-cache:prune` runs on `cleanup.schedule` through Nitro's `scheduledTasks`. The module enables `experimental.tasks` for you. Each run removes:

- entries not **read** for `maxAgeDays`. A cache hit refreshes the file mtime at most once per day, because `atime` is unreliable on many mounts.
- `*.tmp` leftovers older than `tmpMaxAgeMinutes`.
- empty sub-directories.

Only files the cache itself writes (`ab/cd/<sha256>.bin|.json` and their `*.tmp` files) are considered. Other files are left alone, even if `dir` points at a shared folder by mistake.

Under `node-cluster`, every worker starts its own scheduler. A lock file (`.prune.lock`) in the cache directory ensures that normally only one worker cleans up. Stale locks are taken over after one hour. In the rare case that two runs overlap, nothing breaks, because the cleanup tolerates being run twice.

To trigger the task manually in development (requires `dev: true`), open `/_nitro/tasks/ipx-file-cache:prune`.

To clear the whole cache, delete the directory, for example `rm -rf .cache/ipx`. There is deliberately **no** public purge header or endpoint, because one would make denial-of-service easy.

### Multiple processes

Single-flight, the semaphore and the `404` memory exist **per process**. With `node-cluster`, two workers may compute the same image at the same time. Before computing, each worker checks the disk again, and the atomic writes keep concurrent writers safe. `concurrency` and `maxQueue` apply per worker.

## Deployment notes

- **Keep the cache out of your deploy sync.** If you deploy with `rsync --delete`, protect the cache directory, or every deploy starts with a cold cache:

  ```bash
  rsync -a --delete --filter='P /.cache/' --filter='- /.cache/' ./ user@host:/app/
  ```

- **Tune `concurrency` to the machine.** The defaults are conservative for shared hosting. `sharp`/libvips runs in the libuv thread pool (default 4 threads, shared with `fs` and DNS) and uses several threads per image. On dedicated machines, try `concurrency` ≈ CPU cores / 2 and consider raising `UV_THREADPOOL_SIZE`.
- **Images without a version in the URL** stay cached until the cleanup removes them, for example files from a CMS that are replaced under the same name. Prefer URLs with a version or timestamp (`?ts=…`), or clear the cache after replacing files.
- **Warm-up (optional).** After a deploy, request your most important pages (for example from the sitemap) to fill the cache.

## Recommended `@nuxt/image` settings

These are not enforced by the module, but they work well with it:

```ts
export default defineNuxtConfig({
  image: {
    ipx: {
      // fail fast on slow or redirecting origins
      fetchOptions: { timeout: 5000, retry: 0, redirect: 'error' },
      // protect sharp from huge source images
      sharpOptions: { limitInputPixels: 50_000_000 },
      maxAge: 31536000,
    },
  },
})
```

The `fetchOptions.timeout` of ofetch only applies until the response headers arrive. A slow body can occupy a slot longer, and `totalTimeout` answers the client with `504` while the slot stays busy until the work ends.

Watch your `sizes` and `densities`. Every breakpoint and density is a separate image variant to compute and cache. For example, an unprefixed `sizes="100vw"` can produce extra, tiny variants.

## Comparison

**Nitro route cache (`routeRules: { '/_ipx/**': { cache: … } }`).** Nitro 2 serializes cached handler responses as JSON, so binary image bodies come back as `{ type: 'Buffer', data: [...] }` (see [nuxt/image#795](https://github.com/nuxt/image/issues/795)). It also offers no single-flight or load limits.

**[`nuxt-ipx-cache`](https://github.com/manot40/nuxt-ipx-cache).** That module requires IPX 4 / Nuxt 4.6+. It does not deduplicate concurrent requests or limit load. It ignores `Accept` for `f_auto`, cleans up only on read, exposes a public purge header, and patches `res.write`/`res.end`. This module uses a different config key (`ipxFileCache`), so both names can coexist during a migration.

## Development

<details>
<summary>Local development</summary>

```bash
pnpm install
pnpm dev:prepare   # stub build + types
pnpm dev           # playground with dev: true
pnpm dev:build     # production build of the playground
pnpm lint
pnpm test          # unit tests + e2e tests (real Nuxt builds)
pnpm test:types
```

Releases are made locally:

```bash
npm run release    # lint, test, build, changelogen --release, npm publish, git push --follow-tags
```

</details>

## License

[MIT](./LICENSE) © Kubilay Melnikov, wineworlds
