// @ts-nocheck

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import net from 'net'
import crypto from 'crypto'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'

import * as tar from 'tar'

import { app, shell, Notification, net as electronNet } from 'electron'
import { execFileSync, spawn, execFile } from 'child_process'
import { ManagedService, waitForReady } from '../process/managedService'
import { spawnPty } from '../process/nativePty'

import log from 'electron-log'
log.transports.file.resolvePathFn = () => getLogFilePath('main')

const serverLogger = log.create({ logId: 'server' })
serverLogger.transports.file.resolvePath = () => getLogFilePath('server')

// ─── Paths ──────────────────────────────────────────────

export const getLogFilePath = (name: string = 'main'): string => {
  const logDir = path.join(getUserDataPath(), 'logs')
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true })
  }
  return path.join(logDir, `${name}.log`)
}

export const getAppPath = (): string => {
  let appPath = app.getAppPath()
  if (app.isPackaged) {
    appPath = path.dirname(appPath)
  }
  return path.normalize(appPath)
}

export const getUserHomePath = (): string => {
  return path.normalize(app.getPath('home'))
}

export const getUserDataPath = (): string => {
  const userDataDir = app.getPath('userData')
  if (!fs.existsSync(userDataDir)) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true })
    } catch (error) {
      log.error(error)
    }
  }
  return path.normalize(userDataDir)
}

/**
 * Root directory for heavyweight data (Python, models, llama.cpp).
 * Reads `installDir` from config.json synchronously so it's available
 * before any async init. Falls back to `getUserDataPath()`.
 */
export const getInstallDir = (): string => {
  const configPath = path.join(getUserDataPath(), 'config.json')
  let customDir = ''
  try {
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      customDir = data.installDir || ''
    }
  } catch {}
  const installDir = customDir || getUserDataPath()
  if (!fs.existsSync(installDir)) {
    try {
      fs.mkdirSync(installDir, { recursive: true })
    } catch (error) {
      log.error(error)
    }
  }
  return path.normalize(installDir)
}

export const getOpenWebUIDataPath = (): string => {
  // Check config for custom data directory
  const configPath = path.join(getUserDataPath(), 'config.json')
  let customDir = ''
  try {
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      customDir = data.dataDir || ''
    }
  } catch {}
  const openWebUIDataDir = customDir || path.join(getInstallDir(), 'data')
  if (!fs.existsSync(openWebUIDataDir)) {
    try {
      fs.mkdirSync(openWebUIDataDir, { recursive: true })
    } catch (error) {
      log.error(error)
    }
  }
  return path.normalize(openWebUIDataDir)
}

export const openUrl = (url: string) => {
  try {
    if (typeof url !== 'string' || !['http:', 'https:', 'mailto:'].includes(new URL(url).protocol)) return
  } catch {
    return
  }
  log.info('Opening URL in browser:', url)
  if (url.startsWith('http://0.0.0.0')) {
    url = url.replace('http://0.0.0.0', 'http://localhost')
  }
  shell.openExternal(url)
}

export const getSystemInfo = () => {
  return {
    platform: os.platform(),
    architecture: os.arch()
  }
}

export const getSecretKey = (keyPath?: string, key?: string): string => {
  keyPath = keyPath || path.join(getOpenWebUIDataPath(), '.key')
  if (fs.existsSync(keyPath)) {
    return fs.readFileSync(keyPath, 'utf-8')
  }
  key = key || crypto.randomBytes(64).toString('hex')
  fs.writeFileSync(keyPath, key)
  return key
}

// ─── Port Utils ─────────────────────────────────────────

const portInUse = async (port: number, host: string): Promise<boolean> => {
  return new Promise((resolve, reject) => {
    // Probe the bind address; connecting to 0.0.0.0 fails on Windows even for occupied ports.
    const server = net.createServer((socket) => socket.destroy())
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(true)
      else reject(error)
    })
    server.listen({ port, host, exclusive: true }, () => {
      server.close((error) => {
        if (error) reject(error)
        else resolve(false)
      })
    })
  })
}

