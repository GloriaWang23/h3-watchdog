import { EmailMessage } from 'cloudflare:email'

// Every 5 minutes: run each target's watchdog (it scales its RunPod endpoint(s) to 0 when a
// worker bills with no work) and email what it reports. A watchdog returns each alert-worthy
// incident once (its notifiedAt cursor), so one incident is one email. Targets are checked
// independently: one failing never skips the other.
//  - H3 Studio (h3-hf, h3-vlm-omni, h3-vlm-vl)  WATCHDOG_URL / secret WATCHDOG_SECRET
//  - optional second target                      VLM_WATCHDOG_URL / secret VLM_WATCHDOG_SECRET (unset since 2026-10-22)

const KIND_ZH = {
  IDLE_BURN: '空转计费，已强制停止 worker',
  STUCK: '任务卡死，已强制停止 worker',
  STALL: '排队停滞',
  HOLD: '熔断保持（多次异常，暂停自动恢复）',
  ERROR: '看门狗检查出错',
}
const OUTAGE_REPEAT_MS = 2 * 60 * 60 * 1000

// Plain-text UTF-8 mail through the Email Routing send_email binding (no third party).
const b64 = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str)))
const wrap76 = (str) => str.replace(/.{76}/g, '$&\r\n')

async function sendMail(env, subject, text) {
  const raw = [
    `From: H3 =?UTF-8?B?${b64('看门狗')}?= <${env.ALERT_FROM}>`,
    `To: <${env.ALERT_TO}>`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${env.ALERT_FROM.split('@')[1]}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(text)),
  ].join('\r\n')
  await env.MAIL.send(new EmailMessage(env.ALERT_FROM, env.ALERT_TO, raw))
}

const stamp = (d = new Date()) => d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })

function targets(env) {
  const list = [{ key: 'studio', name: 'H3 Studio', url: env.WATCHDOG_URL, secret: env.WATCHDOG_SECRET, site: env.SITE_URL, console: env.CONSOLE_URL }]
  if (env.VLM_WATCHDOG_URL && env.VLM_WATCHDOG_SECRET) {
    list.push({ key: 'vlm', name: 'H3 VLM', url: env.VLM_WATCHDOG_URL, secret: env.VLM_WATCHDOG_SECRET, site: env.VLM_SITE_URL, console: env.VLM_CONSOLE_URL })
  }
  return list
}

async function callWatchdog(t) {
  let last
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(t.url, {
        headers: { Authorization: `Bearer ${t.secret}`, 'x-watchdog-source': 'cloudflare' },
        signal: AbortSignal.timeout(25000),
      })
      if (r.ok) return await r.json()
      last = new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`)
      if (r.status === 401) break // a wrong secret will not fix itself
    } catch (e) {
      last = e
    }
    await new Promise((res) => setTimeout(res, 5000))
  }
  throw last
}

// The first target keeps the original state keys, so its outage cursor carries over.
const outageKey = (t) => (t.key === 'studio' ? 'outageMailedAt' : `outageMailedAt:${t.key}`)

async function runTarget(env, t) {
  let out
  try {
    out = await callWatchdog(t)
  } catch (e) {
    const prev = Number((await env.STATE.get(outageKey(t))) ?? 0)
    if (Date.now() - prev > OUTAGE_REPEAT_MS) {
      await sendMail(
        env,
        `[${t.name} 看门狗] 无法执行检查 · ${stamp()}`,
        `看门狗接口调用失败，本次没有检查 RunPod 计费状态。\n\n错误：${e.message}\n接口：${t.url}\n\n可能原因：网站故障、密钥失效。故障持续期间每 2 小时提醒一次，恢复后会再发一封。\nRunPod 控制台：${t.console}`,
      )
      await env.STATE.put(outageKey(t), String(Date.now()))
    }
    return { target: t.key, error: e.message }
  }
  if (await env.STATE.get(outageKey(t))) {
    await sendMail(env, `[${t.name} 看门狗] 已恢复正常 · ${stamp()}`, `看门狗接口恢复正常，检查已继续。\n本次结论：${out.state?.lastCheck?.verdict ?? '—'}`)
    await env.STATE.delete(outageKey(t))
  }
  const alerts = out.alerts ?? []
  if (alerts.length) {
    const s = out.snapshot ?? {}
    const lines = alerts.map((a) => `• ${stamp(new Date(a.at))}  ${a.endpoint ? `[${a.endpoint}] ` : ''}${KIND_ZH[a.kind] ?? a.kind}\n  ${a.detail ?? ''}`)
    const state = s.running != null ? `\n\n当前状态：运行中 worker ${s.running}，排队 ${s.queued ?? '—'}，执行中 ${s.inProgress ?? '—'}，估算花费 $${s.spendPerHr ?? '—'}/h` : ''
    await sendMail(
      env,
      `[${t.name} 看门狗] ${alerts[0].endpoint ? `${alerts[0].endpoint} ` : ''}${KIND_ZH[alerts[0].kind] ?? alerts[0].kind}${alerts.length > 1 ? ` 等 ${alerts.length} 条` : ''} · ${stamp()}`,
      `${lines.join('\n\n')}${state}\n看门狗结论：${out.state?.lastCheck?.verdict ?? '—'}\n\n工作台：${t.site}\nRunPod 控制台：${t.console}`,
    )
  }
  return { target: t.key, verdict: out.state?.lastCheck?.verdict, alerts: alerts.length }
}

export async function run(env) {
  // `wrangler kv key put --binding STATE testMail 1` -> the next run mails a test message.
  if (await env.STATE.get('testMail')) {
    await env.STATE.delete('testMail')
    await sendMail(env, `[H3 看门狗] 测试邮件 · ${stamp()}`, `这是一封测试邮件：Cloudflare 定时任务（每 5 分钟）已能通过 agentmailserver.com 给你发告警。\n当前检查：${targets(env).map((t) => t.name).join('、')}。\n\n之后只有出现空转被强制停止、任务卡死、熔断、看门狗出错，或看门狗本身无法运行时才会发邮件。`)
  }
  const results = []
  for (const t of targets(env)) results.push(await runTarget(env, t))
  if (results.some((r) => r.error)) throw new Error(results.filter((r) => r.error).map((r) => `${r.target}: ${r.error}`).join('; '))
  return results
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env).then((r) => console.log('watchdog', JSON.stringify(r))))
  },
}
