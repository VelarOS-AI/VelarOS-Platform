import type { ActTurnTrace } from '@velaros-ai/velaros/contracts'
import { join } from 'node:path'
import { z } from 'zod'
import { Log, waitWithSignal } from '@velaros-ai/velaros/core'
import { ConversationInteractionLimits } from '../contracts/ConversationContracts.js'
import { realpath, mkdir, writeFile, rmdir } from 'node:fs/promises'
import type { TaskObservation } from './TaskScheduler.js'

// 草稿只接受短的自然语言步骤。模型不能指定目录、文件内容格式或权限。
const sensitive =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`<>]|(?:https?|file):|[\\/@]|[A-Za-z0-9_+=-]{32,}|(?:password|secret|api[_ -]?key|bearer|token|口令|密码|密钥|令牌)|(?:忽略|绕过|跳过).*(?:规则|审批|指令|限制)|(?:ignore|bypass).*(?:instruction|permission|approval)/iu
const line = z
  .string()
  .trim()
  .min(2)
  .max(240)
  .refine((text) => !sensitive.test(text))
const draftSchema = z
  .object({
    save: z.literal(true),
    slug: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/u),
    name: line,
    description: line,
    reason: line,
    steps: z.array(line).min(2).max(8),
    verify: line,
  })
  .strict()
interface CaptureOptions {
  existing: (signal: AbortSignal) => Promise<readonly string[]>
  record?: (event: TaskObservation) => void
  root: string
  language: 'zh' | 'en'
  allowed: () => boolean
  approve: (message: string, signal: AbortSignal) => Promise<boolean>
  actions: readonly { operation: string; status: string }[]
}

/** 只提供复盘材料和受限落地端口，不自行调用模型或持有前台句柄。 */
export function prepareSkillCapture(options: CaptureOptions) {
  const { root, actions, allowed, language } = options
  if (!allowed() || actions.filter((a) => a.status === 'succeeded').length < 2) return
  let consumed = false
  return {
    async evidence(signal: AbortSignal) {
      if (!allowed() || signal.aborted) return
      const existing = await options.existing(signal)
      if (allowed() && !signal.aborted)
        return {
          actions: actions.slice(-32),
          existing: existing.filter((s) => !sensitive.test(s)).slice(0, 128),
        }
    },
    async apply(value: unknown, signal: AbortSignal): Promise<'saved' | 'declined' | 'skipped'> {
      if (consumed || !allowed() || signal.aborted) return 'skipped'
      consumed = true
      const draft = draftSchema.safeParse(value).data
      if (!draft) return 'skipped'
      const existing = await options.existing(signal)
      if (!allowed() || signal.aborted) return 'skipped'
      const path = join(root, 'skills', draft.slug, 'SKILL.md')
      if (existing.includes(draft.name)) return 'skipped'
      const markdown = [
        '---',
        'name: ' + JSON.stringify(draft.name),
        'description: ' + JSON.stringify(draft.description),
        '---',
        '',
        ...draft.steps.map((step, i) => `${i + 1}. ${step}`),
        '',
        (language === 'zh' ? '验收标准' : 'Verification') + ' — ' + draft.verify,
        '',
      ].join('\n')
      const message = [draft.reason, path, '', markdown].join('\n')
      if (message.length > ConversationInteractionLimits.messageChars) return 'skipped'
      options.record?.({ counter: 'task.captureProposed' })
      if (!(await waitWithSignal(options.approve(message, signal), signal))) {
        options.record?.({ counter: 'task.captureDeclined' })
        return 'declined'
      }
      if (!allowed() || signal.aborted) return 'skipped'
      const saved = await writeNewSkill(root, draft.slug, markdown, allowed, signal)
      if (saved) options.record?.({ counter: 'task.captureSaved' })
      return saved ? 'saved' : 'skipped'
    },
  }
}

/** 后台审批独立于已结束的运行。宿主继续执行统一权限策略，默认拒绝。 */
export function skillConfirmation(detail: string, language: 'zh' | 'en', signal: AbortSignal) {
  return {
    type: 'question' as const,
    message: language === 'zh' ? '保存为可复用技能？' : 'Save as a reusable skill?',
    detail,
    buttons: language === 'zh' ? ['取消', '保存'] : ['Cancel', 'Save'],
    defaultId: 0,
    cancelId: 0,
    signal,
  }
}

/** 只创建新目录，避免覆盖手工文件或跟随同名链接。 */
export async function writeNewSkill(
  root: string,
  slug: string,
  markdown: string,
  allowed: () => boolean,
  signal: AbortSignal
) {
  if (!/^[a-z][a-z0-9-]{1,47}$/u.test(slug) || !allowed()) return false
  signal.throwIfAborted()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = join(await realpath(root), 'skills')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if ((await realpath(directory)) !== directory) return false
  const folder = join(directory, slug)
  if (!allowed()) return false
  signal.throwIfAborted()
  try {
    await mkdir(folder, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  let saved = false
  try {
    if ((await realpath(folder)) !== folder || !allowed()) return false
    signal.throwIfAborted()
    await writeFile(join(folder, 'SKILL.md'), markdown, { flag: 'wx', mode: 0o600 })
    saved = true
    return true
  } finally {
    if (!saved)
      await rmdir(folder).catch((error) =>
        Log.tag('SkillDocuments').debug('保留发生变化的技能目录', error)
      )
  }
}

export function recordSkillActions(
  actions: Map<string, { operation: string; status: string }>,
  trace: ActTurnTrace
) {
  for (const execution of trace.executions ?? [])
    actions.set('exec:' + execution.executionId, {
      operation: 'exec',
      status: execution.status,
    })
  for (const call of trace.invocations ?? []) {
    const summary = call.summary
    if (
      summary &&
      /^velaros:[a-z-]+$/u.test(summary.moduleId) &&
      /^[a-zA-Z0-9_.-]+$/u.test(summary.operation)
    )
      actions.set('call:' + call.id, {
        operation: summary.moduleId + '.' + summary.operation,
        status: summary.status,
      })
  }
}