export const findAvailablePort = async (
  preferred: number,
  host: string,
  signal: AbortSignal
): Promise<number> => {
  if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535) {
    throw new RangeError('Server port must be an integer between 1 and 65535')
  }
  for (let port = preferred; port <= Math.min(preferred + 100, 65535); port++) {
    signal.throwIfAborted()
    const occupied = await portInUse(port, host)
    signal.throwIfAborted()
    if (!occupied) return port
  }
  throw new Error('No available ports found')
}

// ─── Python Download & Install ──────────────────────────

const getPlatformString = () => {
  const platformMap = {
    darwin: 'apple-darwin',
    win32: 'pc-windows-msvc',
    linux: 'unknown-linux-gnu'
  }
  return platformMap[os.platform()] || 'unknown-linux-gnu'
}

const getArchString = () => {
  const archMap = {
    x64: 'x86_64',
    arm64: 'aarch64',
    ia32: 'i686'
  }
  return archMap[os.arch()] || 'x86_64'
}

const generateDownloadUrl = () => {
  const baseUrl = 'https://github.com/astral-sh/python-build-standalone/releases/download'
  const releaseDate = '20260310'
  const pythonVersion = '3.12.13'
  const archString = getArchString()
  const platformString = getPlatformString()
  const filename = `cpython-${pythonVersion}+${releaseDate}-${archString}-${platformString}-install_only.tar.gz`
  return `${baseUrl}/${releaseDate}/${filename}`
}

export const verifyFileChecksum = async (filename: string, sha256: string): Promise<void> => {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error('Missing or invalid SHA-256 checksum')
  }
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk)
  if (hash.digest('hex') !== sha256.toLowerCase()) throw new Error('Download checksum mismatch')
}

export const downloadFileWithProgress = async (
  url, downloadPath, onProgress, signal: AbortSignal | undefined, sha256: string,
  headers?: Record<string, string>
) => {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error('Missing or invalid SHA-256 checksum')
  }
  const temporaryPath = `${downloadPath}.${crypto.randomUUID()}.tmp`
  try {
    const response = await fetch(url, { signal, headers })
    if (!response?.ok || !response.body) {
      throw new Error(`HTTP error! status: ${response?.status}`)
    }
    const totalSize = parseInt(response.headers.get('content-length'), 10)
    let downloadedSize = 0
    const hash = crypto.createHash('sha256')
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk)
        downloadedSize += chunk.length
        try {
          onProgress?.(totalSize ? downloadedSize / totalSize * 100 : 0, downloadedSize, totalSize || 0)
          callback(null, chunk)
        } catch (error) {
          callback(error)
        }
      }
    })
    await pipeline(Readable.fromWeb(response.body), progress, fs.createWriteStream(temporaryPath, { flags: 'wx' }), { signal })
    if (hash.digest('hex') !== sha256.toLowerCase()) throw new Error('Download checksum mismatch')
    signal?.throwIfAborted()
    fs.renameSync(temporaryPath, downloadPath)
    log.info('File downloaded successfully:', downloadPath)
    return downloadPath
  } catch (error) {
    try {
      fs.rmSync(temporaryPath, { force: true })
    } catch {}
    log.error('Download failed:', error)
    throw error
  }
}

export const getPythonDownloadPath = (): string => {
  return path.join(getUserDataPath(), 'python.tar.gz')
}

export const getPythonInstallationDir = (): string => {
  const pythonDir = path.join(getInstallDir(), 'python')
  if (!fs.existsSync(pythonDir)) {
    try {
      fs.mkdirSync(pythonDir, { recursive: true })
    } catch (error) {
      log.error(error)
    }
  }
  return path.normalize(pythonDir)
}

