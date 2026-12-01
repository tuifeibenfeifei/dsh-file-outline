/**
 * session_context — 一次调用把 tasks.md 和 iron.md 一起交给模型。
 *
 * 为什么要有这个工具：
 *   模型不会自觉地读文档。让它分两次调 digest，实际很少发生；
 *   合成一次调用能显著降低“干脆不读”的概率，而且返回内容是结构化好的，
 *   比让模型自己拼两段 markdown 更省 token。
 *
 * 工具只读：读两个文件，按预算截断，不做任何总结或改写。
 *
 * @module dsh-file-outline/lib/context-bundle
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { estimateTokens, formatBytes, group } from './engine.js'

/** 一次返回的硬上界，避免把两份长文档整个塞进上下文。 */
export const BUNDLE_LIMIT = 6000

/**
 * 读一个文件，不存在时返回空串。
 * @param {string} file 绝对路径
 * @returns {Promise<string>} 内容
 */
async function readIfExists(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 找到工作区里所有带文档的分组。
 * @param {string} root 工作区绝对路径
 * @returns {Promise<Array<{name: string, dir: string, hasTasks: boolean, hasIron: boolean}>>} 分组列表
 */
export async function listGroups(root) {
  const treeDir = path.join(root, '.dsh-tree')
  let names = []
  try {
    names = await fsp.readdir(treeDir)
  } catch {
    return []
  }
  const out = []
  for (const name of names.sort()) {
    const dir = path.join(treeDir, name)
    let stat
    try {
      stat = await fsp.stat(dir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    const hasTasks = fs.existsSync(path.join(dir, 'tasks.md'))
    const hasIron = fs.existsSync(path.join(dir, 'iron.md'))
    // 有分组只有 summary.md 而没有 tasks/iron（实测 RulesPlugin、DraftPlugin
    // 等处都是这种状态），漏掉它会让调用方以为这个分组什么都没做过。
    const hasSummary = fs.existsSync(path.join(dir, 'summary.md'))
    if (hasTasks || hasIron || hasSummary) out.push({ name, dir, hasTasks, hasIron, hasSummary })
  }
  return out
}

/**
 * 把一段 Markdown 压到预算内：保留标题和小节名，正文截断。
 *
 * 目标不是“看懂全文”，而是让模型知道这里有什么、值不值得再深读。
 *
 * @param {string} text 原文
 * @param {number} budget token 上限
 * @returns {{text: string, truncated: boolean, omittedChars: number}} 压缩结果
 */
export function squeeze(text, budget) {
  const trimmed = text.trim()
  if (trimmed === '') return { text: '', truncated: false, omittedChars: 0 }
  if (estimateTokens(trimmed) <= budget) return { text: trimmed, truncated: false, omittedChars: 0 }

  const lines = trimmed.split(/\r?\n/)
  const kept = []
  let used = 0
  for (const line of lines) {
    const cost = estimateTokens(line) + 1
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  const omittedChars = trimmed.length - kept.join('\n').length
  return {
    text: `${kept.join('\n')}\n…（此处省略 ${group(omittedChars)} 字符，需要时用 digest 读原文件）`,
    truncated: true,
    omittedChars,
  }
}

/**
 * 组装一次性的上下文包。
 *
 * @param {string} root 工作区绝对路径
 * @param {object} options 选项
 * @param {string} [options.group] 分组名；省略时列出可用分组
 * @param {number} [options.budget] 总 token 预算
 * @param {boolean} [options.includeTranscripts] 是否附带备份清单
 * @returns {Promise<object>} 结构化结果
 */
export async function buildContextBundle(root, options = {}) {
  const budget = Math.min(BUNDLE_LIMIT, Math.max(500, options.budget ?? BUNDLE_LIMIT))
  const groups = await listGroups(root)

  if (groups.length === 0) {
    return {
      ok: false,
      reason: 'no-groups',
      text: [
        '这个工作区里没有 .dsh-tree/<分组>/tasks.md 或 iron.md。',
        '',
        '如果你需要为当前任务建文档，先建 .dsh-tree/<分组>/tasks.md。',
        '但先想清楚：一个对话能做完的小任务不需要建文档，那是负担。',
      ].join('\n'),
    }
  }

  // 没指定分组：列出可选项，让模型自己追问
  if (!options.group) {
    const list = groups
      .map((g) => {
        const marks = [g.hasTasks ? 'tasks' : '', g.hasIron ? 'iron' : ''].filter(Boolean).join(' + ')
        return `- ${g.name}（${marks}）`
      })
      .join('\n')
    return {
      ok: false,
      reason: 'group-required',
      groups: groups.map((g) => g.name),
      text: [
        '需要指定分组。可用的分组：',
        '',
        list,
        '',
        '再调一次：session_context(group="<分组名>")',
      ].join('\n'),
    }
  }

  const found = groups.find((g) => g.name === options.group)
  if (!found) {
    return {
      ok: false,
      reason: 'group-not-found',
      groups: groups.map((g) => g.name),
      text: [
        `没有分组「${options.group}」。可用的有：`,
        '',
        groups.map((g) => `- ${g.name}`).join('\n'),
      ].join('\n'),
    }
  }

  const tasksRaw = await readIfExists(path.join(found.dir, 'tasks.md'))
  const ironRaw = await readIfExists(path.join(found.dir, 'iron.md'))
  const summaryRaw = await readIfExists(path.join(found.dir, 'summary.md'))

  // 三份文档都可能缺失，预算按实际存在的份数平分；
  // 缺一份就把它的份额让给别的，不浪费。
  const present = [tasksRaw, ironRaw, summaryRaw].filter((t) => t.trim() !== '').length
  const share = present > 0 ? Math.floor(budget / present) : budget
  const tasks = squeeze(tasksRaw, share)
  const iron = squeeze(ironRaw, share)
  const summary = squeeze(summaryRaw, share)

  const parts = []
  parts.push(`# ${found.name} 的当前上下文`)
  parts.push('')

  if (tasks.text) {
    parts.push('## tasks.md — 现在要做什么、做到哪了')
    parts.push('')
    parts.push(tasks.text)
    parts.push('')
  } else {
    parts.push('## tasks.md — 不存在或为空')
    parts.push('')
    parts.push('这个分组还没有任务清单。**这不代表没做过事**——记录可能在 summary.md 里。')
    parts.push('')
  }

  if (iron.text) {
    parts.push('## iron.md — 以前怎么想的、踩过什么')
    parts.push('')
    parts.push(iron.text)
    parts.push('')
  } else {
    parts.push('## iron.md — 不存在')
    parts.push('')
    parts.push('还没有铁律记录。任务完成后可以追加。')
    parts.push('')
  }

  if (summary.text) {
    parts.push('## summary.md — 这个分组做完了什么、为什么这么定')
    parts.push('')
    parts.push(summary.text)
    parts.push('')
  }

  // 可选：列出备份，让模型知道细节在哪
  if (options.includeTranscripts !== false) {
    const transcriptDir = path.join(found.dir, 'transcripts')
    const latest = path.join(transcriptDir, 'LATEST.md')
    if (fs.existsSync(latest)) {
      parts.push('## 原文备份')
      parts.push('')
      parts.push(``.trim() + `压缩前的完整对话在这里：${path.relative(root, latest).split(path.sep).join('/')}`)
      parts.push('需要具体细节时，先读它，再按里面的文件名 outline/digest。')
      parts.push('')
    }
  }

  const text = parts.join('\n')

  return {
    ok: true,
    group: found.name,
    hasTasks: tasks.text !== '',
    hasIron: iron.text !== '',
    hasSummary: summary.text !== '',
    tasksTruncated: tasks.truncated,
    ironTruncated: iron.truncated,
    summaryTruncated: summary.truncated,
    tasksBytes: tasksRaw.length,
    ironBytes: ironRaw.length,
    summaryBytes: summaryRaw.length,
    tokens: estimateTokens(text),
    text,
  }
}
