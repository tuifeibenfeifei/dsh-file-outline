/**
 * dsh-file-outline — a structural map of large files for the agent.
 *
 * Host-only plugin, no Client half. Every registered tool is read-only,
 * deterministic, streaming, and free of LLM calls: it tells the model what a
 * file is made of and where each part lives, instead of making search faster or
 * reading the whole file into context.
 */
import { renderDigest, renderFileCard, renderIndex, renderKeywordOutline, renderOutline } from './lib/render.js'
import { assertReadableFile, resolveInside } from './lib/path.js'
import { appendNote, createPressureTracker } from './lib/pressure.js'
import { buildContextBundle } from './lib/context-bundle.js'
import {
  OutlineError,
  classify,
  collectCard,
  compileMatcher,
  detectEncoding,
  digestRange,
  estimateTokens,
  findById,
  findIdInBody,
  findSections,
  scanStructure,
} from './lib/engine.js'

export const name = 'dsh-file-outline'
export const inject = ['tools']

const OUTLINE_NAME = 'outline'
const CARD_NAME = 'file_card'
const DIGEST_NAME = 'digest'
const CONTEXT_NAME = 'session_context'

const CONTEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    group: {
      type: 'string',
      description: 'Group name under .dsh-tree. Omit it once to see the available groups.',
    },
    budget: {
      type: 'integer',
      description: 'Token ceiling for the whole bundle (500–6000). Default 6000. Each document gets half; over-budget documents keep their headings and are cut with an explicit note.',
    },
    include_transcripts: {
      type: 'boolean',
      description: 'Also mention where the pre-compaction transcript backups live. Default true.',
    },
  },
  required: [],
}

const CONTEXT_DESCRIPTION =
  'Load what this task already decided, before you answer. One call returns up to three documents for the group: '
  + 'tasks.md (what to do, what is in progress, what is done), iron.md (how earlier tasks were reasoned, what was tried and rejected, which files each one touched), '
  + 'and summary.md (what this group finished and why it decided that way). '
  + 'Call this at the start of a task, and whenever the user refers to earlier work, so you extend what exists instead of rebuilding it. '
  + 'An empty tasks.md does NOT mean the group has done nothing: the record is often in summary.md. '
  + 'It reads the files verbatim and never summarises them. '
  + 'Omit group to list the available groups first.'

const DIGEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File inside the workspace: relative to it, or absolute under it.' },
    mode: {
      type: 'string',
      enum: ['headings-only'],
      description: 'Set to "headings-only" to return just the index: every heading with its line number and business ID, no body text. This is the cheapest way to see what a file contains before reading any of it. Omit mode to read content.',
    },
    id: {
      type: 'string',
      description: 'Business identifier defined in a heading, e.g. "L-02" or "T-07". Returns that entry from its heading to the next heading of the same or higher level. Matched on word boundaries, so "L-02" never matches "L-020". A heading match wins over a body mention; when only body mentions exist, the owning section is returned and labelled as a reference. Provide one of id, section, or lines.',
    },
    section: {
      type: 'string',
      description: 'Heading title, matched exactly first then as a substring. When several headings share the name, all are candidates and section_index picks one. Provide one of id, section, or lines.',
    },
    section_index: {
      type: 'integer',
      description: 'Which match to use when id or section matches more than one heading (0-based, default 0). Ignored when there is only one match.',
    },
    lines: {
      type: 'string',
      description: 'Line range as "START-END", 1-based and inclusive, e.g. "2100-2600". Provide one of id, section, or lines.',
    },
    budget: {
      type: 'integer',
      description: 'Token ceiling for the returned text (200-20000). Default 3000. The tool stops before exceeding it and reports how many lines remain.',
    },
    depth: {
      type: 'integer',
      description: 'With mode="headings-only", the deepest heading level to list (1-6, default 6).',
    },
    max_items: {
      type: 'integer',
      description: 'With mode="headings-only", the maximum entries to list (1-1000, default 500). The remainder is reported, never silently dropped.',
    },
  },
  required: ['path'],
}

