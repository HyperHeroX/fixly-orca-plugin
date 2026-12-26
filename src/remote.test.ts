import path from 'node:path'
import { assert, test } from 'orca/testing'
import { orcaCliPath } from './remote.ts'

function locate(platform: string, host: string, files: string[], command?: string) {
  const runtime = { platform, execPath: path.join(host), env: { ORCA_CLI_COMMAND: command } }
  const installed = new Set(files.map(file => path.join(file)))
  return orcaCliPath(runtime, file => installed.has(file))
}

test('the Bun plugin host finds the CLI in the same Orca installation', () => {
  const cli = 'Orca App/resources/bin/orca.exe'
  const host = 'Orca App/resources/runtime/bun-aot/orca-runtime.exe'
  assert.equal(locate('win32', host, [cli]), path.join(cli))
  assert.equal(locate('win32', host, [cli], 'missing'), path.join(cli))
  assert.equal(locate('win32', host, [cli, 'custom.exe'], 'custom.exe'), 'custom.exe')
  assert.equal(locate('linux', 'app/resources/runtime/bun-aot/orca-runtime', ['app/resources/bin/orca']), path.join('app/resources/bin/orca'))
})

test('desktop hosts keep their CLI paths and unrelated hosts do not search ancestor bin directories', () => {
  assert.equal(locate('win32', 'app/Orca.exe', ['app/resources/bin/orca.exe']), path.join('app/resources/bin/orca.exe'))
  assert.equal(locate('darwin', 'Contents/MacOS/Orca', ['Contents/Resources/bin/orca']), path.join('Contents/Resources/bin/orca'))
  assert.equal(locate('win32', 'app/other/tools/node.exe', ['app/bin/orca.exe']), null)
})
