// The few Node APIs the worker uses (src/remote.ts). The plugin's typings
// come from Orca and do not include @types/node; these cover only what is used.
declare module 'node:crypto' {
  export function randomUUID(): string
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { cwd?: string; timeout?: number; maxBuffer?: number; windowsHide?: boolean; shell?: boolean; encoding: 'utf8' },
    callback: (error: (Error & { killed?: boolean }) | null, stdout: string, stderr: string) => void
  ): { stdin: { on(event: 'error', listener: () => void): { end(data?: string): void } } | null }
}

declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string, text: string, options: 'utf8' | { encoding: 'utf8'; mode?: number }): Promise<void>
  export function mkdir(path: string, options: { recursive: boolean }): Promise<string | undefined>
  export function chmod(path: string, mode: number): Promise<void>
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, text: string, encoding: 'utf8'): void
  export function mkdtempSync(prefix: string): string
  export function mkdirSync(path: string, options: { recursive: boolean }): string | undefined
}

declare module 'node:path' {
  const path: { join(...parts: string[]): string; dirname(path: string): string }
  export default path
}

declare const process: { execPath: string; platform: string; env: Record<string, string | undefined> }
