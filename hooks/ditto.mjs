// Claude with Ditto: a pixel Ditto above the prompt that shows how the work is going. The command
// /ditto <message> sends a pair-programming question to the current session, answered in Ditto's voice.

import { LOCALES } from "./locales.mjs";
import { drawSprite, FRAME_MS, terminalFrame, TRANSITION_MS, TURN_MS } from "./draw.mjs";
import { IDLE_ACTIONS } from "./sprites.mjs";

const SPRITE_KEY = "ditto-sprite";

// The terminal band the animation repaints; cleared when the band is gone.
const animation = { requestId: undefined, sprite: undefined, action: undefined, transition: undefined, turn: undefined, tick: 0 };

const STATE = { plugin: "ditto", key: "state" };

// Bash commands that check the work: they show the thinking face, and the last one's outcome ends the turn.
const CHECK_COMMAND = /test|lint|typecheck|build|check/i;

// The language's table, picked when the session starts; Korean until then.
let text = LOCALES.ko;
const LANGUAGE_OPTIONS = ["auto", "ko", "en"];

// Answers /ditto questions in Ditto's voice, in the table's language.
function personaSection() {
  return { id: "ditto:persona", scope: "session", text: text.persona(text.questionPrefix.trim()).join("\n") };
}

// Asks the model to fence text meant for pasting, so the reply can offer a copy button for it.
function copySection() {
  return { id: "ditto:copy", scope: "session", text: text.copyRule.join("\n") };
}

// Theme colours, so each one reads well in both the light and the dark theme.
const MOODS = {
  idle:     { color: "subtle" },
  thinking: { color: "suggestion" },
  working:  { color: "warning" },
  error:    { color: "error" },
  done:     { color: "success" },
};

// Ditto's own body colour from the sprite, so the message reads as Ditto speaking.
const MESSAGE_COLOR = "#C47BE6";

const DITTO_ART = [
  "      .--.",
  "   .-'          '-.",
  "  /   •        •   \\",
  " |       ───       |",
  "  \\               /",
  "   '-.__________.-'",
];