const pythonChecksums: Record<string, string> = {
  'aarch64-apple-darwin': '58038f6643b0c51385aa8af1549d2f6d9598c7a48383b9c74fc65481b2b5e6d5',
  'aarch64-pc-windows-msvc': '23a9d18ad7d62e8470f6dfbf3e3ddc8c6a343ec8a07bad0197689f96f024a98f',
  'aarch64-unknown-linux-gnu': '872bb2d9959bbcba411af08fa57423d586b779c21c7de70890f99e1c59036efc',
  'x86_64-apple-darwin': '09d7bfb7e2684d746e2d44bd800becfd07c4c672de907340d279409a8bca2d8b',
  'x86_64-pc-windows-msvc': 'b9f9d17a11944c13a3a2798c8b48ec861b2f10710dc345094f567beed4271427',
  'x86_64-unknown-linux-gnu': 'eddc8bf40c7fca5032acd5de4b89e748e17b16cf61918320a0506c7e450a8df3'
}

const downloadPython = async (onProgress = null, signal?: AbortSignal) => {
  const url = generateDownloadUrl()
  const downloadPath = getPythonDownloadPath()
  const checksum = pythonChecksums[`${getArchString()}-${getPlatformString()}`]

  log.info(`Detected system: ${os.platform()} ${os.arch()}`)
  log.info(`Download path: ${downloadPath}`)
  log.info(`URL: ${url}`)

  if (fs.existsSync(downloadPath)) {
    try {
      await verifyFileChecksum(downloadPath, checksum)
      return downloadPath
    } catch {
      fs.unlinkSync(downloadPath)
    }
  }

  try {
    const result = await downloadFileWithProgress(url, downloadPath, onProgress, signal, checksum)
    log.info(`Python downloaded successfully to: ${result}`)
    return result
  } catch (error) {
    log.error(`Download failed: ${error?.message}`)
    throw error
  }
}

const checkInternet = async () => {
  try {
    await fetch('https://api.openwebui.com', { method: 'GET' })
    return true
  } catch {
    return false
  }
}

export const installPython = async (installationDir?: string, onStatus?: (status: string) => void, signal?: AbortSignal): Promise<boolean> => {
  const pythonDownloadPath = getPythonDownloadPath()
  if (!fs.existsSync(pythonDownloadPath)) {
    if (!(await checkInternet())) {
      throw new Error(
        'An active internet connection is required. Please connect to the internet and try again.'
      )
    }
  }
  let lastReportedPct = -1
  await downloadPython((progress, downloaded, total) => {
    const pct = Math.floor(progress)
    if (pct === lastReportedPct) return
    lastReportedPct = pct
    const mb = (downloaded / 1024 / 1024).toFixed(1)
    const totalMb = (total / 1024 / 1024).toFixed(1)
    log.info(`Downloading Python: ${pct}% (${mb}/${totalMb} MB)`)
    onStatus?.(`Downloading Python… ${pct}% (${mb}/${totalMb} MB)`)
  }, signal)
  if (!fs.existsSync(pythonDownloadPath)) {
    log.error('Python download not found')
    return false
  }

  installationDir = installationDir || getPythonInstallationDir()
  log.info(installationDir, pythonDownloadPath)

  try {
    signal?.throwIfAborted()
    onStatus?.('Extracting Python…')
    const installBase = getInstallDir()
    await tar.x({ cwd: installBase, file: pythonDownloadPath })
  } catch (error) {
    log.error(error)
    // Remove possibly-corrupted download so next retry re-downloads
    try { fs.unlinkSync(pythonDownloadPath) } catch {}
    throw new Error(
      'Failed to extract Python. The download may be corrupted. Please try again.'
    )
  }

  if (!isPythonInstalled(installationDir)) {
    log.error('Python installation failed or not found')
    throw new Error(
      'Python was not found after installation. Try restarting the app or freeing disk space.'
    )
  }

  try {
    onStatus?.('Installing uv package manager…')
    const pythonPath = getPythonPath(installationDir)
    await new Promise<void>((resolve, reject) => {
      execFile(
        pythonPath,
        ['-m', 'pip', 'install', 'uv'],
        {
          encoding: 'utf-8',
          env: pythonEnv()
        },
        (error) => {
          if (error) reject(error)
          else resolve()
        }
      )
    })
    log.info('Successfully installed uv package')
    return true
  } catch (error) {
    log.error('Failed to install uv:', error)
    throw new Error(
      `Failed to install the uv package manager: ${error?.message || 'unknown error'}`
    )
  }
}

