import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

// The band's text is checked in Korean; English has a test of its own.
const KOREAN = { options: { language: 'ko' } } as const

const BAND = {
  plugin: 'ditto',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

async function label($: Engine) {
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const value = (await ui.findAll({ type: 'Text' }))[0]?.text
  await ui.unmount()
  return value
}

test('Ditto waits again 10 seconds after a turn is done', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.turn.complete({ turnId: 't1', answer: '다 고쳤어요.' } as never)
  expect(await label($)).toBe('작업 완료')
  await clock.advance(9999)
  expect(await label($)).toBe('작업 완료')
  await clock.advance(1)
  expect(await label($)).toBe('대기 중')
})

test('a turn that starts before then keeps its own mood', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  await $.turn.complete({ turnId: 't1', answer: '다 고쳤어요.' } as never)
  await clock.advance(5000)
  await $.turn.start({ text: 'go', turnId: 't2' })
  await clock.advance(5000)
  expect(await label($)).toBe('생각 중')
})

test('a turn whose last check failed shows the error face, and it stays', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  let failure: Record<string, unknown> = {}
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {}, text: 'out', ...failure }) as never)

  for (const failed of [{ isError: true }, { result: { hiddenRunFailure: 'tests' } }]) {
    failure = failed
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.tool.call({ tool: 'Bash', command: 'npm test | tail' } as never)
    await $.turn.complete({ turnId: 't1', answer: '다 고쳤어요.' } as never)
    expect(await label($)).toBe('오류 발견')
  }
  await clock.advance(20000)
  expect(await label($)).toBe('오류 발견')
})

test('an answer that only mentions errors, or a failure fixed later in the turn, still ends done', KOREAN, async ($, on) => {
  let failed = false
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {}, text: 'out', ...(failed ? { isError: true } : {}) }) as never)

  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: '테스트 모두 통과, 오류 없어요. 0 failed, no error.' } as never)
  expect(await label($)).toBe('작업 완료')

  await $.turn.start({ text: 'go', turnId: 't2' })
  failed = true
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  await $.tool.call({ tool: 'Bash', command: 'grep -r missing .' } as never)
  failed = false
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  await $.turn.complete({ turnId: 't2', answer: '실패하던 테스트를 고쳤어요.' } as never)
  expect(await label($)).toBe('작업 완료')

  await $.turn.start({ text: 'go', turnId: 't3' })
  failed = true
  await $.tool.call({ tool: 'Bash', command: 'grep -r missing .' } as never)
  await $.turn.complete({ turnId: 't3', answer: '찾는 게 없네요.' } as never)
  expect(await label($)).toBe('작업 완료')
})
