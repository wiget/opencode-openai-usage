import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../index.ts"

async function setup(t, options = {}) {
  const forms = []
  let command, idle, rpc
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const primary = { used_percent: 75, limit_window_seconds: 18000, reset_at: now / 1000 + 3600 }
  const weekly = { used_percent: 5, limit_window_seconds: 604800, reset_at: now / 1000 + 86400 }
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ rate_limit: { primary_window: primary, secondary_window: weekly } }))
  const session = { model: { providerID: "openai" }, parentID: undefined }
  const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "mock-account" } }
  const auth = { type: "oauth", access: `test.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test` }
  await plugin.setup({
    options,
    integration: { connection: { active: async () => ({}), resolve: async () => auth } },
    rpc: { register: (_, handlers) => { rpc = handlers.get } },
    command: { transform: fn => fn({ add: entry => { command = entry } }) },
    session: {
      hook(name, fn) {
        assert.equal(name, "experimental.idle")
        idle = fn
      },
      get: async () => session,
      form: {
        list: async () => [...forms],
        create: async form => forms.push({ ...form, id: forms.length }),
        cancel: async ({ formID }) => forms.splice(forms.findIndex(f => f.id === formID), 1),
      },
    },
  })
  assert.equal(command.name, "limits")
  const input = { sessionID: "test" }
  return {
    forms, request, primary, weekly, session, auth,
    run: () => command.execute(input),
    check: idle && (() => idle(input)),
    rpc: () => rpc({}, { signal: new AbortController().signal }),
    expire: () => { now += 61_000 },
  }
}

test("limits shares RPC cache, replaces its own form and preserves unrelated forms", async t => {
  const { forms, run, rpc, request } = await setup(t)
  forms.push({ id: 0, title: "Other" })
  assert.equal((await rpc()).windows.length, 2)
  await run()
  await run()
  assert.equal(request.mock.callCount(), 1)
  assert.equal(forms.length, 2)
  assert.equal(forms[0].title, "Other")
  assert.match(forms[1].title, /5h: 25%, 7d: 95% left/)
  const [field] = forms[1].fields
  assert.equal(field.type, "string")
  assert.deepEqual(field.options, [{ value: "done", label: "Done" }])
  assert.equal(field.default, "done")
  assert.equal(field.custom, false)
  assert.match(forms[1].fields[0].description, /██▌░░░░░░░ 25% left\nResets in 1h 0m/)
  assert.doesNotMatch(JSON.stringify(forms), /mock-account|Bearer/)
})

test("warnings escalate once per window and rearm after reset", async t => {
  const { forms, check, primary, weekly, expire } = await setup(t)
  await check()
  assert.match(forms.pop().title, /5h: 25% left/)
  await check()
  assert.equal(forms.length, 0)
  primary.used_percent = 90
  weekly.used_percent = 91
  expire()
  await check()
  assert.match(forms.pop().title, /5h: 10%, 7d: 9% left/)
  primary.reset_at += 18000
  expire()
  await check()
  assert.match(forms.pop().title, /5h: 10% left/)
})

test("custom warnings skip children, other providers, pending forms and expired windows", async t => {
  const { session, primary, forms, check, request, expire } = await setup(t, { warningThresholds: [5] })
  session.parentID = "parent"
  await check()
  session.parentID = undefined
  session.model.providerID = "other"
  await check()
  assert.equal(request.mock.callCount(), 0)
  session.model.providerID = "openai"
  await check()
  primary.used_percent = 95
  primary.reset_at = 1
  expire()
  await check()
  assert.equal(forms.length, 0)
  primary.reset_at = Date.now() / 1000 + 3600
  expire()
  forms.push({ title: "Other" })
  await check()
  assert.equal(forms.pop().title, "Other")
  await check()
  assert.match(forms.pop().title, /5% left/)
})

test("warnings can be disabled; failed requests return a safe message", async t => {
  const { request, forms, check, run } = await setup(t, { warningThresholds: [] })
  assert.equal(check, undefined)
  request.mock.mockImplementation(async () => { throw new Error("private error") })
  await run()
  assert.match(forms[0].title, /unavailable/)
  assert.doesNotMatch(JSON.stringify(forms), /private error/)
})