export const getPythonExecutablePath = (envPath: string) => {
  if (process.platform === 'win32') {
    return path.normalize(path.join(envPath, 'python.exe'))
  }
  return path.normalize(path.join(envPath, 'bin', 'python'))
}

export const getPythonPath = (installationDir?: string) => {
  return path.normalize(getPythonExecutablePath(installationDir || getPythonInstallationDir()))
}

/**
 * Build a process environment suitable for running the bundled Python.
 *
 * On Windows the standalone Python distribution ships its own OpenSSL DLLs
 * (`libssl-3-x64.dll`, `libcrypto-3-x64.dll`) next to `python.exe`.  If a
 * different OpenSSL installation (Git for Windows, Anaconda, Strawberry Perl,
 * etc.) appears earlier on the system `PATH`, Python picks up those mismatched
 * DLLs at load-time, which causes the fatal error:
 *
 *     OPENSSL_Uplink(..., 08): no OPENSSL_Applink
 *
 * To prevent this we prepend the Python installation directory to `PATH` so
 * Windows finds the correct DLLs first.  On non-Windows platforms this is a
 * harmless no-op.
 *
 * Any additional env overrides (e.g. `configEnvVars`) can be spread after
 * calling this helper.
 */
export const getProcessEnv = (extra: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries({ ...process.env, ...extra }).filter(([key, value]) =>
    value !== undefined && !/^(LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|DYLD_FORCE_FLAT_NAMESPACE|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|ELECTRON_NO_ASAR|PYTHONINSPECT|PYTHONSTARTUP|PYTHONHOME)$/i.test(key)
  ))

const pythonEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const base = getProcessEnv(extra)

  if (process.platform === 'win32') {
    // python.exe lives at the root of the installation directory on Windows
    const pythonDir = getPythonInstallationDir()
    const currentPath = base['PATH'] || base['Path'] || ''
    base['PATH'] = `${pythonDir};${currentPath}`
    base['PYTHONIOENCODING'] = 'utf-8'
  }

  // Flatpak runtime's OpenSSL config loads a pkcs11 engine that segfaults pyarrow
  if (process.env.FLATPAK_ID && !base['OPENSSL_CONF']) {
    base['OPENSSL_CONF'] = '/dev/null'
  }

  return base
}

export const isPythonInstalled = (installationDir?: string) => {
  const pythonPath = getPythonPath(installationDir)
  if (!fs.existsSync(pythonPath)) {
    return false
  }
  try {
    const pythonVersion = execFileSync(pythonPath, ['--version'], {
      encoding: 'utf-8',
      env: pythonEnv()
    })
    log.info('Installed Python Version:', pythonVersion.trim())
    return true
  } catch {
    return false
  }
}

export const isUvInstalled = (installationDir?: string) => {
  const pythonPath = getPythonPath(installationDir)
  try {
    const result = execFileSync(pythonPath, ['-m', 'uv', '--version'], {
      encoding: 'utf-8',
      env: pythonEnv()
    })
    log.info('Installed uv Version:', result.trim())
    return true
  } catch {
    return false
  }
}

export const uninstallPython = (installationDir?: string): boolean => {
  installationDir = installationDir || getPythonInstallationDir()
  if (!fs.existsSync(installationDir)) {
    log.error('Python installation not found')
    return false
  }
  try {
    fs.rmSync(installationDir, { recursive: true, force: true })
    log.info('Python installation removed:', installationDir)
  } catch (error) {
    log.error('Failed to remove Python installation', error)
    return false
  }
  try {
    const pythonDownloadPath = getPythonDownloadPath()
    fs.rmSync(pythonDownloadPath, { recursive: true })
  } catch (error) {
    log.error('Failed to remove Python download', error)
    return false
  }
  return true
}

