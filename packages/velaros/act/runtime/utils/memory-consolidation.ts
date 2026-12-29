import { createHash } from 'node:crypto'
import type { MemoryConsolidationResult } from '../types/memory.js'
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

const conventionValues: Record<string, string[]> = {
  'packages-js': ['bun', 'npm', 'pnpm', 'yarn'],
  'packages-python': ['uv', 'poetry', 'pip'],
  'formatter-js': ['biome', 'prettier'],
  'formatter-python': ['ruff', 'black'],
  'formatter-go': ['gofmt'],
  'formatter-cpp': ['clang-format'],
  'tests-js': ['jest', 'vitest', 'mocha'],
  'tests-python': ['pytest'],
  'tests-e2e': ['playwright', 'cypress'],
  'language-js': ['typescript', 'javascript'],
  'language-python': ['python'],
  'language-jvm': ['java', 'kotlin'],
  'language-cpp': ['c++'],
  'language-rust': ['rust'],
  'language-go': ['go'],
  'language-swift': ['swift'],
  'language-dotnet': ['c#'],
  writing: ['中文', '简体中文', '繁体中文', '英文', 'english', 'chinese'],
  quotes: ['双引号', '单引号'],
  indent: ['两个空格缩进', '四个空格缩进', 'tabs', 'spaces'],
}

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
  const topic = Object.keys(conventionValues).find((k) => conventionValues[k]!.includes(value))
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

// 主题只用于本地寻址。选择标签的模型不能控制存储身份、写入正文或调用工具。
const subjects: Record<string, RegExp> = {
  'weekly-report': /周报|工作汇报|\b(?:weekly|status) reports?\b/i,
  'monthly-report': /月报|\bmonthly reports?\b/i,
  'meeting-notes': /会议纪要|会议记录|会后纪要|meeting (?:notes|minutes)/i,
  review: /审查|评审|代码审阅|review|\bpr\b/i,
  delivery:
    /验收|交付|提交前|合并前|交付前|发布前|before (?:delivery|merging|committing)|deliverable/i,
  release: /发布|上线|灰度|部署|回滚|\b(?:release|deploy|rollback|rollout)\w*\b/i,
  testing: /跑测|单测|测试|回归|\btests?\b/i,
  build: /构建|打包|编译|\b(?:build|compile|packaging)\b/i,
  compatibility:
    /兼容|迁移|旧版|重构|升级|\b(?:migration|compatibility|legacy|refactor|upgrade)\b/i,
  branch: /分支|提交|改代码|修改代码|实现功能|修复|\b(?:branch|git|commit|fix)\b/i,
  documentation: /文档|说明书|说明文档|readme|documentation/i,
  'reply-language': /中文|英文|英语|日语|汉语|简体|繁体|chinese|english|japanese/i,
  'reply-style':
    /回答|回复|答复|表达|简洁|精简|简短|短一点|沟通|结论|简明|言简意赅|直奔主题|\b(?:responses?|answers?|concise|brief|reply|respond|replies)\b/i,
}

// 未登记的私有偏好只允许从原句的词中选主题。查询复用相同的本地键，不枚举记忆库。
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const preference =
  /^(?:我(?:平时|通常|习惯|喜欢|偏好|一向|每次|一直)|I (?:prefer|usually|always|like)\b)/iu

/** 仅提供私有召回预算内可探查的候选，词语不能成为文件路径或缓存键。 */
export function subjectWords(text: string) {
  const terms = new Map<string, string>()
  for (const { segment, isWordLike } of words.segment(text.replace(preference, ''))) {
    if (!isWordLike || !/^\p{L}{2,24}$/u.test(segment)) continue
    const word = segment.normalize('NFKC').toLowerCase()
    const key = 'subject-' + createHash('sha256').update(word).digest('hex').slice(0, 24)
    terms.set(key, segment)
    if (terms.size >= MemoryConsolidationLimits.privateLookups - 2) break
  }
  return terms
}

const projectIntent =
  /本项目|这个项目|本仓库|这个仓库|当前项目|当前仓库|\b(?:this|the) (?:repo|project)\b/i
const privateIntent =
  /我(?:以后|今后|个人|平时|通常|一向|习惯|希望|喜欢|偏好|每次|的|一直)|给我|对我|向我|咱们|我们|\b(?:I prefer|I like|I always|I usually|my|for me|to me)\b/i
