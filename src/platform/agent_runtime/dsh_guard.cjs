// Thin NetOps boundary around official DSH tools; no tool or Agent loop implementation.
const fs = require('node:fs')
const path = require('node:path')

exports.name = 'netops-tool-boundary'
exports.inject = ['tools']
exports.apply = (ctx) => {
  const root = fs.realpathSync(process.cwd())
  const allowed = new Set(JSON.parse(process.env.NETOPS_DSH_TOOLS))
  // Read-only directories the workspace links to (product doc sets). NetOps checks before
  // each call that the path belongs to a doc set opened for this question.
  const readRoots = JSON.parse(process.env.NETOPS_DSH_READ_ROOTS || '[]')
    .flatMap(dir => { try { return [fs.realpathSync(dir)] } catch { return [] } })
  const within = (base, target) => {
    const relative = path.relative(base, target)
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  }
  const inside = (value) => {
    if (typeof value !== 'string' || value.includes('\0')) return false
    try {
      const target = fs.realpathSync(path.resolve(root, value))
      return within(root, target) || readRoots.some(base => within(base, target))
    } catch { return false }
  }
  const rootSessionId = process.env.NETOPS_DSH_SESSION_ID || ''
  const isSubagent = (exec) => Boolean(exec?.agent?.session?.id && rootSessionId && exec.agent.session.id !== rootSessionId)
  // Data-driven approval rules supplied by business tool definitions; no business tool names live here.
  const approvalRules = (() => {
    try {
      const parsed = JSON.parse(process.env.NETOPS_DSH_APPROVAL_RULES || '{}')
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  })()
  const formatReason = (template, vars) =>
    String(template || '该操作需要你一次性批准后才能继续执行。').replace(
      /\{([a-zA-Z0-9_]+)\}/g,
      (_, key) => {
        const val = vars[key]
        return val === undefined || val === null || val === '' ? '-' : String(val)
      }
    )
  const approvalReason = (exec) => {
    const rule = approvalRules[exec.name]
    if (!rule || typeof rule !== 'object') return null
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    if (rule.mode === 'always') {
      return formatReason(rule.reason, args)
    }
    if (rule.mode === 'command_pattern' && typeof rule.pattern === 'string') {
      const field = rule.field || 'commands'
      const raw = args[field]
      const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : [])
      let regex
      try { regex = new RegExp(rule.pattern, 'i') } catch { return null }
      const matched = list.filter(c => typeof c === 'string' && regex.test(c))
      if (matched.length > 0) {
        return formatReason(rule.reason, { ...args, matched: matched.join('；') })
      }
    }
    return null
  }
  ctx.tools.guard(exec => {
    if (!allowed.has(exec.name)) return 'Tool is not available in this NetOps run'
    if (isSubagent(exec) && (
      exec.name === 'mcp__netops__submit_answer'
      || exec.name === 'todo_write'
      || exec.name === 'ask_user_question'
    )) {
      return 'Subagents cannot submit final answers, overwrite the root todo list, or prompt the user directly'
    }
    if (['read', 'glob', 'grep'].includes(exec.name)) {
      const args = exec.arguments || {}
      if (!inside(exec.name === 'read' ? args.file_path : (args.path || '.'))) return 'Path is outside the authorized document workspace'
    }
  })
  const call = async (route, body, signal, timeoutMs = 10000) => {
    const response = await fetch(process.env.NETOPS_DSH_CALLBACK + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.NETOPS_DSH_RUN_TOKEN },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error('NetOps run authorization or budget unavailable')
    return response.json()
  }
  ctx.on('tools/pre-execute', async (exec, next) => {
    await call('/before', {
      name: exec.name, call_id: exec.callId, arguments: exec.arguments, is_subagent: isSubagent(exec),
    }, exec.signal)
    const reason = approvalReason(exec)
    if (reason) {
      if (isSubagent(exec)) {
        return { kind: 'deny', reason: '该操作需要人工审批，请由主代理向用户确认后再执行' }
      }
      return { kind: 'ask', reason }
    }
    return next()
  })
  ctx.on('user-questions/request', async (request, _next) => {
    const result = await call('/interaction', {
      kind: 'question',
      questions: request.questions || [],
    }, request.signal, 180000)
    if (!result || result.cancelled || !Array.isArray(result.answers)) {
      const err = new Error('ask_user_question was aborted before the user answered')
      err.name = 'UserQuestionError'
      err.code = 'ASK_ABORTED'
      throw err
    }
    return { answers: result.answers }
  })
  ctx.on('approval/request', async (req, _next) => {
    try {
      const result = await call('/interaction', {
        kind: 'approval',
        tool_name: req.toolName || '',
        call_id: req.callId || '',
        reason: req.reason || '该操作需要你一次性批准后才能继续执行。',
      }, req.signal, 180000)
      if (result && ['allowed-once', 'rejected', 'cancelled'].includes(result.outcome)) {
        return result.outcome
      }
      return 'unavailable'
    } catch {
      return req.signal?.aborted ? 'cancelled' : 'unavailable'
    }
  })
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    const value = result.value
    let summary = null
    if (!result.isError && exec.name === 'read' && Array.isArray(value?.lines)) {
      summary = { lines: value.lines.length, truncated: !!value.truncated }
    } else if (!result.isError && exec.name === 'grep' && Array.isArray(value?.matches)) {
      summary = { count: value.matches.length, truncated: value.matches.length > 40 }
    } else if (!result.isError && exec.name === 'glob' && Array.isArray(value?.paths)) {
      summary = { count: value.paths.length, truncated: value.paths.length > 60 }
    } else if (!result.isError && exec.name === 'todo_write' && value?.counts) {
      summary = value.counts
    }
    await call('/after', {
      name: exec.name, call_id: exec.callId, arguments: exec.arguments, is_subagent: isSubagent(exec),
      ok: !result.isError,
      value: (exec.name === 'read' || exec.name === 'todo_write') && !result.isError ? result.value : null,
      output: exec.name === 'mcp__netops__submit_answer' ? null : JSON.stringify(result.value ?? result).slice(0, 64000),
      summary,
    }, exec.signal)
    return result
  })
}