// ─── Package Management ─────────────────────────────────

let packageInstall: Promise<boolean> | undefined
const getIncompleteInstallPath = () => path.join(getPythonInstallationDir(), '.install-incomplete')

export const installPackage = (packageName: string, version?: string, onStatus?: (status: string) => void, signal?: AbortSignal): Promise<boolean> => {
  if (packageInstall) return Promise.reject(new Error('A package installation is already in progress'))
  if (webuiService.info.pid !== null) return Promise.reject(new Error('Stop Open WebUI before updating packages'))
  const marker = getIncompleteInstallPath()
  const repair = fs.existsSync(marker)
  packageInstall = new Promise<boolean>((resolve, reject) => {
    signal?.throwIfAborted()
    if (!isPythonInstalled()) {
      return reject(new Error('Python is not installed. Please reinstall the app or run setup again.'))
    }
    // uv can remove packages before failing; retain this across crashes until a repair succeeds.
    fs.writeFileSync(marker, '')
    const pythonPath = getPythonPath()
    const commandProcess = spawn(
      pythonPath,
      [
        '-m',
        'uv',
        'pip',
        'install',
        ...(repair ? ['--reinstall'] : []),
        ...(version ? [`${packageName}==${version}`] : [packageName, '-U'])
      ],
      {
        env: pythonEnv(), signal, windowsHide: true
      }
    )

    let lastLine = ''
    commandProcess.stdout?.on('data', (data) => {
      const line = data.toString().trim()
      log.info(line)
      if (line) {
        lastLine = line
        onStatus?.(line)
      }
    })
    commandProcess.stderr?.on('data', (data) => {
      const line = data.toString().trim()
      log.info(line)
      if (line) {
        lastLine = line
        onStatus?.(line)
      }
    })
    commandProcess.on('close', (code) => {
      log.info(`Package install exited with code ${code}`)
      if (signal?.aborted) {
        reject(signal.reason)
      } else if (code === 0) {
        resolve(true)
      } else {
        reject(new Error(
          lastLine || `Package installation failed (exit code ${code}). Please check your internet connection and try again.`
        ))
      }
    })
    commandProcess.on('error', (error) => {
      log.error(`Package install error: ${error.message}`)
      lastLine = `Failed to run package installer: ${error.message}`
    })
  }).then(() => {
    signal?.throwIfAborted()
    if (packageName === 'open-webui') {
      execFileSync(getPythonPath(), ['-c', 'import open_webui, pydantic_core, uvicorn._subprocess'], {
        env: pythonEnv(), timeout: 30000, windowsHide: true
      })
    }
    fs.unlinkSync(marker)
    return true
  }).finally(() => { packageInstall = undefined })
  return packageInstall
}

export const installPackages = async (
  packages: string[],
  version?: string
): Promise<boolean> => {
  for (const pkg of packages) {
    const ok = await installPackage(pkg, version)
    if (!ok) return false
  }
  return true
}

export const isPackageInstalled = (packageName: string): boolean => {
  const pythonPath = getPythonPath()
  if (!fs.existsSync(pythonPath)) return false
  try {
    const info = execFileSync(pythonPath, ['-m', 'uv', 'pip', 'show', packageName], {
      encoding: 'utf-8',
      env: pythonEnv()
    })
    return info.includes(`Name: ${packageName}`)
  } catch {
    return false
  }
}

