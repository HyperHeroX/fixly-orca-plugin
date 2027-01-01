import { assert, test } from 'orca/testing'
import { defaultProjectSettings, readSettings, applyChange } from './project-settings.ts'

test('new and existing projects preserve their own dispatch mode across restarts', () => {
  const fresh = defaultProjectSettings()
  assert.equal(fresh.batch, true)
  assert.equal(fresh.collectSeconds, 600)
  assert.equal(fresh.maxWaitMinutes, 60)
  assert.equal(readSettings({collectSeconds: 60}).collectSeconds, 600)
  assert.equal(readSettings({collectSeconds: 30}).collectSeconds, 30)
  const custom = applyChange(fresh, {collectSeconds: 60, maxWaitMinutes: 15})
  if (!custom.ok) throw Error(custom.reason)
  assert.deepEqual(readSettings(custom.settings), custom.settings)
  assert.equal(fresh.reuseBatch, true)
  const old = readSettings({ agent: 'codex', autoStart: false })
  assert.equal(old.batch, false)
  assert.equal(old.agent, 'codex')
  assert.equal(old.autoStart, false)
  const batch = applyChange(old, { bot: null, batch: true, collectSeconds: 1, reuseBatch: false })
  if (!batch.ok) throw Error(batch.reason)
  assert.deepEqual(readSettings(batch.settings), batch.settings)
  const bot = { lead: '11111111-2222-3333-4444-555555555555', mode: 'single', members: [] }
  assert.deepEqual(readSettings({ bot }).bot, bot)
  const routed = applyChange(batch.settings, { bot, autoStart: false })
  if (!routed.ok) throw Error(routed.reason)
  assert.deepEqual(readSettings(routed.settings).bot, bot)
  const again = applyChange(routed.settings, { bot: null, batch: false, collectSeconds: 600 })
  if (!again.ok) throw Error(again.reason)
  assert.equal(again.settings.bot, undefined)
  assert.equal(again.settings.batch, false)
  assert.equal(again.settings.reuseBatch, false)
  assert.equal(again.settings.collectSeconds, 600)
})

test('malformed batch preferences never silently change the route or save an invalid interval', () => {
  const original = defaultProjectSettings()
  for (const collectSeconds of [0, -1, 1.5, 601, '60', null, NaN, Infinity]) {
    assert.equal(applyChange(original, { collectSeconds }).ok, false)
    assert.equal(readSettings({ collectSeconds }).collectSeconds, 600)
  }
  assert.equal(applyChange(original, { batch: 'yes' }).ok, false)
  assert.equal(applyChange(original, { reuseBatch: 1 }).ok, false)
  assert.equal(readSettings({ batch: 'true' }).batch, false)
  for (const maxWaitMinutes of [0, 9, 10.3, 1441, null, '30'])
    assert.equal(applyChange(original, {maxWaitMinutes}).ok, false)
  assert.equal(original.collectSeconds, 600)
})

test('automatic merging is off until chosen, kept across restarts and never combined with a bot', () => {
  const fresh = defaultProjectSettings()
  assert.ok(!fresh.merge && !readSettings({ merge: 'yes' }).merge)
  const on = applyChange(fresh, { merge: true })
  if (!on.ok) throw Error(on.reason)
  assert.equal(readSettings(on.settings).merge, true)
  const bot = { lead: '11111111-2222-3333-4444-555555555555', mode: 'single', members: [] }
  const routed = applyChange(on.settings, { bot })
  if (!routed.ok) throw Error(routed.reason)
  assert.ok(!routed.settings.merge)
  assert.equal(applyChange(routed.settings, { merge: true }).ok, false)
  assert.ok(!readSettings({ merge: true, bot }).merge)
})
