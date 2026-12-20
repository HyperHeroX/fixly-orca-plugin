// The few Node APIs the worker uses (src/remote.ts). The plugin's typings
// come from Orca and do not include @types/node; these cover only what is used.
declare module 'node:crypto' {
  export function randomUUID(): string
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; encoding: 'utf8' },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
}

declare module 'node:path' {
  const path: { join(...parts: string[]): string; dirname(path: string): string }
  export default path
}

declare const process: { execPath: string; platform: string; env: Record<string, string | undefined> }