const DIGEST_DESCRIPTION =
  'Read a file within a token budget and say exactly what was left out, or list its index without any body text. '
  + 'Three ways in: mode="headings-only" returns every heading with its line number and business ID (the cheapest first look at a long document); id="L-02" returns the entry that ID defines; section/lines read a range. '
  + 'A reading call returns the requested range reduced to what fits, the actual line range covered, the estimated token cost, the version fingerprint, and the exact lines= value that continues from there. '
  + 'When several headings share a name, section_index selects one; prefer id when the document numbers its entries. '
  + 'Cut points prefer blank lines so the text does not stop mid-sentence. '
  + 'Prefer the built-in read when you want a small file whole or an exact unbudgeted range.'

/**
 * Parse a "START-END" line range.
 * @param {unknown} value caller's string
 * @returns {{from: number, to: number}} the range
 */
function parseLines(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OutlineError('LINES_REQUIRED', 'lines is required when section is not given; use the form "START-END", e.g. "2100-2600".')
  }
  const match = /^\s*(\d+)\s*[-–—]\s*(\d+)\s*$/.exec(value)
  if (!match) {
    throw new OutlineError('BAD_LINES', `cannot parse lines="${value}"; use the form "START-END", e.g. "2100-2600".`)
  }
  const from = Number(match[1])
  const to = Number(match[2])
  if (from < 1) throw new OutlineError('BAD_LINES', 'lines start must be 1 or greater.')
  if (to < from) throw new OutlineError('BAD_LINES', `lines end (${to}) is before its start (${from}).`)
  return { from, to }
}

/**
 * Run one digest call.
 * @param {object} ctx plugin context
 * @param {object} args model arguments
 * @param {object} exec tool run context
 * @returns {Promise<object>} structured digest plus rendered text
 */
async function executeDigest(ctx, args, exec, note = '') {
  const raw = args && typeof args === 'object' ? args : {}
  const workingDirectory = ctx.get('workingDirectory')
  if (!workingDirectory) {
    throw new Error('workingDirectory service is unavailable; cannot confirm the workspace root')
  }
  const root = await workingDirectory.ensure(exec.agent, exec.signal)
  const absolute = resolveInside(root, raw.path)
  await assertReadableFile(absolute)

  const budget = clampInt(raw.budget, 3000, 200, 20000)
  const { decoder } = await detectEncoding(absolute)

  const mode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : ''
  if (mode !== '' && mode !== 'headings-only' && mode !== 'headings') {
    throw new OutlineError(
      'BAD_MODE',
      `unknown mode "${raw.mode}"; the only supported value is "headings-only". Omit mode to read a range.`,
    )
  }

  // Index layer: headings only, no body. This is the cheapest possible look.
  if (mode === 'headings-only' || mode === 'headings') {
    const scan = await scanStructure(absolute)
    const text = renderIndex(scan, {
      depth: clampInt(raw.depth, 6, 1, 6),
      maxItems: clampInt(raw.max_items, 500, 1, 1000),
    })
    return {
      path: absolute,
      mode: 'headings-only',
      headingTotal: scan.headings.length,
      rev: scan.rev,
      bytes: scan.bytes,
      totalLines: scan.lines,
      tokens: estimateTokens(text),
      text: appendNote(text, note),
    }
  }

  let from
  let to
  let sectionTitle
  let matchedId

  if (typeof raw.id === 'string' && raw.id.trim() !== '') {
    const wanted = raw.id.trim()
    const scan = await scanStructure(absolute)
    const hits = findById(scan.headings, wanted)
    if (hits.length > 0) {
      const index = clampInt(raw.section_index, 0, 0, hits.length - 1)
      const hit = hits[index]
      from = hit.heading.line
      to = hit.heading.endLine
      sectionTitle = hit.heading.title
      matchedId = wanted
    } else {
      // No heading names this ID, so report the first body reference instead of
      // pretending the entry does not exist.
      const line = await findIdInBody(absolute, decoder, wanted, [])
      if (line === null) {
        throw new OutlineError(
          'ID_NOT_FOUND',
          `"${wanted}" does not appear in this file. Run digest(path, mode="headings-only") to see the available entries.`,
        )
      }
      const scanForLine = scan.headings.filter((h) => h.line <= line)
      const owner = scanForLine[scanForLine.length - 1]
      from = owner ? owner.line : line
      to = owner ? owner.endLine : line
      matchedId = wanted
      sectionTitle = owner ? `${owner.title} (body reference to ${wanted})` : `body reference to ${wanted}`
    }
  } else if (typeof raw.section === 'string' && raw.section.trim() !== '') {
    const wanted = raw.section.trim()
    const scan = await scanStructure(absolute)
    const hits = findSections(scan.headings, wanted)
    if (hits.length === 0) {
      throw new OutlineError(
        'SECTION_NOT_FOUND',
        `no heading matches "${wanted}". Run digest(path, mode="headings-only") to list the available sections.`,
      )
    }
    const index = clampInt(raw.section_index, 0, 0, hits.length - 1)
    const found = hits[index]
    from = found.line
    to = found.endLine
    sectionTitle = hits.length > 1 ? `${found.title} (${index + 1}/${hits.length})` : found.title
  } else {
    const range = parseLines(raw.lines)
    from = range.from
    to = range.to
  }

  const result = await digestRange(absolute, decoder, from, to, budget)
  const scanForRev = await scanStructure(absolute)
  result.rev = scanForRev.rev
  result.bytes = scanForRev.bytes
  const text = renderDigest(result, absolute)

  return {
    path: absolute,
    mode: 'read',
    ...(sectionTitle ? { section: sectionTitle } : {}),
    ...(matchedId ? { id: matchedId } : {}),
    rev: scanForRev.rev,
    requestedFrom: from,
    requestedTo: result.to,
    startLine: result.startLine,
    endLine: result.endLine,
    returnedLines: result.returnedLines,
    remainingLines: result.remainingLines,
    totalLines: result.totalLines,
    tokens: result.tokens,
    budget,
    truncated: result.remainingLines > 0 || result.tokens > budget,
    text: appendNote(text, note),
  }
}

const CARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File inside the workspace: relative to it, or absolute under it.' },
    max_headings: { type: 'integer', description: 'Maximum heading entries (1–1000). Default 200. The remainder is reported as omitted, with per-level truncation.' },
    depth: { type: 'integer', description: 'Deepest heading level to show (1–6). Default 3.' },
    head_lines: { type: 'integer', description: 'Opening sample lines (0–100). Default 20. Each line is clipped to 200 characters.' },
    tail_lines: { type: 'integer', description: 'Closing sample lines (0–100). Default 20. Each line is clipped to 200 characters.' },
  },
  required: ['path'],
}

const CARD_DESCRIPTION =
  'Identify one text file before reading it: byte size, line count, encoding, size tier, modified time, plus its heading skeleton and a short head/tail sample. '
  + 'It never returns body text beyond those clipped samples. '
  + 'Use it first when you do not know what a file is; use outline when you want the full tree or a keyword search, and digest to read a section. '
  + 'For a file with no Markdown headings it falls back to paragraph openers and repeated line prefixes instead of inventing structure. '
  + 'Binary files (PDF, Office, images, archives) are refused with the reader to use instead.'

/**
 * Run one file_card call.
 * @param {object} ctx plugin context
 * @param {object} args model arguments
 * @param {object} exec tool run context
 * @returns {Promise<object>} structured card plus rendered text
 */
async function executeCard(ctx, args, exec, note = '') {
  const raw = args && typeof args === 'object' ? args : {}
  const workingDirectory = ctx.get('workingDirectory')
  if (!workingDirectory) {
    throw new Error('workingDirectory service is unavailable; cannot confirm the workspace root')
  }
  const root = await workingDirectory.ensure(exec.agent, exec.signal)
  const absolute = resolveInside(root, raw.path)
  await assertReadableFile(absolute)

  const maxHeadings = clampInt(raw.max_headings, 200, 1, 1000)
  const depth = clampInt(raw.depth, 3, 1, 6)
  const headLines = clampInt(raw.head_lines, 20, 0, 100)
  const tailLines = clampInt(raw.tail_lines, 20, 0, 100)

  const card = await collectCard(absolute, { headLines, tailLines })
  const text = renderFileCard(card, { maxHeadings, depth })

  return {
    path: card.path,
    bytes: card.bytes,
    lines: card.lines,
    encoding: card.encoding,
    rev: card.rev,
    sizeTier: classify(card.bytes).tier,
    headingTotal: card.headings.length,
    hasStructure: card.headings.length > 0,
    degraded: card.degraded !== null,
    truncated: text.includes('… output truncated:'),
    text: appendNote(text, note),
  }
}

const OUTLINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'File inside the workspace: relative to it, or absolute under it.' },
    keyword: {
      type: 'string',
      description: 'Optional. When set, return where this keyword occurs by section instead of the bare heading tree. Matched as a regular expression unless literal=true. Only line counts per section are returned, never the matching lines — use the built-in search tool for the text itself.',
    },
    literal: {
      type: 'boolean',
      description: 'Treat keyword as literal text instead of a regular expression. Default false.',
    },
    case_sensitive: {
      type: 'boolean',
      description: 'Match keyword case-sensitively. Default false.',
    },
    depth: {
      type: 'integer',
      description: 'Deepest heading level to show (1–6). Default 2 without a keyword, 6 with one; raise to 6 for every nested section.',
    },
    max_items: {
      type: 'integer',
      description: 'Maximum entries returned (1–500). Default 100. When exceeded, the remainder is reported, not silently dropped.',
    },
  },
  required: ['path'],
}

const OUTLINE_DESCRIPTION =
  'Map one large text file before reading it: returns its Markdown heading tree with each section\'s line range, its size tier, and how to read a chosen section next. '
  + 'With keyword, it instead reports which sections contain that keyword, how densely, and which section to read first. '
  + 'Use it when a file is too big to read whole or when you do not yet know what it contains. '
  + 'It never returns body text. Prefer the built-in read for files under 10 KB. '
  + 'Binary files (PDF, Office, images, archives) are refused with the reader to use instead. '
  + 'For a plain-text file with no headings, it says so instead of inventing structure.'

/**
 * Clamp an integer argument into a range, falling back to a default.
 * @param {unknown} value caller value
 * @param {number} fallback default when absent or not a number
 * @param {number} min inclusive lower bound
 * @param {number} max inclusive upper bound
 * @returns {number} the clamped integer
 */
function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * Run one outline call.
 * @param {object} ctx plugin context
 * @param {object} args model arguments
 * @param {object} exec tool run context, carrying the calling agent and signal
 * @returns {Promise<object>} structured outline plus rendered text
 */
async function executeOutline(ctx, args, exec, note = '') {
  const raw = args && typeof args === 'object' ? args : {}
  const workingDirectory = ctx.get('workingDirectory')
  if (!workingDirectory) {
    throw new Error('workingDirectory service is unavailable; cannot confirm the workspace root')
  }
  const root = await workingDirectory.ensure(exec.agent, exec.signal)
  const absolute = resolveInside(root, raw.path)
  await assertReadableFile(absolute)

  const keyword = typeof raw.keyword === 'string' && raw.keyword.trim() !== '' ? raw.keyword : null
  const depth = clampInt(raw.depth, keyword ? 6 : 2, 1, 6)
  const maxItems = clampInt(raw.max_items, 100, 1, 500)

  const matcher = keyword
    ? compileMatcher(keyword, { literal: raw.literal === true, caseSensitive: raw.case_sensitive === true })
    : null
  const scan = await scanStructure(absolute, { matcher })

  const isKeywordMode = keyword !== null
  const text = isKeywordMode
    ? renderKeywordOutline(scan, { keyword, depth, maxItems })
    : renderOutline(scan, { depth, maxItems })

  return {
    path: scan.path,
    bytes: scan.bytes,
    lines: scan.lines,
    encoding: scan.encoding,
    rev: scan.rev,
    mode: isKeywordMode ? 'keyword' : 'structure',
    ...(isKeywordMode ? { keyword, keywordHits: scan.keywordHits } : {}),
    depth,
    headingTotal: scan.headings.length,
    headingCounts: countLevels(scan.headings, depth),
    truncated: text.includes('… output truncated:'),
    text: appendNote(text, note),
  }
}

/**
 * Count headings per level up to `depth`.
 * @param {Array<object>} headings scanned headings
 * @param {number} depth deepest level counted
 * @returns {Record<string, number>} counts keyed `h1`…`h6`
 */
function countLevels(headings, depth) {
  const counts = {}
  for (let level = 1; level <= depth; level += 1) {
    counts[`h${level}`] = headings.filter((h) => h.level === level).length
  }
  return counts
}

