import { expect, mock, test } from 'claude-code/testing'

// The band's text is checked in Korean; English has a test of its own.
const KOREAN = { options: { language: 'ko' } } as const

const BAND = {
  plugin: 'ditto',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

test('terminal sprite is repainted by blit: idle breathes and blinks, other moods hop on top of that', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  const blits: { requestId: string; key: string; cells?: string }[] = []
  on('ui.blit', (_, e) => {
    blits.push(e as never)
    return { value: {} }
  })
  on('command.register', () => ({ value: { command: 'ditto' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  // The first blink and the first breath each come within six seconds, at no fixed time.
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await clock.advance(12000)
  expect(blits.length).toBeGreaterThan(20)
  expect(blits[0]).toMatchObject({ requestId: 'above-prompt', key: 'ditto-sprite' })
  expect(new Set(blits.map(b => b.cells)).size).toBeGreaterThan(2)
  await ui.unmount()

  // On top of that, standing, squatting and hopping, each with the glyphs on and off.
  blits.length = 0
  await $.turn.start({ text: 'go', turnId: 't1' })
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await clock.advance(125 * 24)
  expect(new Set(blits.map(b => b.cells)).size).toBeGreaterThan(3)
  await ui.unmount()
})

test('desktop svg: idle only blinks, other moods hop and twinkle', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'ditto' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const svg = (await ui.find({ type: 'Svg' }))?.props as { source: string; isInteractive: boolean }
    // An image, so a new SVG never blanks a frame while it loads.
    expect(svg.isInteractive).toBe(false)
    expect(svg.source).not.toContain('<animateTransform')
    expect(svg.source).toMatch(BLINK)
    await ui.unmount()
  }
  await $.turn.start({ text: 'go', turnId: 't1' })
  // Past the change from idle to thinking.
  await clock.advance(1000)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const svg = (await ui.find({ type: 'Svg' }))?.props as { source: string; alt: string }
  expect(svg.alt).toBe('고민하는 메타몽')
  expect(svg.source).toContain('<animateTransform')
  await ui.unmount()
})

// The most cells any one row of a terminal frame fills. Each cell is three 32-bit words: its character,
// then its colours, and a space is an empty cell. Every mood's sprite is 19 columns wide.
function widestRow(cells: string) {
  const words = new DataView(Uint8Array.from(atob(cells), ch => ch.charCodeAt(0)).buffer)
  const columns = 19
  let widest = 0
  for (let row = 0; row * columns * 12 < words.byteLength; row++) {
    let filled = 0
    for (let column = 0; column < columns; column++) {
      if (words.getUint32((row * columns + column) * 12, true) !== 0x20) filled++
    }
    widest = Math.max(widest, filled)
  }
  return widest
}

test('a hopping Ditto squats on the beats right before and after each hop, on both surfaces', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  const blits: string[] = []
  on('ui.blit', (_, e) => {
    blits.push((e as { cells: string }).cells)
    return { value: {} }
  })
  on('command.register', () => ({ value: { command: 'ditto' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  // Past the change from idle to thinking.
  await clock.advance(1000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  blits.length = 0
  await clock.advance(125 * 16)
  // A squat is a column wider than Ditto standing or hopping: two of the sixteen beats of one hop.
  const widths = blits.map(widestRow)
  expect(widths.filter(w => w > Math.min(...widths)).length).toBe(2)
  await ui.unmount()

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const source = ((await desktop.find({ type: 'Svg' }))?.props as { source: string }).source
  expect(source).toContain('<g opacity="0">')
  // A hop every two seconds, so half the beats stay on the ground.
  expect(source).toContain('values="0;1;0;0;0;1;0;0;0;0;0;0;0;0;0;0"')
  expect(source).toContain('values="1;0;1;1;1;0;1;1;1;1;1;1;1;1;1;1"')
  expect(source).toContain('type="translate" values="0 0;0 -1;0 0" keyTimes="0;0.1250;0.3125" dur="2.0s"')
  await desktop.unmount()
})

test('desktop svg: every mood breathes between a resting and a risen frame, each with lids that blink', KOREAN, async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'ditto' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const run = (args: string) => $.command.run({ command: 'ditto', args, origin: { kind: 'person' }, presentation: { isFullscreen: false, columns: 80 } } as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const mood of ['idle', 'thinking', 'working', 'error', 'done']) {
    await run(`mood ${mood}`)
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const source = ((await ui.find({ type: 'Svg' }))?.props as { source: string }).source
    const breaths = source.split('<g visibility="').length - 1
    expect(breaths).toBe(2)
    // The resting frame shows before the animations start, so a new SVG never draws an empty Ditto.
    expect(source.split('<g visibility="visible">').length - 1).toBe(1)
    expect(source.match(new RegExp(BLINK, 'g'))?.length).toBe(breaths)
    await ui.unmount()
  }
})

// The lids' animation through the minute's schedule: shut, then open, again and again.
const BLINK = /<animate attributeName="opacity" values="0;1;0;[^"]*" keyTimes="[^"]*" dur="60.0s"/

// The seconds at which an animation through the minute's schedule turns to `value`.
function startsOf(source: string, attribute: string, value: string) {
  const [, values = '', times = ''] = source.match(
    new RegExp(`attributeName="${attribute}" values="([^"]*)" keyTimes="([^"]*)" dur="60.0s"`),
  ) ?? []
  const at = times.split(';').map(t => Number(t) * 60)
  return values.split(';').flatMap((v, i) => (v === value ? [at[i] ?? 0] : []))
}

test('desktop svg: Ditto blinks and breathes at uneven gaps through each minute', KOREAN, async ($, on) => {
  on('command.register', () => ({ value: { command: 'ditto' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const source = ((await ui.find({ type: 'Svg' }))?.props as { source: string }).source
  await ui.unmount()

  const gaps = (starts: number[]) => new Set(starts.slice(1).map((s, i) => (s - (starts[i] ?? 0)).toFixed(3)))
  const blinks = startsOf(source, 'opacity', '1')
  const breaths = startsOf(source, 'visibility', 'visible').filter(s => s > 0)
  expect(blinks.length).toBeGreaterThan(5)
  expect(gaps(blinks).size).toBeGreaterThan(1)
  expect(breaths.length).toBeGreaterThan(2)
  expect(gaps(breaths).size).toBeGreaterThan(1)
})
