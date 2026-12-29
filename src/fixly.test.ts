// The network client on its own, against a stand-in fetch.
import { afterEach, assert, test } from 'orca/testing'
import {
  callTool,
  cardKey,
  FixlyError,
  normalizeServer,
  parseCards,
  parseEventPage,
  plainText,
  pollEvents,
  responseFor,
  validToken
} from './fixly.ts'

const TOKEN = `fixly_${'ab'.repeat(32)}`
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

type Seen = { url: string; init: RequestInit; body: Record<string, unknown> }

function serve(answer: (body: Record<string, unknown>) => Response): Seen[] {
  const seen: Seen[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    seen.push({ url: String(input), init: init ?? {}, body })
    return answer(body)
  }) as typeof fetch
  return seen
}

function sse(id: unknown, result: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`, {
    headers: { 'content-type': 'text/event-stream' }
  })
}

function toolResult(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError }
}

test('accepts only an https Fixly origin, or http on this computer', () => {
  assert.deepEqual(normalizeServer(' https://bug.example.com/ '), { ok: true, origin: 'https://bug.example.com' })
  assert.deepEqual(normalizeServer('https://bug.example.com/mcp'), { ok: true, origin: 'https://bug.example.com' })
  assert.deepEqual(normalizeServer('http://127.0.0.1:3917'), { ok: true, origin: 'http://127.0.0.1:3917' })
  assert.deepEqual(normalizeServer('http://localhost:3917/'), { ok: true, origin: 'http://localhost:3917' })
  for (const refused of [
    '',
    'bug.example.com',
    'http://bug.example.com',
    'ftp://bug.example.com',
    'https://user:pass@bug.example.com',
    'https://bug.example.com/other',
    'https://bug.example.com/?next=https://evil.test',
    'https://bug.example.com/#x',
    'http://192.168.1.10'
  ]) {
    assert.equal(normalizeServer(refused).ok, false, refused)
  }
})

test('accepts only tokens in the form Fixly issues', () => {
  assert.equal(validToken(TOKEN), true)
  assert.equal(validToken(`${TOKEN} `), false)
  assert.equal(validToken('fixly_short'), false)
  assert.equal(validToken(`Bearer ${TOKEN}`), false)
  assert.equal(validToken(`fixly_${'AB'.repeat(32)}`), false)
})

test('sends the token only to <origin>/mcp, never following a redirect', async () => {
  const seen = serve((body) => sse(body.id, toolResult({ agent: 'bot', projects: [] })))
  await callTool({ origin: 'https://bug.example.com', token: TOKEN }, 'list_projects', {})
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'https://bug.example.com/mcp')
  assert.equal(seen[0].init.redirect, 'error')
  const headers = seen[0].init.headers as Record<string, string>
  assert.equal(headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(headers['mcp-method'], 'tools/call')
  assert.equal(headers['mcp-name'], 'list_projects')
  assert.equal(headers['mcp-protocol-version'], '2026-07-28')
  assert.deepEqual((seen[0].body.params as Record<string, unknown>).name, 'list_projects')
})

test('a refused token is an auth failure', async () => {
  serve(() => new Response('{"error":"invalid_token"}', { status: 401, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    callTool({ origin: 'https://bug.example.com', token: TOKEN }, 'list_projects', {}),
    (error: unknown) => error instanceof FixlyError && error.kind === 'auth'
  )
})

test('a redirect or unreachable server is a network failure', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed: unexpected redirect')
  }) as typeof fetch
  await assert.rejects(
    callTool({ origin: 'https://bug.example.com', token: TOKEN }, 'list_projects', {}),
    (error: unknown) => error instanceof FixlyError && error.kind === 'network'
  )
})

test('refuses an oversized answer', async () => {
  serve(() => new Response('x'.repeat(3 * 1024 * 1024), { headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    callTool({ origin: 'https://bug.example.com', token: TOKEN }, 'list_projects', {}),
    (error: unknown) => error instanceof FixlyError && error.kind === 'protocol'
  )
})

test('a tool error carries Fixly’s message', async () => {
  serve((body) => sse(body.id, toolResult('No such card in this project.', true)))
  await assert.rejects(
    callTool({ origin: 'https://bug.example.com', token: TOKEN }, 'get_card', { project_id: 1, card_id: 9 }),
    (error: unknown) => error instanceof FixlyError && error.kind === 'tool' && error.message === 'No such card in this project.'
  )
})

test('finds its own answer in an event stream', () => {
  const body = [
    'data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}',
    '',
    'data: {"jsonrpc":"2.0","id":6,"result":{"ok":false}}',
    '',
    'data: {"jsonrpc":"2.0","id":7,',
    'data:  "result":{"ok":true}}',
    ''
  ].join('\n')
  assert.deepEqual(responseFor(body, 'text/event-stream', 7).result, { ok: true })
  assert.throws(() => responseFor(body, 'text/event-stream', 8))
})

test('polls card activity with the Mcp-Name header the Events extension requires', async () => {
  const seen = serve((body) =>
    sse(body.id, {
      cursor: '61',
      hasMore: false,
      nextPollMs: 5000,
      events: [
        { eventId: '60', name: 'fixly.card.activity', data: { kind: 'card_created', project_id: 1, card_id: '7', card_key: 'FX-6', card_title: '新卡片' } },
        { eventId: '61', name: 'fixly.card.activity', data: { kind: 'unknown_kind', project_id: 1 } }
      ]
    })
  )
  const page = await pollEvents({ origin: 'https://bug.example.com', token: TOKEN }, '59')
  const headers = seen[0].init.headers as Record<string, string>
  assert.equal(headers['mcp-method'], 'events/poll')
  assert.equal(headers['mcp-name'], 'fixly.card.activity')
  assert.equal((seen[0].body.params as Record<string, unknown>).cursor, '59')
  assert.deepEqual(page, {
    cursor: '61',
    hasMore: false,
    nextPollMs: 5000,
    events: [{ kind: 'card_created', projectId: 1, cardId: 7, cardKey: 'FX-6', cardTitle: '新卡片' }]
  })
  assert.throws(() => parseEventPage({ cursor: 'x;drop', events: [] }))
})

test('card text from reporters is flattened and bounded', () => {
  assert.equal(plainText(`第一行
第二行${String.fromCharCode(7, 0x2028)}結尾`, 50), '第一行 第二行 結尾')
  assert.equal(plainText('字'.repeat(200), 10), `${'字'.repeat(9)}…`)
  const [card] = parseCards({
    cards: [{ id: 3, title: 'a\r\nb', list_name: '開啟', created: '2026-12-11T05:30:56Z', comment_count: 2, attachment_count: -1 }]
  })
  assert.deepEqual(card, {
    id: 3,
    key: null,
    title: 'a b',
    listId: null, assignee: null, blockedReason: null,
    listName: '開啟',
    created: Date.parse('2026-12-11T05:30:56Z'),
    comments: 2,
    attachments: 0
  })
  assert.deepEqual(parseCards({ cards: [{ id: -1 }, { id: '4' }, null] }), [])
  const flags = parseCards({ cards: [
    { id: 1, work: { returned: true, scheduled: false } },
    { id: 2, work: { scheduled: true } },
    { id: 3, work: { scheduled: 'true', returned: 'true' } }
  ] })
  assert.deepEqual(flags.map(c => [c.work?.returned, c.work?.scheduled]), [[true, false], [undefined, true], [undefined, undefined]])
})

test('keeps a card key only in the shape Fixly builds it', () => {
  for (const key of ['#0', '#12', 'FX-12', 'A1B2C3D4E5-7']) assert.equal(cardKey(key), key)
  for (const key of ['fx-12', '#', '12', 'FX12', 'FX-', 'ABCDEFGHIJK-1', '#1 ', '<b>#1', '1A-2', 12, null]) {
    assert.equal(cardKey(key), null, String(key))
  }
  const [card] = parseCards({ cards: [{ id: 9, key: 'FX-8', title: 't' }] })
  assert.equal(card.key, 'FX-8')
})