const TOOL_DEFINITION = {
  name: OUTLINE_NAME,
  description: OUTLINE_DESCRIPTION,
  parameters: OUTLINE_SCHEMA,
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute path that was scanned.' },
        bytes: { type: 'integer', description: 'File size in bytes.' },
        lines: { type: 'integer', description: 'Total line count.' },
        encoding: { type: 'string', description: 'Detected text encoding.' },
        rev: { type: 'string', description: 'Version fingerprint: <ISO time>-<lines>-<bytes>.' },
        mode: { type: 'string', enum: ['structure', 'keyword'], description: 'Which report was produced.' },
        keyword: { type: 'string', description: 'Keyword used, in keyword mode.' },
        keywordHits: { type: 'integer', description: 'Matching lines outside code fences, in keyword mode.' },
        depth: { type: 'integer', description: 'Depth actually used.' },
        headingTotal: { type: 'integer', description: 'Headings found at any level, outside code fences.' },
        headingCounts: { type: 'object', description: 'Headings per level, up to depth.' },
        truncated: { type: 'boolean', description: 'Whether the entry list or the text hit a limit.' },
        text: { type: 'string', description: 'The rendered outline the model reads.' },
      },
      required: ['path', 'bytes', 'lines', 'encoding', 'text'],
    },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
}

/**
 * Register the file_card tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 */
function registerCard(ctx, noteFor) {
  const definition = {
    name: CARD_NAME,
    description: CARD_DESCRIPTION,
    parameters: CARD_SCHEMA,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute path that was scanned.' },
          bytes: { type: 'integer', description: 'File size in bytes.' },
          lines: { type: 'integer', description: 'Total line count.' },
          encoding: { type: 'string', description: 'Detected text encoding.' },
          rev: { type: 'string', description: 'Version fingerprint: <ISO time>-<lines>-<bytes>.' },
          sizeTier: { type: 'string', description: 'Size classification, e.g. "huge (>10 MB)".' },
          headingTotal: { type: 'integer', description: 'Markdown headings found.' },
          hasStructure: { type: 'boolean', description: 'Whether the file has any Markdown headings.' },
          degraded: { type: 'boolean', description: 'Whether paragraph/prefix fallback was used.' },
          truncated: { type: 'boolean', description: 'Whether the rendered text hit a limit.' },
          text: { type: 'string', description: 'The rendered card the model reads.' },
        },
        required: ['path', 'bytes', 'lines', 'encoding', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeCard(ctx, args, exec, noteFor(exec)),
  }
  return ctx.tools.register(definition)
}

/**
 * Register the digest tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @returns {() => void} disposer
 */
function registerDigest(ctx, noteFor) {
  return ctx.tools.register({
    name: DIGEST_NAME,
    description: DIGEST_DESCRIPTION,
    parameters: DIGEST_SCHEMA,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute path that was read.' },
          mode: { type: 'string', enum: ['headings-only', 'read'], description: 'Which report was produced.' },
          section: { type: 'string', description: 'Matched heading title, when section or id was used.' },
          id: { type: 'string', description: 'Business identifier that was resolved, when id was used.' },
          rev: { type: 'string', description: 'Version fingerprint: <ISO time>-<lines>-<bytes>.' },
          bytes: { type: 'integer', description: 'File size in bytes.' },
          headingTotal: { type: 'integer', description: 'Headings found, in index mode.' },
          depth: { type: 'integer', description: 'Depth used, in index mode.' },
          requestedFrom: { type: 'integer', description: 'First line requested.' },
          requestedTo: { type: 'integer', description: 'Last line requested, clamped to the file.' },
          startLine: { type: 'integer', description: 'First line actually returned.' },
          endLine: { type: 'integer', description: 'Last line actually returned.' },
          returnedLines: { type: 'integer', description: 'How many lines were returned.' },
          remainingLines: { type: 'integer', description: 'How many lines of the request were left out.' },
          totalLines: { type: 'integer', description: 'Total lines in the file.' },
          tokens: { type: 'integer', description: 'Estimated tokens in the returned text.' },
          budget: { type: 'integer', description: 'Token ceiling that was applied.' },
          truncated: { type: 'boolean', description: 'Whether anything was left out.' },
          text: { type: 'string', description: 'The rendered digest the model reads.' },
        },
        required: ['path', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeDigest(ctx, args, exec, noteFor(exec)),
  })
}

/**
 * Register the outline tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {(exec: object) => string} noteFor pressure note lookup
 * @returns {() => void} disposer
 */
