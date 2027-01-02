import { createLobbyServer } from './server.ts'

/**
 * Standalone lobby entrypoint.
 *
 *   MCL_LOBBY_HOST  bind address (default 127.0.0.1; put a TLS reverse proxy in
 *                   front for public deployments — see services/lobby/README.md)
 *   MCL_LOBBY_PORT  TCP port (default 8787)
 *
 * Run with Node 22.18+/24 (`node services/lobby/src/main.ts`); no npm deps.
 */
const host = process.env.MCL_LOBBY_HOST ?? '127.0.0.1'
const portRaw = process.env.MCL_LOBBY_PORT ?? '8787'
const port = Number.parseInt(portRaw, 10)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`invalid MCL_LOBBY_PORT: ${portRaw}`)
  process.exit(2)
}

const lobby = createLobbyServer({
  host,
  port,
  log: {
    info: (message, fields) => console.log(`[lobby] ${message}`, fields ? JSON.stringify(fields) : ''),
    warn: (message, fields) => console.warn(`[lobby] ${message}`, fields ? JSON.stringify(fields) : ''),
  },
})

const address = await lobby.listen()
console.log(`[lobby] listening on ${address.url} (bind ${address.host}:${address.port})`)

let closing = false
async function shutdown(): Promise<void> {
  if (closing) return
  closing = true
  await lobby.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