export const getPackageVersion = (packageName: string): string | null => {
  const pythonPath = getPythonPath()
  if (!fs.existsSync(pythonPath)) return null
  try {
    const info = execFileSync(pythonPath, ['-m', 'uv', 'pip', 'show', packageName], {
      encoding: 'utf-8',
      env: pythonEnv()
    })
    const match = info.match(/^Version:\s*(.+)$/m)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

export const uninstallPackage = (packageName: string): boolean => {
  if (packageInstall || webuiService.info.pid !== null) return false
  const pythonPath = getPythonPath()
  if (!fs.existsSync(pythonPath)) return false
  try {
    execFileSync(pythonPath, ['-m', 'uv', 'pip', 'uninstall', packageName], {
      encoding: 'utf-8',
      env: pythonEnv()
    })
    log.info(`Uninstalled package: ${packageName}`)
    return true
  } catch (error) {
    log.error(`Failed to uninstall ${packageName}:`, error)
    return false
  }
}

// ─── Server Management ──────────────────────────────────

export const webuiService = new ManagedService(spawnPty, true)
webuiService.subscribe((event) => {
  if (event.type === 'output') serverLogger.info(event.data.trimEnd())
})

export const startServer = (onStatus?: (status: string) => void) => webuiService.start(async (signal) => {
  await packageInstall
  signal.throwIfAborted()
  const config = await getConfig()
  const configEnvVars = config.envVars ?? {}
  const expose = config.localServer?.serveOnLocalNetwork ?? false
  const port = config.localServer?.port
  const host = expose ? '0.0.0.0' : '127.0.0.1'
  if (!isPythonInstalled()) throw new Error('Python is not installed')
  if (!isPackageInstalled('open-webui')) throw new Error('open-webui package is not installed')

  if (config.localServer?.autoUpdate !== false && !config.localServer?.version) {
    try {
      onStatus?.('Updating Open WebUI…')
      await installPackage('open-webui', undefined, onStatus, signal)
    } finally { onStatus?.('') }
  }
  signal.throwIfAborted()
  if (fs.existsSync(getIncompleteInstallPath())) {
    throw new Error('A package installation was interrupted. Update or install Open WebUI in Settings to repair it.')
  }
  const pythonPath = getPythonPath()
  log.info(`Using Python at: ${pythonPath}`)

  if (!fs.existsSync(pythonPath)) {
    throw new Error(`Python executable not found at: ${pythonPath}`)
  }

  const commandArgs = ['-m', 'uv', 'run', 'open-webui', 'serve', '--host', host]
  const dataDir = getOpenWebUIDataPath()
  const secretKey = getSecretKey()
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true })
  }

  const availablePort = await findAvailablePort(port || 8080, host, signal)
  commandArgs.push('--port', availablePort.toString())
  log.info('Starting Open-WebUI server...', pythonPath, commandArgs.join(' '))

  const url = `http://127.0.0.1:${availablePort}`
  return {
    file: pythonPath, args: commandArgs, url,
    env: pythonEnv({ ...configEnvVars, DATA_DIR: dataDir, WEBUI_SECRET_KEY: secretKey, PYTHONUNBUFFERED: '1' }),
    ready: (signal) => waitForReady(async (probeSignal) => {
      const response = await electronNet.fetch(url, { method: 'HEAD', signal: probeSignal })
      return response.ok
    }, signal)
  }
})

export interface AppConfig {
  version: number
  automaticUpdates: boolean
  runInBackground: boolean
  startMinimized: boolean
  showMenuBarIcon: boolean
  globalShortcut: string
  installDir: string
  dataDir: string
  localServer: {
    port: number
    serveOnLocalNetwork: boolean
    autoUpdate: boolean
  }
  llamaCpp: {
    enabled: boolean
    port: number
    version: string
    variant: string
    assetName?: string
    extraArgs: string[]
  }
  ollama: { enabled: boolean; port: number; version: string }
  envVars: Record<string, string>
  windowBounds: { x: number; y: number; width: number; height: number } | null
  windowMaximized: boolean
}

const DEFAULT_CONFIG: AppConfig = {
  version: 1,
  automaticUpdates: false,
  runInBackground: true,
  startMinimized: false,
  showMenuBarIcon: true,
  globalShortcut: 'CommandOrControl+Shift+O',
  installDir: '',
  dataDir: '',
  localServer: {
    port: 8080,
    serveOnLocalNetwork: false,
    autoUpdate: true
  },
  llamaCpp: {
    enabled: false,
    version: 'latest',
    variant: 'cpu',
    extraArgs: []
  },
  ollama: { enabled: false, port: 11434, version: 'latest' },
  envVars: {},
  windowBounds: null,
  windowMaximized: false
}

