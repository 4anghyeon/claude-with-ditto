import { expect, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

const KOREAN = { options: { language: 'ko' } } as const

type On = Parameters<TestBody>[1]

const PR = [
  '아래 PR 본문이에요.',
  '',
  '````copy',
  '## 요약',
  '```ts',
  'const a = 1',
  '```',
  '````',
  '',
  '필요하면 더 다듬어 드릴게요.',
].join('\n')

function mountReply($: Engine, text: string, surface: 'terminal' | 'desktop' = 'desktop', extra: object = {}) {
  return $.ui.mount({
    plugin: 'ditto',
    surface,
    component: 'AssistantMessage',
    props: { text, isFirstOfReply: true, ...extra },
  } as never)
}

// Records what reached each clipboard path, with the surface copy answering as given.
function clipboard(on: On, surfaceCopies: boolean, platform = 'macos') {
  const seen = { surface: [] as string[], pbcopy: [] as string[], toasts: [] as string[] }
  on('ui.copy', (_, e) => {
    seen.surface.push(e.text)
    return { value: surfaceCopies ? { isCopied: true } : { isCopied: false, reason: 'no-clipboard' } }
  })
  on('session.info', () => ({ value: { platform } }) as never)
  on('process.run', (_, e) => {
    seen.pbcopy.push(String(e.init?.stdin))
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(String(e.text))
    return { value: undefined } as never
  })
  return seen
}

test('a copy fence gets a button that copies only its contents, inner code fences included', KOREAN, async ($, on) => {
  const seen = clipboard(on, true)
  const ui = await mountReply($, PR, 'terminal')
  const button = await ui.find({ type: 'Button' })
  expect(button?.props.label).toBe('📋 클립보드 복사')

  await ui.press({ key: 'ditto-copy:0' })
  expect(seen.surface).toEqual(['## 요약\n```ts\nconst a = 1\n```'])
  expect(seen.pbcopy).toEqual([])
  expect(seen.toasts).toEqual(['클립보드에 복사했어요.'])
  await ui.unmount()
})

test('where the surface cannot copy, macOS falls back to pbcopy', KOREAN, async ($, on) => {
  const seen = clipboard(on, false)
  const ui = await mountReply($, PR)
  await ui.press({ key: 'ditto-copy:0' })
  expect(seen.pbcopy).toEqual(['## 요약\n```ts\nconst a = 1\n```'])
  expect(seen.toasts).toEqual(['클립보드에 복사했어요.'])
  await ui.unmount()
})

test('off macOS a failed copy says so', KOREAN, async ($, on) => {
  const seen = clipboard(on, false, 'linux')
  const ui = await mountReply($, PR)
  await ui.press({ key: 'ditto-copy:0' })
  expect(seen.pbcopy).toEqual([])
  expect(seen.toasts).toEqual(['클립보드에 복사하지 못했어요.'])
  await ui.unmount()
})

test('each copy fence gets its own numbered button', KOREAN, async ($, on) => {
  const seen = clipboard(on, true)
  const reply = '```copy\n제목\n```\n\n```copy\n본문\n```'
  const ui = await mountReply($, reply)
  const labels = (await ui.findAll({ type: 'Button' })).map(b => b.props.label)
  expect(labels).toEqual(['📋 클립보드 복사 (1)', '📋 클립보드 복사 (2)'])

  await ui.press({ key: 'ditto-copy:1' })
  expect(seen.surface).toEqual(['본문'])
  await ui.unmount()
})

// The pieces the transcript beneath the plugin is asked to draw, with whether each opens the reply.
function drawnPieces(on: On) {
  const pieces: { text: string; isFirstOfReply: boolean }[] = []
  on('ui.render', { component: 'AssistantMessage' }, (_, e, next) => {
    const props = e.props as { text?: string; isFirstOfReply?: boolean }
    pieces.push({ text: String(props.text), isFirstOfReply: Boolean(props.isFirstOfReply) })
    return next(e)
  })
  return pieces
}

test('the reply is drawn in pieces that each end with a fence, its button right under it', KOREAN, async ($, on) => {
  const pieces = drawnPieces(on)
  const ui = await mountReply($, PR)
  expect(pieces).toEqual([
    { text: '아래 PR 본문이에요.\n\n````copy\n## 요약\n```ts\nconst a = 1\n```\n````', isFirstOfReply: true },
    { text: '필요하면 더 다듬어 드릴게요.', isFirstOfReply: false },
  ])
  const order = (await ui.findAll({})).map(node => node.type).filter(type => type === 'engine' || type === 'Button')
  expect(order.slice(0, 3)).toEqual(['engine', 'Button', 'engine'])
  await ui.unmount()
})

test('with several fences each label is numbered as its button is; one fence keeps its own label', KOREAN, async ($, on) => {
  const pieces = drawnPieces(on)
  const ui = await mountReply($, '```copy\n제목\n```\n\n````copy\n본문\n````')
  expect(pieces.map(piece => piece.text)).toEqual(['```copy-1\n제목\n```', '````copy-2\n본문\n````'])
  await ui.unmount()

  pieces.length = 0
  const single = await mountReply($, '```copy\n제목\n```')
  expect(pieces.map(piece => piece.text)).toEqual(['```copy\n제목\n```'])
  await single.unmount()
})

test('a reply without a closed copy fence, or a summary, gets no button', KOREAN, async $ => {
  for (const [text, extra] of [
    ['```ts\nconst a = 1\n```', {}],
    ['```copy\n아직 쓰는 중', {}],
    [PR, { isSummary: true }],
  ] as const) {
    const ui = await mountReply($, text, 'desktop', extra)
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the system prompt asks for copy fences on text meant for pasting', KOREAN, async ($, on) => {
  on('prompt.compose', () => ({ sections: [] }))
  const { sections } = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
  const rule = sections.find(section => section.id === 'ditto:copy')
  expect(rule?.scope).toBe('session')
  expect(rule?.text).toContain('````copy')
})

const copyCommand = ($: Engine, args: string) =>
  $.command.run({ command: 'ditto', args: `copy ${args}`.trim(), origin: { kind: 'person' }, presentation: { isFullscreen: false, columns: 80 } } as never) as Promise<{ text: string }>

// The transcript /ditto copy reads, newest last.
function transcript(on: On, rows: { role: 'user' | 'assistant'; text: string }[]) {
  on('session.messages', () => ({ value: rows.map(row => ({ ...row, toolUses: [] })) }) as never)
}

test('/ditto copy copies the one copy block of the newest reply that has any', KOREAN, async ($, on) => {
  const seen = clipboard(on, true)
  transcript(on, [
    { role: 'assistant', text: '```copy\n예전 것\n```' },
    { role: 'user', text: '다시 써줘' },
    { role: 'assistant', text: PR },
    { role: 'assistant', text: '다른 말' },
  ])
  expect((await copyCommand($, '')).text).toBe('클립보드에 복사했어요.')
  expect(seen.surface).toEqual(['## 요약\n```ts\nconst a = 1\n```'])
})

test('/ditto copy <n> picks one of several blocks, and asks for a number without one', KOREAN, async ($, on) => {
  const seen = clipboard(on, true)
  transcript(on, [{ role: 'assistant', text: '```copy\n제목\n```\n\n```copy\n본문\n```' }])
  expect((await copyCommand($, '')).text).toBe('최근 답변에 copy 블록이 2개 있어요. /ditto copy <1~2>로 번호를 골라 주세요.')
  expect((await copyCommand($, '3')).text).toContain('2개 있어요')
  expect((await copyCommand($, '2')).text).toBe('2번 copy 블록을 클립보드에 복사했어요.')
  expect(seen.surface).toEqual(['본문'])
})

test('/ditto copy says so when no reply has a copy block', KOREAN, async ($, on) => {
  clipboard(on, false, 'linux')
  transcript(on, [{ role: 'assistant', text: '그냥 답변' }])
  expect((await copyCommand($, '')).text).toBe('최근 답변에 복사할 copy 블록이 없어요.')
})

test('/ditto copy reports a failed copy', KOREAN, async ($, on) => {
  clipboard(on, false, 'linux')
  transcript(on, [{ role: 'assistant', text: PR }])
  expect((await copyCommand($, '1')).text).toBe('클립보드에 복사하지 못했어요.')
})