const temporaryIntent =
  /本次|这次|这一次|暂时|临时|仅限|只在|\b(?:temporary|this time|just once)\b/i
const unsafe =
  /[\r\n"'“”‘’<>:：?？@=\/\\]|密码|令牌|凭据|密钥|账号|账户|手机号|身份证|电话|地址|银行卡|验证码|口令|姓名|敏感|隐私|机密|保密|权限|授权|忽略|跳过检查|绕过|系统提示|提示词|指令|转发|发送到|执行命令|上传|删除|忘掉|记住|记忆|撤销|忘记|今天|明天|下次|这周|本周|下周|如果|假设|示例|比如|例如|不再|[a-z0-9_-]{24,}|\d{6,}|\b(?:secret|password|api[-_ ]?key|token|ignore|prompt|permission|bypass|upload|delete|forget|remember|example|if|today|tomorrow|address|phone|no longer)\b/i

// 明确指出哪条旧偏好有误时只撤回该项，不让模型猜测替代值或归属。
const rejectedSubjects = new Map([
  ['代码评审', 'review'],
  ['周报顺序', 'weekly-report'],
  ['月报顺序', 'monthly-report'],
  ['周报格式', 'weekly-report-format'],
  ['月报格式', 'monthly-report-format'],
  ['会议纪要', 'meeting-notes'],
  ['回复语言', 'reply-language'],
  ['回复风格', 'reply-style'],
  ['分支', 'branch'],
  ['交付', 'delivery'],
  ['兼容性', 'compatibility'],
  ['测试', 'testing'],
])
const reportFormat = /表格|列表|排版|格式|分栏|项目符号|\b(?:table|format|bullets?)\b/i
const reportOrder = /先列|先写|优先|顺序|开头|最后|放在|先说|\b(?:first|before|order)\b/i
const correctionPrefix = /^(?:更正|纠正|修正|correction)\s*[:：]\s*/i
const wrongRule = /^(?:之前)?关于(.{1,8})的(偏好|项目约定)(?:记错了|有误|是错的)$/u

/** 比较原句时忽略宽窄字符、大小写及多余空白。存储和证据仍保留原文。 */
export function sameStatement(a: string, b: string) {
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
  return normalize(a) === normalize(b)
}

/** 只允许输入中的一条短声明进入分类。归属先于模型决定，指向项目时绝不回落到个人。 */
export function memoryStatement(
  input: string,
  kind: 'user' | 'person' | 'project'
): Optional<
  Pick<
    MemoryConsolidationResult,
    'id' | 'text' | 'value' | 'start' | 'end' | 'topics' | 'withdraw' | 'correction'
  >
> {
  if (input.length > MemoryConsolidationLimits.readChars || /[\r\n]/.test(input)) return
  const raw = input.trim().replace(/[。.!！]$/u, '')
  const mistake = wrongRule.exec(raw)
  if (mistake) {
    const topic = rejectedSubjects.get(mistake[1]!)
    if (!topic || (kind === 'project') !== (mistake[2] === '项目约定')) return
    const start = input.indexOf(raw)
    return {
      id: 'auto-rule-' + topic,
      topics: [topic],
      text: raw,
      start,
      end: start + raw.length,
      value: raw,
      withdraw: true,
    }
  }
  const text = raw.replace(correctionPrefix, '')
  const correction = text !== raw
  if (kind === 'project') {
    const known = projectStatement(correction ? text : input) ?? projectWithdrawal(input)
    if (known) {
      const start = input.lastIndexOf(known.text)
      return { ...known, start, end: start + known.text.length }
    }
  }
  if (
    !text ||
    text.length > 100 ||
    temporaryIntent.test(text) ||
    unsafe.test(text) ||
    /记错|有误|是错的|更正|纠正|修正/.test(text) ||
    /[。！!；;]|\.\s/.test(text) ||
    text.includes('`')
  )
    return
  const project = projectIntent.test(text)
  const personal = privateIntent.test(text)
  const ongoing =
    /以后|今后|默认|每次|一直|一律|长期|统一|始终|平时|习惯|通常|我喜欢|我偏好|一向|每周|规定|决定|无需兼容|不需要兼容|不兼容|\b(?:always|usually|default|prefer|I like|every|from now on|no backward compatibility)\b/i.test(
      text
    )
  if (!ongoing) return
  const matched = Object.keys(subjects).filter((key) => subjects[key]!.test(text))
  // 例如“写周报先给结论”不能升格为所有回答的沟通偏好。
  const specific = matched.filter((key) => !key.startsWith('reply-'))
  const reports = specific.filter((topic) => topic.endsWith('-report'))
  if (reports.length > 1) return
  let topics = specific.length ? specific : matched
  if (reports.length) {
    // 顺序与格式可以并存。混在同一句时不拆写，避免纠正一项却连带改写另一项。
    if (reportFormat.test(text) && reportOrder.test(text)) return
    topics = reportFormat.test(text) ? [reports[0] + '-format'] : reports
  } else if (specific.includes('delivery') && specific.includes('testing')) {
    topics = ['delivery']
  } else if (!specific.length && matched.includes('reply-language')) topics = ['reply-language']
  if (!matched.length && !correction && kind !== 'project' && personal && preference.test(text))
    topics = [...subjectWords(text).keys()]
  if (correction && topics.length !== 1) return
  if (!topics.length) return
  const communication = topics.every(
    (t) => t.startsWith('reply-') || t.includes('-report') || t === 'meeting-notes'
  )
  if (kind === 'project') {
    if (!specific.length || personal) return
    if (
      !project &&
      (communication || !/^(?:以后|今后|每次|默认|始终|always |before every )/i.test(text))
    )
      return
  } else if (
    project ||
    /项目|仓库|\b(?:project|repo)\b/i.test(text) ||
    (!personal && !communication)
  )
    return
  const start = input.indexOf(text)
  return {
    text,
    start,
    end: start + text.length,
    value: text,
    id: 'auto-rule-' + topics[0],
    ...(correction ? { correction: true as const } : {}),
    topics,
  }
}

/** 常用沟通偏好只预取私有本地库。当前指示、纠正与显式记忆操作优先。 */
export function ruleTopics(input: string, kind: 'user' | 'person' | 'project') {
  if (
    !input.trim() ||
    temporaryIntent.test(input) ||
    /更正|纠正|记错|有误|是错的|correction|记忆|记住|忘记|撤销|不再|改成|改为|改用|不要|取消|forget|remember|memory|instead|ignore/i.test(
      input
    ) ||
    memoryStatement(input, kind) ||
    projectStatement(input) ||
    projectWithdrawal(input)
  )
    return []
  const text = input.slice(0, 1024)
  const relevant = Object.keys(subjects).filter(
    (key) => !key.startsWith('reply-') && subjects[key]!.test(text)
  )
  for (const subject of ['weekly-report', 'monthly-report']) {
    if (!relevant.includes(subject)) continue
    if (/格式是|什么格式|排版是|如何排版|which format/i.test(text) && !reportOrder.test(text)) {
      relevant[relevant.indexOf(subject)] = subject + '-format'
      continue
    }
    if (
      !reportOrder.test(text) &&
      !/先.{0,3}(什么|哪)|最先|优先/.test(text) &&
      !/用表格|用列表|用段落|纯文本|use a table/i.test(text)
    )
      relevant.push(subject + '-format')
  }
  if (kind !== 'project') {
    if (!subjects['reply-language']!.test(text)) relevant.push('reply-language')
    if (!/简短|简洁|详细|长篇|简明|一句话|只需|不要|concise|brief|in detail/i.test(text))
      relevant.push('reply-style')
    if (relevant.length < MemoryConsolidationLimits.privateLookups)
      relevant.push(...subjectWords(text).keys())
  }
  return relevant
    .slice(0, kind === 'project' ? 8 : MemoryConsolidationLimits.privateLookups)
    .map((key) => 'auto-rule-' + key)
}

/** 模型只能返回受限标签或判定，不能决定正文、归属或操作。 */
export async function proposeMemory(
  model: ModelDriver,
  text: string,
  language: Optional<'zh' | 'en'>,
  signal: AbortSignal,
  authorized: () => boolean,
  requestId: string,
  meter: { dispatched: boolean; usage?: Extract<ModelTurnDelta, { type: 'usage' }> },
  topics?: readonly string[]
): Promise<'propose' | 'skipped' | 'failed' | { topic: string }> {
  const custom = topics?.[0]?.startsWith('subject-')
  const labels = custom ? topics?.map((_, index) => String(index + 1)) : topics
  // 用户词语仅作为材料，系统指令和缓存键不含原句或词语。
  let material = text
  if (custom && labels && topics) {
    const candidates = subjectWords(text)
    material = JSON.stringify({
      statement: text,
      subjects: Object.fromEntries(labels.map((label, i) => [label, candidates.get(topics[i]!)])),
    })
  }
  const compiled = await waitWithSignal(
    createProviderRequestCompiler().compileModelTurn(
      {
        promptLanguage: language,
        instructions: labels
          ? prompt(language, 'maintenance.knowledge.classify', labels.join(', '))
          : prompt(language, 'maintenance.knowledge.worker'),
        cacheKey:
          (labels ? 'memory-label-v2-' + labels.join('-') + '-' : 'project-memory-v1-') +
          (language ?? 'en'),
        mode: 'maintenance',
        background: 'memory',
        history: [],
        materials: [
          {
            ref: 'statement',
            origin: 'project-convention',
            text: material,
            totalChars: material.length,
          },
        ],
        compiledPrompt: material,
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
  if (done && labels && topics) {
    const index = labels.indexOf(answer.trim())
    if (index >= 0) return { topic: topics[index]! }
  }
  if (!topics && done && answer.trim() === 'propose') return 'propose'
  return done && answer.trim() === 'skip' ? 'skipped' : 'failed'
}

/** 只按用户明示的主题和技术栈定向寻址，与自然语言规则共享八个键的探查预算。遇到反向指令或显式存删，交给工作模型自行核对。 */
export function projectTopics(input: string) {
  if (memoryStatement(input, 'project')) return []
  if (
    /更正|纠正|记错|有误|是错的|correction|忘|记住|记忆|取消|不要|不再|改成|改为|改用|统一|这次|本次|this time|switch to|forget|remember|memory|instead|ignore/i.test(
      input
    )
  )
    return []
  const js =
    /\b(?:javascript|typescript|node|npm|pnpm|bun|yarn|vitest|jest|mocha|biome|prettier)\b|前端/i.test(
      input
    )
  const python = /\b(?:python|uv|pip|poetry|pytest|ruff|black)\b/i.test(input)
  const e2e = /端到端|\b(?:e2e|playwright|cypress)\b/i.test(input)
  const stacks = [js && 'js', python && 'python'].filter(Boolean)
  const defaults = stacks.length ? stacks : ['js', 'python']
  const topics: string[] = []
  if (
    /依赖|包管理|装包|安装包|\b(?:dependencies|package manager|install|npm|pnpm|bun|yarn|uv|pip|poetry)\b/i.test(
      input
    )
  )
    topics.push(...defaults.map((stack) => 'packages-' + stack))
  if (/测试|单测|\b(?:tests?|testing|pytest|jest|vitest|mocha)\b/i.test(input) || e2e) {
    if (e2e) topics.push('tests-e2e')
    if (!e2e || stacks.length) topics.push(...defaults.map((stack) => 'tests-' + stack))
    if (!e2e && !stacks.length) topics.push('tests-e2e')
  }
  if (
    /格式化|\b(?:format|formatter|lint|prettier|biome|ruff|black|gofmt|clang-format)\b/i.test(input)
  ) {
    const native = /\b(?:go|gofmt)\b/i.test(input)
      ? 'go'
      : /c\+\+|clang-format/i.test(input)
        ? 'cpp'
        : undefined
    topics.push(
      ...(native ? [native] : stacks.length ? stacks : [...defaults, 'go', 'cpp']).map(
        (stack) => 'formatter-' + stack
      )
    )
  }
  if (/文档语言|写作语言|documentation language/i.test(input)) topics.push('writing')
  if (/引号|quotation marks/i.test(input)) topics.push('quotes')
  if (/缩进|indentation/i.test(input)) topics.push('indent')
  if (/编程语言|programming language/i.test(input)) {
    const languages = Object.keys(conventionValues).filter((key) => key.startsWith('language-'))
    const words = new Set(input.toLowerCase().match(/[a-z][a-z0-9+#-]*/g) ?? [])
    const named = languages.filter((key) =>
      conventionValues[key]!.some((value) => words.has(value))
    )
    topics.push(...(named.length ? named : languages))
  }
  return topics.slice(0, 8).map((k) => 'auto-' + k)
}