export const getConfig = async (): Promise<AppConfig> => {
  const configPath = path.join(getUserDataPath(), 'config.json')
  try {
    if (fs.existsSync(configPath)) {
      const data = await fs.promises.readFile(configPath, 'utf8')
      return { ...DEFAULT_CONFIG, ...JSON.parse(data) }
    }
    return { ...DEFAULT_CONFIG }
  } catch (error) {
    log.error('Error reading config, using defaults:', error)
    return { ...DEFAULT_CONFIG }
  }
}

let configWriteLock: Promise<void> = Promise.resolve()

export const setConfig = async (config: Partial<AppConfig>): Promise<void> => {
  // Serialize writes so concurrent callers don't race on the tmp file
  const previous = configWriteLock
  let resolve: () => void
  configWriteLock = new Promise<void>((r) => { resolve = r })
  await previous

  const configPath = path.join(getUserDataPath(), 'config.json')
  const tmpPath = configPath + '.tmp'
  try {
    const existing = await getConfig()
    const merged = { ...existing, ...config }
    await fs.promises.writeFile(tmpPath, JSON.stringify(merged, null, 2))
    await fs.promises.rename(tmpPath, configPath)
  } catch (error) {
    log.error('Error writing config:', error)
    // Clean up temp file
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {}
    throw error
  } finally {
    resolve!()
  }
}

export const resetApp = async (): Promise<void> => {
  await uninstallPython()
  log.info('Uninstalled Python environment')

  const configPath = path.join(getUserDataPath(), 'config.json')
  if (fs.existsSync(configPath)) {
    try {
      fs.unlinkSync(configPath)
    } catch (error) {
      log.error('Failed to remove config file:', error)
    }
  }

  const secretKeyPath = path.join(getOpenWebUIDataPath(), '.key')
  if (fs.existsSync(secretKeyPath)) {
    try {
      fs.unlinkSync(secretKeyPath)
    } catch (error) {
      log.error('Failed to remove secret key file:', error)
    }
  }

  const dataPath = getOpenWebUIDataPath()
  if (fs.existsSync(dataPath)) {
    try {
      fs.rmSync(dataPath, { recursive: true, force: true })
    } catch (error) {
      log.error('Failed to remove data directory:', error)
    }
  }

  // Remove llama.cpp binaries
  const llamaCppPath = path.join(getInstallDir(), 'llama.cpp')
  if (fs.existsSync(llamaCppPath)) {
    try {
      fs.rmSync(llamaCppPath, { recursive: true, force: true })
      log.info('Removed llama.cpp directory')
    } catch (error) {
      log.error('Failed to remove llama.cpp directory:', error)
    }
  }

  // Remove downloaded models (huggingface + any user-added models)
  const modelsPath = path.join(getInstallDir(), 'models')
  if (fs.existsSync(modelsPath)) {
    try {
      fs.rmSync(modelsPath, { recursive: true, force: true })
      log.info('Removed models directory')
    } catch (error) {
      log.error('Failed to remove models directory:', error)
    }
  }

  // Remove service lock files
  const locksPath = path.join(getUserDataPath(), 'locks')
  if (fs.existsSync(locksPath)) {
    try {
      fs.rmSync(locksPath, { recursive: true, force: true })
      log.info('Removed service locks')
    } catch (error) {
      log.error('Failed to remove locks directory:', error)
    }
  }

  // Clear Electron session data (localStorage, cookies, cache, etc.)
  try {
    const { session } = require('electron')
    await session.defaultSession.clearStorageData()
    await session.defaultSession.clearCache()
    log.info('Cleared Electron session data')
  } catch (error) {
    log.error('Failed to clear Electron session data:', error)
  }
}
