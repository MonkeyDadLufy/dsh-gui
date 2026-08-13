/**
 * DeepSeek Harness Windows GUI — Electron main process.
 *
 * Spawns the bundled dsh web server (Windows node.exe + the deployed runtime
 * closure) as a child process, waits for its readiness URL line, and shows the
 * DeepSeek Harness web UI in a native window. When the window closes, the
 * child server is terminated.
 */
const { app, BrowserWindow, dialog, Menu, shell } = require('electron')
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const http = require('node:http')
const path = require('node:path')
const fs = require('node:fs')

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** The runtime closure root: deployed node_modules + CLI entry (lib/bin.js). */
function runtimeRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'runtime')
  }
  // Development: use the staged runtime next to this project.
  return path.join(__dirname, 'runtime')
}

/** The bundled Windows node.exe. */
function nodeExe() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'node', 'node.exe')
  }
  return path.join(__dirname, 'node', 'node.exe')
}

// ---------------------------------------------------------------------------
// Child server lifecycle
// ---------------------------------------------------------------------------

let serverProcess = null
let currentPort = null

/**
 * Wait for a TCP listener on 127.0.0.1:port, then resolve.
 * Polls quickly; the dsh boot is usually under a few seconds.
 */
function waitForPort(port, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const probe = () => {
      const socket = createServer()
      socket.once('error', () => {
        // Port not yet open — keep waiting.
        if (Date.now() > deadline) reject(new Error(`timed out waiting for port ${port}`))
        else setTimeout(probe, 200)
      })
      socket.once('listening', () => {
        socket.close(() => resolve())
      })
      socket.listen(port, '127.0.0.1')
    }
    probe()
  })
}

/** Extract the URL from a `dsh web: http://host:port` readiness line. */
function parseUrlLine(line) {
  const match = /dsh web:\s+(https?:\/\/[^\s]+)/.exec(line)
  return match ? match[1] : null
}

/** Start the dsh web server child process. Resolves once the server listens. */
function startServer() {
  const exe = nodeExe()
  const runtime = runtimeRoot()
  const entry = path.join(runtime, 'lib', 'bin.js')
  if (!fs.existsSync(exe)) {
    throw new Error(`bundled node.exe missing at ${exe}`)
  }
  if (!fs.existsSync(entry)) {
    throw new Error(`dsh CLI entry missing at ${entry}`)
  }

  // --port 0 asks the OS to assign a free port; the readiness line then names it.
  // NODE_COMPILE_CACHE persists V8's compiled-module cache in the user profile,
  // so subsequent launches skip re-parsing/re-compiling the ~30k runtime
  // modules — the single biggest Windows cold-start cost (Defender scans every
  // file; a warm cache removes most of that work too).
  const compileCacheDir = path.join(app.getPath('userData'), 'node-compile-cache')
  try { fs.mkdirSync(compileCacheDir, { recursive: true }) } catch { /* non-fatal */ }
  const child = spawn(exe, [entry, 'web', '--port', '0'], {
    cwd: runtime,
    env: {
      ...process.env,
      // Keep dsh's data in the user's home even when launched from Program Files.
      DSH_HOME: process.env.DSH_HOME || undefined,
      NODE_COMPILE_CACHE: compileCacheDir,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProcess = child

  let stdoutBuf = ''
  let urlResolve
  const urlPromise = new Promise((resolve) => { urlResolve = resolve })

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString()
    const lines = stdoutBuf.split('\n')
    stdoutBuf = lines.pop() // keep the partial tail
    for (const line of lines) {
      const url = parseUrlLine(line)
      if (url) urlResolve(url)
    }
    // Also print server output to the GUI console for diagnostics.
    console.log(`[dsh] ${chunk.toString().trimEnd()}`)
  })
  child.stderr.on('data', (chunk) => {
    console.error(`[dsh] ${chunk.toString().trimEnd()}`)
  })

  child.on('error', (err) => {
    console.error('[dsh] failed to start:', err)
    urlResolve(null)
  })
  child.on('exit', (code, signal) => {
    console.log(`[dsh] server exited (code=${code}, signal=${signal})`)
    serverProcess = null
    urlResolve(null)
    if (!app.isQuitting) {
      dialog
        .showMessageBox({
          type: 'error',
          title: 'DeepSeek Harness',
          message: 'The dsh server exited unexpectedly.',
          detail: `exit code: ${code}\nsignal: ${signal}\n\nSee the developer console for details.`,
        })
        .then(() => app.quit())
    }
  })

  return urlPromise
}

function stopServer() {
  if (serverProcess) {
    serverProcess.kill()
    serverProcess = null
  }
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

/** Inline startup splash: shown while the dsh server boots, then replaced. */
const SPLASH_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{height:100%;margin:0;background:#0f1115;color:#e6e6e6;
    font-family:system-ui,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center}
  .wrap{text-align:center}.logo{font-size:34px;font-weight:600;letter-spacing:.5px;
    color:#4d7cfe;margin-bottom:14px}.msg{font-size:14px;color:#9aa4b2}
  .bar{width:220px;height:3px;border-radius:2px;background:#232a35;margin:18px auto 0;overflow:hidden}
  .bar i{display:block;height:100%;width:40%;border-radius:2px;background:#4d7cfe;
    animation:slide 1.1s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(260%)}}
</style></head><body><div class="wrap">
  <div class="logo">DeepSeek Harness</div>
  <div class="msg">正在启动…</div>
  <div class="bar"><i></i></div>
</div></body></html>`

function createWindow(url) {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: 'DeepSeek Harness',
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // Show the window immediately with a splash; load the real UI once the
  // server is ready (url is non-null then).
  win.once('ready-to-show', () => win.show())
  if (url === null) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(SPLASH_HTML))
  } else {
    win.loadURL(url)
  }

  // Open target=_blank / window.open links in the system browser.
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
      shell.openExternal(targetUrl)
    }
    return { action: 'deny' }
  })

  win.on('closed', () => {
    app.quit()
  })

  return win
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

app.isQuitting = false

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)

  // Open the window at once with a splash; the dsh server boots in parallel.
  const win = createWindow(null)

  try {
    const url = await startServer()
    if (!url) {
      throw new Error('dsh server did not report a readiness URL; see the developer console for the server log.')
    }
    currentPort = new URL(url).port
    console.log(`[gui] server ready at ${url}`)
    win.loadURL(url)
  } catch (err) {
    console.error('[gui] failed to start:', err)
    dialog.showErrorBox(
      'DeepSeek Harness — failed to start',
      String(err && err.message ? err.message : err),
    )
    app.exit(1)
  }
})

app.on('before-quit', () => {
  app.isQuitting = true
  stopServer()
})

app.on('window-all-closed', () => {
  app.quit()
})
