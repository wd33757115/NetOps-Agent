// Compatibility boundary for pinned SDK 0.1.5rc1: its JSON-RPC server always
// calls agents.create. Use the public native resume API for an existing root
// session, and run explicit slash commands (e.g. /compact) while the resumed
// agent is idle before the turn starts. Persistence errors propagate.
exports.name = 'netops-durable-session'
exports.inject = ['agents', 'sessionPersistence']
exports.apply = (ctx) => {
  const create = ctx.agents.create.bind(ctx.agents)
  const reportCommandResult = async (payload) => {
    const callback = process.env.NETOPS_DSH_CALLBACK
    const token = process.env.NETOPS_DSH_RUN_TOKEN
    if (!callback || !token) return
    try {
      await fetch(callback + '/command-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      })
    } catch {
      // Best-effort reporting; Bridge falls back cleanly.
    }
  }
  ctx.agents.create = async (options) => {
    if (options.sessionId !== process.env.NETOPS_DSH_SESSION_ID) return create(options)
    const existing = await ctx.sessionPersistence.stat(options.sessionId)
    const handle = existing
      ? await ctx.agents.resume({
          resumeSessionId: options.sessionId,
          agentOptions: options.agentOptions,
        })
      : await create(options)
    const slash = (process.env.NETOPS_DSH_SLASH_COMMAND || '').trim()
    if (slash) {
      const commands = ctx.get('commands')
      if (!commands) {
        await reportCommandResult({ command: slash, kind: 'error', text: '当前会话未启用命令服务。' })
      } else {
        try {
          const outcome = await commands.execute(handle.agent, slash, [], new AbortController().signal)
          const res = outcome?.result || { kind: 'error', text: `不支持的命令：${slash}` }
          await reportCommandResult({ command: slash, kind: res.kind, text: res.text || '' })
        } catch (err) {
          await reportCommandResult({ command: slash, kind: 'error', text: String(err?.message || err) })
        }
      }
    }
    return handle
  }
}