export function register(on, options) {
  const languageOption = options?.language ?? "auto";

  on("session.start", async ($, e, next) => {
    const result = await next(e);
    text = LOCALES[await resolveLanguage($, options?.language)];
    // A reload may follow a language change, so the line on screen is picked again from the new table.
    await saveState($, { mood: "idle" }, { refresh: true });
    await $.command.register({ name: "ditto", description: text.commandDescription });
    startAnimation($);
    startLooking($);
    return result;
  });

  on("turn.start", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId) {
      await saveState($, { mood: "thinking", lastTool: undefined, checkFailed: undefined });
    }
    return result;
  });

  on("tool.call", async ($, e, next) => {
    const tool = String(e.tool ?? "");
    const isCheck = tool === "Bash" && CHECK_COMMAND.test(String(e.command ?? ""));

    // Observe tools only; never block or rewrite them. The mood and the prop change as the tool starts,
    // so Ditto holds the prop while the tool runs.
    if (tool === "Bash") {
      await saveState($, { mood: isCheck ? "thinking" : "working", lastTool: tool });
    } else if (["Read", "Glob", "Grep", "WebSearch", "WebFetch"].includes(tool)) {
      await saveState($, { mood: "thinking", lastTool: tool });
    } else if (["Edit", "Write", "NotebookEdit"].includes(tool)) {
      await saveState($, { mood: "working", lastTool: tool });
    }
    const result = await next(e);
    // The turn's last check decides its ending, so a failure fixed later in the same turn does not count.
    // A pipe can hide a failed run's exit code, which hiddenRunFailure still catches.
    if (isCheck && !e.agentId) {
      await saveState($, { checkFailed: Boolean(result?.isError || result?.result?.hiddenRunFailure) });
    }
    return result;
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId) {
      const { value } = await $.state.get(STATE);
      const mood = value?.checkFailed ? "error" : "done";
      await saveState($, { mood });
      if (mood === "done") scheduleIdle($);
    }
    return result;
  });

  on("command.run", { command: "ditto" }, async ($, e) => {
    const raw = String(e.args ?? "").trim();
    const [word, name] = raw.split(/\s+/);
    if (word === "mood") {
      if (!MOODS[name]) {
        return { text: text.moodNames(Object.keys(MOODS).join(", ")) };
      }
      await showMood($, name);
      return { text: text.moodChanged(text.moods[name]) };
    }
    if (word === "lang") {
      if (!LANGUAGE_OPTIONS.includes(name)) {
        return { text: text.languageNow(languageOption, text.languageName) };
      }
      const { deny } = await setLanguageOption($, name);
      if (deny !== undefined) return { text: text.languageDenied(deny) };
      // The reply already speaks the language the reload is about to switch to.
      const next = LOCALES[await resolveLanguage($, name)];
      return { text: next.languageSet(name, next.languageName) };
    }
    if (word === "copy") {
      return { text: await copyFromLatestReply($, name) };
    }
    if (word === "demo") {
      await startDemo($);
      return { text: text.demoStarted(DEMO_MS / 1000) };
    }
    if (!raw || raw === "help") {
      return { text: text.help.join("\n") };
    }

    // Sends the question to this session as a turn of its own, so the answer keeps the conversation's context.
    // A command.run hook holds the turn it answers, so the question goes out just after the command ends.
    // It reads as the person's own words, and the persona section tells the model to answer as Ditto.
    $.clock.after(1, () => void $.prompt.submit({ text: text.questionPrefix + raw, asUser: true }));
    return { text: text.questionSent };
  });

  on("prompt.compose", async ($, e, next) => {
    const { sections } = await next(e);
    return { sections: [...sections, personaSection(), copySection()] };
  });

  // Every skill run passes here: typed as /name, called by the Skill tool, or preloaded into a subagent.
  on("skill.prompt", async ($, e, next) => {
    const result = await next(e);
    await announceSkill($, e.skill);
    return result;
  });

  // A reply that holds `copy` fences is drawn in pieces, each ending with a fence, and each fence gets
  // its copy button right under it.
  on("ui.render", { component: "AssistantMessage" }, async ($, e, next) => {
    if (e.props?.isSummary) return next(e);
    const markdown = String(e.props?.text ?? "");
    const blocks = copyBlocks(markdown);
    if (blocks.length === 0) return next(e);

    const { Box, Button, Text } = $.ui.resolve(e);
    // With several fences each one's label carries the number its button does, so the two pair up.
    const labelled = blocks.length === 1 ? markdown : numberCopyFences(markdown, blocks);
    const children = [];
    for (const [i, piece] of splitAfterBlocks(labelled, blocks).entries()) {
      // Only the first piece draws the bullet that opens the reply.
      const isFirstOfReply = i === 0 && e.props.isFirstOfReply;
      children.push(await next({ ...e, props: { ...e.props, text: piece, isFirstOfReply } }));
      const block = blocks[i];
      if (block === undefined) continue;
      const label = blocks.length === 1 ? text.copyButton : text.copyButtonNumbered(i + 1);
      // A transcript Button holds only text, so the terminal's button is a filled pill in Ditto's colour.
      // The terminal inverts it under the pointer; a desktop draws its own native button around it.
      children.push(Box({
        flexDirection: "row",
        marginTop: 1,
        children: [Button({
          key: `${COPY_KEY}:${i}`,
          label,
          plain: true,
          onPress: (press) => void copyToClipboard($, block.content, press.surface),
          children: Text({ color: COPY_TEXT_COLOR, backgroundColor: MESSAGE_COLOR, bold: true, children: ` ${label} ` }),
        })],
      }));
    }
    return Box({ flexDirection: "column", children });
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props?.hasSurvey) return next(e);

    const { value } = await $.state.get(STATE);
    const state = value ?? { mood: "idle", lastMessage: text.messages.idle[0] };
    const mood = MOODS[state.mood] ?? MOODS.idle;
    const elements = $.ui.resolve(e);
    const { Box, Text } = elements;

    // Terminal draws the sprite as half-block cells that a timer repaints, Desktop as an animated SVG;
    // ASCII art where neither exists. Other surfaces list Raster too but draw it as an empty fragment,
    // so pick by surface.
    const sprite = drawSprite({ ...state, prop: propFor(state) });
    if (e.surface === "terminal") {
      // An idle action, a change of mood or a turn plays from its first frame. A turn's end does not
      // restart the clock, so Ditto keeps the beat it turned on.
      const turnStarts = state.turn !== undefined && animation.turn !== state.turn;
      if (animation.action !== state.action || animation.transition !== state.transition || turnStarts) animation.tick = 0;
      animation.requestId = e.requestId;
      animation.sprite = sprite;
      animation.action = state.action;
      animation.transition = state.transition;
      animation.turn = state.turn;
    }
    const art = e.surface === "terminal"
      ? [elements.Raster({ key: SPRITE_KEY, ...terminalFrame(sprite, animation.tick) })]
      : elements.Svg
        ? [elements.Svg({ ...sprite.svg, alt: text.alts[state.mood] ?? text.alts.idle })]
        : DITTO_ART.map((line) => Text({ color: "magenta", children: line }));

    // The status line's own figures. The band redraws at least every MESSAGE_MS when the message
    // changes, so the bar stays current without a timer of its own.
    const usage = await $.session.usage().catch(() => undefined);
    const context = usage ? contextParts(usage.context) : undefined;
    const usageItems = usage ? usageParts(usage.rateLimits, usage.cost) : [];
    // The main loop's model as /model shows it; a /model switch shows up on the next redraw.
    const model = await $.session.model().catch(() => undefined);

    // Session facts under a divider, apart from what Ditto says: a dim label, then the value.
    const infoRow = (label, values) =>
      Box({
        flexDirection: "row",
        columnGap: 1,
        children: [Text({ dimColor: true, children: label.padEnd(INFO_LABEL_WIDTH) }), ...values],
      });
    const info = [
      ...(context
        ? [infoRow("Context", [
            ...(context.bar ? [Text({ color: context.color, children: context.bar })] : []),
            Text({ children: context.value }),
          ])]
        : []),
      ...(usageItems.length > 0
        ? [infoRow("Usage", usageItems.flatMap((item, i) => [
            ...(i > 0 ? [Text({ color: "subtle", children: SEPARATOR })] : []),
            Text({ children: item }),
          ]))]
        : []),
      ...(model ? [infoRow("Model", [Text({ children: model })])] : []),
    ];
    return Box({
      flexDirection: "row",
      paddingX: 1,
      children: [
        Box({ flexDirection: "column", children: art }),
        Box({
          flexDirection: "column",
          justifyContent: "center",
          paddingX: 1,
          children: [
            Text({ color: mood.color, bold: true, children: text.moods[state.mood] ?? text.moods.idle }),
            state.announcement
              ? Text({ color: ANNOUNCEMENT_COLOR, bold: true, children: state.announcement })
              : Text({ color: MESSAGE_COLOR, children: String(state.lastMessage ?? text.messages.idle[0]) }),
            ...(info.length > 0 ? [Text({ color: "subtle", children: DIVIDER }), ...info] : []),
          ],
        }),
      ],
    });
  });
}

