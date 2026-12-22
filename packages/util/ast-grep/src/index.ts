/**
 * Packaged ast-grep binary resolution and spawn execution, independent of tool
 * or Remote consumers. Mirrors `dsh-util-ripgrep`: the platform binary ships
 * inside the npm dependency (`@ast-grep/cli` optional platform packages), and
 * no system executable or remote fallback is used.
 * @module @deepseek-ai/dsh-util-ast-grep
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, parse } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** The require hook that resolves platform packages relative to this module, as the published `@ast-grep/cli` postinstall does. */
const requireFromHere = createRequire(import.meta.url)

/**
 * The libc family of this Linux process, read from the `detect-libc` package
 * this package declares (the same dependency the `@ast-grep/cli` platform
 * packages carry). An import failure (a deployment that stripped the package)
 * falls back to glibc, the family nearly every Linux deployment uses.
 * @returns `'musl'` on a musl libc, `'gnu'` otherwise.
 */
function linuxLibcFamily(): 'gnu' | 'musl' {
  try {
    const { familySync, MUSL } = requireFromHere('detect-libc') as { familySync: () => string; MUSL: string }
    return familySync() === MUSL ? 'musl' : 'gnu'
  } catch {
    return 'gnu'
  }
}

/**
 * The platform package that carries the native ast-grep binary for this
 * process, or null on an unsupported platform/architecture (the same detection
 * the `@ast-grep/cli` postinstall performs).
 * @returns the optional-dependency package name, or null.
 */
function astGrepPlatformPackage(): string | null {
  const { platform, arch } = process
  switch (platform) {
    case 'darwin':
      if (arch === 'arm64') return '@ast-grep/cli-darwin-arm64'
      if (arch === 'x64') return '@ast-grep/cli-darwin-x64'
      break
    case 'linux': {
      const libc = linuxLibcFamily()
      if (arch === 'arm64') return `@ast-grep/cli-linux-arm64-${libc}`
      if (arch === 'x64') return `@ast-grep/cli-linux-x64-${libc}`
      break
    }
    case 'win32':
      if (arch === 'arm64') return '@ast-grep/cli-win32-arm64-msvc'
      if (arch === 'ia32') return '@ast-grep/cli-win32-ia32-msvc'
      if (arch === 'x64') return '@ast-grep/cli-win32-x64-msvc'
      break
    default:
      return null
  }
  return null
}

let sgPathPromise: Promise<string> | undefined

/**
 * Resolve the packaged ast-grep executable lazily, once per process.
 * Single-file runtimes use an existing `-sg` sidecar beside the executable;
 * Electron uses the unpacked ASAR path; ordinary Node resolves the platform
 * package's manifest directory and reads the binary from it. Resolution
 * failures reject this call, not package loading. No system executable or
 * remote fallback is used.
 * @returns the packaged executable's absolute path.
 */
export function resolveSgPath(): Promise<string> {
  sgPathPromise ??= Promise.resolve().then(() => {
    const executable = parse(process.execPath)
    const executableSidecar = process.platform === 'win32'
      ? join(executable.dir, `${executable.name}-sg.exe`)
      : `${process.execPath}-sg`
    if ('pkg' in process && existsSync(executableSidecar)) return executableSidecar
    const platformPackage = astGrepPlatformPackage()
    if (platformPackage === null) {
      throw new Error(`no packaged ast-grep binary for ${process.platform}/${process.arch}`)
    }
    // Resolve the platform package through the `@ast-grep/cli` dependency that
    // declares it: under pnpm's isolated layout the platform package is not
    // reachable from this package's own node_modules, but the cli package's
    // node_modules always links it (the same resolution the cli's own
    // postinstall performs). The manifest sits at <dir>/package.json, so the
    // binary directory is one level up from the manifest's directory.
    const cliManifest = requireFromHere.resolve('@ast-grep/cli/package.json')
    const manifest = requireFromHere.resolve(`${platformPackage}/package.json`, { paths: [cliManifest] })
    const dir = dirname(manifest)
    const binary = process.platform === 'win32' ? join(dir, 'ast-grep.exe') : join(dir, 'ast-grep')
    if (!existsSync(binary)) {
      throw new Error(`packaged ast-grep binary missing from ${platformPackage}`)
    }
    return process.versions.electron === undefined
      ? binary
      : binary.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
  })
  return sgPathPromise
}

/**
 * Start the packaged ast-grep binary with explicit subprocess settings.
 * `spec.argv` contains only ast-grep arguments, without an executable. This
 * function prepends the resolved binary path. The caller owns exit
 * classification and process cleanup.
 * @param subprocess - the composed subprocess service.
 * @param spec - cwd, ast-grep arguments (without the executable), stdio, signal and termination grace.
 * @returns the live subprocess handle; resolution and synchronous spawn failures reject.
 */
export async function spawnAstGrep(subprocess: Pick<SubprocessRuntime, 'spawn'>, spec: SubprocessSpawnSpec): Promise<SubprocessHandle> {
  const executable = await resolveSgPath()
  return subprocess.spawn({ ...spec, argv: [executable, ...spec.argv] })
}
