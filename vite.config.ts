import type { IncomingMessage } from 'node:http'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/** Environment variables the Worker reads (see server/order.ts). */
const SERVER_ENV_PREFIXES = ['RESEND_', 'ORDER_']

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

/**
 * Runs the Cloudflare Worker (worker/index.ts) for /api/* inside `npm run dev`, so the application
 * form works locally without Wrangler. Variables come from .env.local; without RESEND_API_KEY the
 * email is only printed in the terminal. In production Cloudflare runs the Worker itself.
 */
function workerApi(): Plugin {
  return {
    name: 'worker-api-dev',
    apply: 'serve',
    configureServer(server) {
      const loaded = loadEnv(server.config.mode, process.cwd(), '')
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(loaded)) {
        if (SERVER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
          env[key] = value
        }
      }
      if (!env.RESEND_API_KEY) {
        env.ORDER_DRY_RUN = '1'
      }
      const workerFile = fileURLToPath(new URL('./worker/index.ts', import.meta.url))

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
        if (!url.pathname.startsWith('/api/')) {
          return next()
        }

        try {
          const headers = new Headers()
          for (const [key, value] of Object.entries(req.headers)) {
            if (value !== undefined) {
              headers.set(key, Array.isArray(value) ? value.join(', ') : value)
            }
          }
          const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
          const request = new Request(url, {
            method: req.method,
            headers,
            body: hasBody ? new Uint8Array(await readBody(req)) : undefined,
          })

          const module = await server.ssrLoadModule(workerFile)
          const response: Response = await module.default.fetch(request, env)

          res.statusCode = response.status
          response.headers.forEach((value, key) => res.setHeader(key, value))
          res.end(Buffer.from(await response.arrayBuffer()))
        } catch (error) {
          server.ssrFixStacktrace(error as Error)
          next(error)
        }
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), workerApi()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@components': fileURLToPath(new URL('./src/components', import.meta.url)),
      '@config': fileURLToPath(new URL('./src/config', import.meta.url)),
      '@constants': fileURLToPath(new URL('./src/constants', import.meta.url)),
      '@pages': fileURLToPath(new URL('./src/pages', import.meta.url)),
      '@styles': fileURLToPath(new URL('./src/styles', import.meta.url)),
      '@assets': fileURLToPath(new URL('./src/assets', import.meta.url)),
    },
  },
})