const COPY_KEY = "ditto-copy";
const COPY_TEXT_COLOR = "#FFFFFF";

// The reply cut after each copy fence's closing line, and what follows the last one if it holds any text.
function splitAfterBlocks(markdown, blocks) {
  const lines = markdown.split("\n");
  const pieces = [];
  let start = 0;
  for (const block of blocks) {
    pieces.push(lines.slice(start, block.closeLine + 1).join("\n").trim());
    start = block.closeLine + 1;
  }
  const rest = lines.slice(start).join("\n").trim();
  if (rest) pieces.push(rest);
  return pieces;
}

// Every closed fence whose info string is `copy`: its contents, and the lines that open and close it.
// A closing fence needs at least as many backticks as its opening one, so a four-backtick `copy` fence
// can hold ordinary ``` code blocks.
function copyBlocks(markdown) {
  const blocks = [];
  let open;
  markdown.split("\n").forEach((line, index) => {
    if (open === undefined) {
      const start = /^ {0,3}(`{3,})\s*copy\s*$/.exec(line);
      if (start) open = { fence: start[1], openLine: index, lines: [] };
      return;
    }
    const end = /^ {0,3}(`{3,})\s*$/.exec(line);
    if (end && end[1].length >= open.fence.length) {
      blocks.push({ content: open.lines.join("\n"), openLine: open.openLine, closeLine: index, fence: open.fence });
      open = undefined;
    } else {
      open.lines.push(line);
    }
  });
  return blocks;
}

// The reply with each copy fence's label numbered as `copy-1`, `copy-2`, ... for the drawing alone.
// One word, since the transcript labels a fence by the first word of its info string.
function numberCopyFences(markdown, blocks) {
  const lines = markdown.split("\n");
  blocks.forEach((block, i) => {
    lines[block.openLine] = `${block.fence}copy-${i + 1}`;
  });
  return lines.join("\n");
}

// How many of the newest transcript rows /ditto copy looks through for a reply with copy fences.
const COPY_SEARCH_ROWS = 20;

// /ditto copy [n]: copies the nth copy fence of the newest reply that has any; the number may be left
// out when there is only one. Answers what the command prints.
async function copyFromLatestReply($, number) {
  const rows = await $.session.messages({ last: COPY_SEARCH_ROWS }).catch(() => []);
  const replies = Array.isArray(rows) ? rows.filter((row) => row.role === "assistant") : [];
  const blocks = replies.map((row) => copyBlocks(String(row.text ?? ""))).findLast((found) => found.length > 0);
  if (blocks === undefined) return text.copyNone;

  const index = number === undefined && blocks.length === 1 ? 1 : Number(number);
  if (!Number.isInteger(index) || index < 1 || index > blocks.length) return text.copyWhich(blocks.length);
  if (!(await copyText($, blocks[index - 1].content))) return text.copyFailed;
  return blocks.length === 1 ? text.copied : text.copiedNumbered(index);
}

async function copyToClipboard($, value, surface) {
  $.ui.toast((await copyText($, value, surface)) ? text.copied : text.copyFailed);
}

// Copies through the surface first. Desktop has no clipboard path of its own yet, so on macOS the host's
// pbcopy takes the text instead; the engine runs on the same machine as the app. Says whether it took.
async function copyText($, value, surface) {
  const { isCopied } = await $.ui.copy({ text: value, surface }).catch(() => ({ isCopied: false }));
  return isCopied || copyWithPbcopy($, value);
}

async function copyWithPbcopy($, value) {
  const { platform } = await $.session.info().catch(() => ({}));
  if (platform !== "macos") return false;
  const result = await $.process.run(["pbcopy"], { stdin: value }).catch(() => undefined);
  return result?.exitCode === 0;
}

// The prop Ditto holds for the tool it last used this turn, while it is thinking or working.
const TOOL_PROPS = { Read: "read", Grep: "search", Glob: "search", Bash: "bash", WebSearch: "web", WebFetch: "web" };

function propFor({ mood, lastTool }) {
  return mood === "thinking" || mood === "working" ? TOOL_PROPS[lastTool] : undefined;
}

// Test commands: pin one mood, or walk through every mood once and then the tools' props.
const DEMO_MS = 3000;
let demoTimer;

async function showMood($, name) {
  demoTimer?.cancel();
  demoTimer = undefined;
  await saveState($, { mood: name }, { refresh: true });
}

// Each prop is shown in a mood that holds it, as if Ditto were using that tool.
const DEMO_PROPS = [
  { mood: "thinking", lastTool: "Read" },
  { mood: "thinking", lastTool: "Grep" },
  { mood: "working", lastTool: "Bash" },
  { mood: "thinking", lastTool: "WebSearch" },
];

async function startDemo($) {
  const steps = [...Object.keys(MOODS).map((mood) => ({ mood, lastTool: undefined })), ...DEMO_PROPS];
  await showMood($, steps[0].mood);
  const step = (i) => {
    demoTimer = $.clock.after(DEMO_MS, () => {
      if (i < steps.length) {
        void saveState($, steps[i]);
        step(i + 1);
      } else {
        void saveState($, { mood: "idle", lastTool: undefined });
        demoTimer = undefined;
      }
    });
  };
  step(1);
}

// Box-drawing and block characters, which every terminal draws one cell wide.
const DIVIDER = "─".repeat(30);
const SEPARATOR = "│";
const INFO_LABEL_WIDTH = "Context".length;
const CONTEXT_BAR_CELLS = 10;
const CONTEXT_WARN_PERCENT = 70;
const CONTEXT_FULL_PERCENT = 85;

// Short names for the rate-limit windows; a window the list does not know keeps its own name.
const LIMIT_NAMES = { five_hour: "5h", seven_day: "7d", spend_limit: "spend" };

// The rate-limit windows as percentages, then the session's cost, for one line. An account with no
// plan limits has no windows (nor does any session before its first response), so it shows the cost alone.
function usageParts(rateLimits, cost) {
  const parts = (rateLimits ?? []).map(limit => `${LIMIT_NAMES[limit.kind] ?? limit.kind} ${limit.percentUsed}%`);
  if (cost) parts.push(`$${cost.usd.toFixed(2)}`);
  return parts;
}

function formatTokens(tokens) {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

// The bar and the figures of the context line. A fresh or just-compacted session has no reading
// until its next response, so it has no bar.
function contextParts(context) {
  if (context?.percent === undefined || context.tokens === undefined) {
    return { value: text.contextEmpty };
  }
  const percent = Math.min(100, Math.max(0, context.percent));
  const filled = Math.round((percent / 100) * CONTEXT_BAR_CELLS);
  return {
    bar: "█".repeat(filled) + "░".repeat(CONTEXT_BAR_CELLS - filled),
    color: percent >= CONTEXT_FULL_PERCENT ? "error" : percent >= CONTEXT_WARN_PERCENT ? "warning" : "success",
    value: `${percent}% (${formatTokens(context.tokens)} / ${formatTokens(context.window)})`,
  };
}

// Repaints only the sprite's cells each frame, without redrawing the band.
function startAnimation($) {
  $.clock.every(FRAME_MS, () => void stepAnimation($));
}

async function stepAnimation($) {
  if (animation.requestId === undefined) return;
  animation.tick += 1;
  const sprite = animation.sprite ?? drawSprite({ mood: "idle" });
  // A blit that fails outright stops the animation as a refused one does, until the band is drawn again.
  const result = await $.ui
    .blit({ requestId: animation.requestId, key: SPRITE_KEY, ...terminalFrame(sprite, animation.tick) })
    .catch(() => ({ deny: "blit failed" }));
  if (result.deny !== undefined) animation.requestId = undefined;
}

// Picks a message for the mood, never the one on screen, so the line visibly changes.
function randomMessage(mood, current) {
  const choices = text.messages[mood].filter((message) => message !== current);
  return choices[Math.floor(Math.random() * choices.length)];
}

// A skill run is announced in the message's place for a while, the way a Pokémon battle names a move,
// in the theme's accent colour so it stands apart from Ditto's usual lines.
const ANNOUNCEMENT_MS = 10000;
const ANNOUNCEMENT_COLOR = "claude";
let announcementTimer;

async function announceSkill($, skill) {
  // A plugin skill is named "plugin:skill"; the skill's own name is enough here.
  const name = skill.split(":").pop();
  announcementTimer?.cancel();
  await saveState($, { announcement: text.skillUsed(name) });
  announcementTimer = $.clock.after(ANNOUNCEMENT_MS, () => void saveState($, { announcement: undefined }));
}

// After a finished turn Ditto celebrates for a while, then waits again. A turn that starts in the
// meantime has changed the mood, so the timer leaves it alone.
const DONE_MS = 10000;
let idleTimer;

function scheduleIdle($) {
  idleTimer?.cancel();
  idleTimer = $.clock.after(DONE_MS, async () => {
    const { value } = await $.state.get(STATE);
    if (value?.mood === "done") await saveState($, { mood: "idle" });
  });
}

// How long one message stays before Ditto says another one for the same mood.
const MESSAGE_MS = 5000;
let messageTimer;

// A new message only when the mood changes (or `refresh`), so a run of tool calls does not flicker it.
// Each new message schedules the next one, so the line keeps changing while the mood stays.
async function saveState($, patch, { refresh = false } = {}) {
  const { value: previous } = await $.state.get(STATE);
  const mood = patch.mood ?? previous?.mood ?? "idle";
  const keep = !refresh && previous?.mood === mood && previous?.lastMessage;
  // A reload drops the module's timers, so Ditto starts waiting over even when it was idle already.
  const startsIdle = mood === "idle" && (previous?.mood !== "idle" || !idleActions.running);
  // A new mood melts in from the old one. One that comes while a change still plays just becomes what
  // Ditto wells up into, so a burst of tool calls does not keep it melting.
  const startsTransition = previous?.mood !== undefined && previous.mood !== mood && !previous.transition;
  await $.state.set(STATE, {
    ...(previous ?? {}),
    ...patch,
    mood,
    ...(startsTransition ? { transition: previous.mood } : {}),
    ...(mood !== "idle" || startsIdle ? { action: undefined } : {}),
    lastMessage: keep ? previous.lastMessage : randomMessage(mood, previous?.lastMessage),
  });
  if (!keep) {
    messageTimer?.cancel();
    messageTimer = $.clock.after(MESSAGE_MS, () => void saveState($, {}, { refresh: true }));
  }
  if (startsTransition) {
    transitionTimer?.cancel();
    transitionTimer = $.clock.after(TRANSITION_MS, () => void saveState($, { transition: undefined }));
  }
  if (startsIdle) startIdleActions($);
  else if (mood !== "idle") stopIdleActions();
}

let transitionTimer;

// While idle Ditto blinks, and every so often does one short action. After a minute it turns to stone
// and sleeps until the mood changes.
const IDLE_ACTION_MIN_MS = 3000;
const IDLE_ACTION_MAX_MS = 5000;
const SLEEP_AFTER_MS = 60000;
const SLEEP_ACTION = "sleep";
// Ditto turns into a stone as it falls asleep, the way it hides from attack, then sleeps as one.
const FALL_ASLEEP_ACTION = "petrify";
const ASLEEP = new Set([FALL_ASLEEP_ACTION, SLEEP_ACTION]);
const SHORT_ACTIONS = Object.keys(IDLE_ACTIONS).filter((name) => !IDLE_ACTIONS[name].loops && !ASLEEP.has(name));
const idleActions = { running: false, elapsed: 0, timer: undefined };

function startIdleActions($) {
  stopIdleActions();
  idleActions.running = true;
  idleActions.elapsed = 0;
  scheduleIdleAction($);
}

function stopIdleActions() {
  idleActions.timer?.cancel();
  idleActions.timer = undefined;
  idleActions.running = false;
}

function scheduleIdleAction($) {
  const wait = randomBetween(IDLE_ACTION_MIN_MS, IDLE_ACTION_MAX_MS);
  if (idleActions.elapsed + wait >= SLEEP_AFTER_MS) {
    // The last action may end past the minute, and then Ditto falls asleep right away.
    const left = Math.max(0, SLEEP_AFTER_MS - idleActions.elapsed);
    idleActions.timer = $.clock.after(left, async () => {
      await saveState($, { action: FALL_ASLEEP_ACTION });
      const length = IDLE_ACTIONS[FALL_ASLEEP_ACTION].sequence.length * FRAME_MS;
      idleActions.timer = $.clock.after(length, () => void saveState($, { action: SLEEP_ACTION }));
    });
    return;
  }
  idleActions.timer = $.clock.after(wait, async () => {
    const name = SHORT_ACTIONS[Math.floor(Math.random() * SHORT_ACTIONS.length)];
    const length = IDLE_ACTIONS[name].sequence.length * FRAME_MS;
    idleActions.elapsed += wait + length;
    await saveState($, { action: name });
    idleActions.timer = $.clock.after(length, async () => {
      await saveState($, { action: undefined });
      scheduleIdleAction($);
    });
  });
}

// In every mood Ditto now and then glances one way and back, and once in a while turns around. A sleeping
// Ditto keeps still, and the timers carry on so it looks around again once it wakes. Ditto turns only
// between idle actions and changes of mood, so a turn never cuts one short.
const GAZE_MIN_MS = 4000;
const GAZE_MAX_MS = 8000;
const TURN_MIN_MS = 15000;
const TURN_MAX_MS = 30000;
const GLANCES = ["left", "right", "up"];
let gazeTimer;
let turnTimer;
let turnEndTimer;

function startLooking($) {
  gazeTimer?.cancel();
  turnTimer?.cancel();
  scheduleGaze($);
  scheduleTurn($);
}

function scheduleGaze($) {
  gazeTimer = $.clock.after(randomBetween(GAZE_MIN_MS, GAZE_MAX_MS), async () => {
    const { value } = await $.state.get(STATE);
    const looking = value?.gaze && value.gaze !== "center";
    if (!ASLEEP.has(value?.action)) {
      await saveState($, { gaze: looking ? "center" : GLANCES[Math.floor(Math.random() * GLANCES.length)] });
    }
    scheduleGaze($);
  });
}

function scheduleTurn($) {
  turnTimer = $.clock.after(randomBetween(TURN_MIN_MS, TURN_MAX_MS), async () => {
    const { value } = await $.state.get(STATE);
    if (!value?.action && !value?.transition) {
      const facing = value?.facing ?? "left";
      await saveState($, { facing: facing === "right" ? "left" : "right", turn: facing });
      turnEndTimer?.cancel();
      turnEndTimer = $.clock.after(TURN_MS, () => void saveState($, { turn: undefined }));
    }
    scheduleTurn($);
  });
}

function randomBetween(min, max) {
  return Math.round(min + Math.random() * (max - min));
}

// Korean when Claude Code's own `language` setting names Korean, English when it names any other language.
// Most people never set it, so then the system's locale decides. A language picked in the options wins.
async function resolveLanguage($, option) {
  if (option === "ko" || option === "en") return option;
  const setting = await $.settings.read({ key: "language" }).catch(() => undefined);
  if (typeof setting === "string" && setting.trim()) {
    return /^(ko|korean|한국)/i.test(setting.trim()) ? "ko" : "en";
  }
  // A terminal often leaves LANG unset or at C, and an app started from the dock has no LANG at all.
  const lang = await $.env.get("LANG").catch(() => undefined);
  const locale = lang && !/^(C|POSIX)\b/.test(lang) ? lang : Intl.DateTimeFormat().resolvedOptions().locale;
  return String(locale ?? "").toLowerCase().startsWith("ko") ? "ko" : "en";
}

// Saves the option as the /config menu would, so it holds in later sessions too. The change reloads the
// module with the new options, and the next session.start picks the language again.
async function setLanguageOption($, value) {
  const rows = await $.config.list();
  const row = rows.find((candidate) => candidate.provider.plugin.split("@")[0] === "ditto" && candidate.key.endsWith(".language"));
  if (!row) return { deny: "language row not found" };
  return $.config.set({ key: row.key, value });
}