function registerOutline(ctx, noteFor) {
  return ctx.tools.register({
    ...TOOL_DEFINITION,
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeOutline(ctx, args, exec, noteFor(exec)),
  })
}

/**
 * Run one session_context call.
 * @param {object} ctx plugin context
 * @param {object} args model arguments
 * @param {object} exec tool run context
 * @param {string} note pressure note for this call
 * @returns {Promise<object>} structured bundle plus rendered text
 */
async function executeContext(ctx, args, exec, note = '') {
  const raw = args && typeof args === 'object' ? args : {}
  const workingDirectory = ctx.get('workingDirectory')
  if (!workingDirectory) {
    throw new Error('workingDirectory service is unavailable; cannot confirm the workspace root')
  }
  const root = await workingDirectory.ensure(exec.agent, exec.signal)
  const group = typeof raw.group === 'string' && raw.group.trim() !== '' ? raw.group.trim() : undefined
  const budget = clampInt(raw.budget, 6000, 500, 6000)
  const includeTranscripts = raw.include_transcripts !== false

  const bundle = await buildContextBundle(root, { group, budget, includeTranscripts })

  return {
    ok: bundle.ok,
    ...(bundle.group ? { group: bundle.group } : {}),
    ...(bundle.reason ? { reason: bundle.reason } : {}),
    ...(bundle.groups ? { groups: bundle.groups } : {}),
    hasTasks: bundle.hasTasks ?? false,
    hasIron: bundle.hasIron ?? false,
    hasSummary: bundle.hasSummary ?? false,
    tasksTruncated: bundle.tasksTruncated ?? false,
    ironTruncated: bundle.ironTruncated ?? false,
    summaryTruncated: bundle.summaryTruncated ?? false,
    tokens: bundle.tokens ?? 0,
    text: appendNote(bundle.text, note),
  }
}

/**
 * Register the session_context tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {(exec: object) => string} noteFor pressure note lookup
 * @returns {() => void} disposer
 */
function registerContext(ctx, noteFor) {
  return ctx.tools.register({
    name: CONTEXT_NAME,
    description: CONTEXT_DESCRIPTION,
    parameters: CONTEXT_SCHEMA,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'Whether a bundle was produced.' },
          group: { type: 'string', description: 'Group that was loaded.' },
          reason: { type: 'string', description: 'Why no bundle was produced, when ok is false.' },
          groups: { type: 'array', items: { type: 'string' }, description: 'Available group names.' },
          hasTasks: { type: 'boolean', description: 'Whether tasks.md existed.' },
          hasIron: { type: 'boolean', description: 'Whether iron.md existed.' },
          hasSummary: { type: 'boolean', description: 'Whether summary.md existed.' },
          tasksTruncated: { type: 'boolean', description: 'Whether tasks.md was cut for budget.' },
          ironTruncated: { type: 'boolean', description: 'Whether iron.md was cut for budget.' },
          summaryTruncated: { type: 'boolean', description: 'Whether summary.md was cut for budget.' },
          tokens: { type: 'integer', description: 'Estimated tokens in the returned text.' },
          text: { type: 'string', description: 'The rendered bundle the model reads.' },
        },
        required: ['ok', 'tokens', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    execute: (args, exec) => executeContext(ctx, args, exec, noteFor(exec)),
  })
}

/**
 * Register every tool in this plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 */
export function apply(ctx) {
  const tracker = createPressureTracker()

  // A tool only receives an agent id, while the token meter needs the session
  // object, so keep a map from session events and look it up per call.
  ctx.effect(() => {
    const onSessionEvent = (session, event) => tracker.observe(session, event)
    ctx.on('session/event', onSessionEvent)
    return () => ctx.off('session/event', onSessionEvent)
  }, 'file-outline: session tracking')

  ctx.effect(() => {
    const note = (exec) => tracker.line(ctx, exec?.agent?.id)
    const disposeOutline = registerOutline(ctx, note)
    const disposeCard = registerCard(ctx, note)
    const disposeDigest = registerDigest(ctx, note)
    const disposeContext = registerContext(ctx, note)
    return () => {
      disposeOutline()
      disposeCard()
      disposeDigest()
      disposeContext()
    }
  }, 'file-outline tools')
}

export { scanStructure, renderOutline }
