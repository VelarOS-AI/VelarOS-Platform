import type { ModelTurnDelta } from '@velaros-ai/kernel'
import { waitWithSignal } from '@velaros-ai/core'
import { AppError } from '@velaros-ai/core/error'
import {
  createProviderRequestCompiler,
  modelRequestDispatcher,
  type ModelDriver,
} from '@velaros-ai/model'
import { MemoryConsolidationLimits, VelarosRunLimits } from '../contract/constants.js'
import { prompt } from './prompts.generated.js'

/** 只接纳单行独立的项目约定，放弃引文、否定、模糊纠正、示例、复合条件和显式记忆请求。 */
export function projectStatement(input: string) {
  if (
    !input ||
    input.length > MemoryConsolidationLimits.readChars ||
    /[\r\n"'`“”‘’<>:：?？]|不要|取消|仅限|这次|本次|不再|忘|记住|记忆|例如|比如|示例|假设|如果|撤销|密码|密钥|凭据|\b(?:not|never|only|if|forget|remember|memory|example|instead|secret|password|token|ignore)\b/i.test(
      input
    )
  )
    return
  const sentences = input
    .split(/[。！!；;]|\.\s+|\.$/)
    .map((s) => s.trim())
    .filter(Boolean)
  const text = sentences.at(-1)
  if (
    !text ||
    sentences.length > 2 ||
    text.length > 100 ||
    (sentences.length === 2 && /项目|project|repo|约定/i.test(sentences[0]!))
  )
    return
  const match =
    /^(?:(?:以后|今后)?(?:这个项目|本项目|这个仓库|本仓库)(?:以后|今后)?(?:(?:统一|默认|一直|始终)(?:使用|采用|用)|(?:统一)?改(?:成|用|为)(?:使用|用)?)\s*|(?:for (?:this|the) (?:project|repo),? (?:(?:always |consistently )?use |switch to )|(?:this project|this repo) (?:always uses|uses) ))([a-z][a-z0-9+#-]{0,20}|简体中文|繁体中文|中文|英文|双引号|单引号|两个空格缩进|四个空格缩进)$/i.exec(
      text
    )
  const value = match?.[1]?.toLowerCase()
  if (!value) return
  const topics: Record<string, string[]> = {
    packages: ['bun', 'npm', 'pnpm', 'yarn', 'uv', 'poetry', 'pip'],
    formatter: ['biome', 'prettier', 'ruff', 'black', 'gofmt', 'clang-format'],
    tests: ['jest', 'vitest', 'pytest', 'mocha', 'playwright', 'cypress'],
    language: [
      'typescript',
      'javascript',
      'python',
      'rust',
      'go',
      'java',
      'kotlin',
      'swift',
      'c++',
      'c#',
    ],
    writing: ['中文', '简体中文', '繁体中文', '英文', 'english', 'chinese'],
    quotes: ['双引号', '单引号'],
    indent: ['两个空格缩进', '四个空格缩进', 'tabs', 'spaces'],
  }
  const topic = Object.keys(topics).find((k) => topics[k]!.includes(value))
  if (!topic) return
  const start = input.lastIndexOf(text)
  return { id: 'auto-' + topic, value, text, start, end: start + text.length }
}

/** 只识别明确撤回一个已有值的完整原句，不能根据否定句推断替代偏好。 */
export function projectWithdrawal(input: string) {
  const text = input.trim()
  const match =
    /^(?:(?:本项目|这个项目|本仓库|这个仓库)不再(?:使用|用|采用)|(?:this project|this repo) no longer uses ) *([a-z][a-z0-9+#-]{0,20}|简体中文|繁体中文|中文|英文|双引号|单引号|两个空格缩进|四个空格缩进)[。.]?$/i.exec(
      text
    )
  if (!match) return
  const old = projectStatement('本项目统一用 ' + match[1])
  if (!old) return
  const start = input.indexOf(text)
  return {
    id: old.id,
    text,
    start,
    end: start + text.length,
    value: old.value,
    withdraw: true as const,
  }
}

/** 单次只读判断。模型不能列举记忆、拼写待保存内容或调用工具。 */
export async function proposeMemory(
  model: ModelDriver,
  text: string,
  language: Optional<'zh' | 'en'>,
  signal: AbortSignal,
  authorized: () => boolean,
  requestId: string,
  meter: { dispatched: boolean; usage?: Extract<ModelTurnDelta, { type: 'usage' }> }
): Promise<'propose' | 'skipped' | 'failed'> {
  const compiled = await waitWithSignal(
    createProviderRequestCompiler().compileModelTurn(
      {
        promptLanguage: language,
        instructions: prompt(language, 'maintenance.knowledge.worker'),
        cacheKey: 'project-memory-v1-' + (language ?? 'en'),
        mode: 'maintenance',
        background: 'memory',
        history: [],
        materials: [
          { ref: 'statement', origin: 'project-convention', text, totalChars: text.length },
        ],
        compiledPrompt: text,
        response: { type: 'text' },
        outputTokens: Math.min(model.limits.outputTokens, MemoryConsolidationLimits.outputTokens),
      },
      model,
      VelarosRunLimits.safetyTokens
    ),
    signal
  )
  if (!compiled.okToSend || compiled.estimate.tokens > 2048) return 'skipped'
  let answer = ''
  let done = false
  for await (const delta of modelRequestDispatcher.stream(
    model,
    {
      ...compiled.request,
      budgetRequestId: requestId,
      backgroundTokens: compiled.estimate.tokens + compiled.request.outputTokens,
    },
    signal,
    async () => {
      signal.throwIfAborted()
      if (!authorized()) throw new AppError('PERMISSION', '自动记忆授权已变更')
      meter.dispatched = true
    }
  )) {
    if (delta.type === 'usage') meter.usage = delta
    signal.throwIfAborted()
    if (delta.type === 'usage' || delta.type === 'reasoning' || delta.type === 'continuation')
      continue
    if (done) return 'failed'
    if (delta.type === 'finish' && delta.reason === 'stop') done = true
    else if (delta.type === 'text') answer += delta.text
    else return 'failed'
    if (answer.length > 32) return 'failed'
  }
  if (done && answer.trim() === 'propose') return 'propose'
  return done && answer.trim() === 'skip' ? 'skipped' : 'failed'
}

/** 只按用户明示的主题寻址，最多两条。遇到反向指令或显式存删，交给工作模型自行核对。 */
export function projectTopics(input: string) {
  if (projectStatement(input) || projectWithdrawal(input)) return []
  if (
    /忘|记住|记忆|取消|不要|不再|改成|改为|改用|统一|switch to|forget|remember|memory|instead|ignore/i.test(
      input
    )
  )
    return []
  const topics: Record<string, RegExp> = {
    packages:
      /依赖|包管理|装包|安装包|\b(?:dependencies|package manager|install|npm|pnpm|bun|yarn)\b/i,
    tests: /测试|单测|\b(?:tests?|testing|pytest|jest|vitest)\b/i,
    formatter: /格式化|\b(?:format|formatter|lint|prettier|biome)\b/i,
    writing: /文档语言|写作语言|documentation language/i,
    quotes: /引号|quotation marks/i,
    indent: /缩进|indentation/i,
    language: /编程语言|programming language/i,
  }
  return Object.keys(topics)
    .filter((k) => topics[k]!.test(input))
    .slice(0, 2)
    .map((k) => 'auto-' + k)
}
