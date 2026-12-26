import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Stripe from 'stripe'
import { fileURLToPath } from 'node:url'

const port = 4177
const base = `http://127.0.0.1:${port}`

function client() {
  let cookie = ''
  return {
    async call(path, options = {}) {
      const headers = { ...(options.headers || {}), ...(cookie ? { cookie } : {}) }
      const response = await fetch(base + path, { ...options, headers })
      const setCookie = response.headers.get('set-cookie')
      if (setCookie) cookie = setCookie.split(';')[0]
      if (options.binary) return { response, body: Buffer.from(await response.arrayBuffer()) }
      const text = await response.text()
      const body = response.headers.get('content-type')?.includes('application/json') ? (text ? JSON.parse(text) : null) : text
      return { response, body }
    },
  }
}

async function waitForServer() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) return } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Server did not start')
}

test('Student flow is authenticated, idempotent, and ownership-scoped', async (t) => {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const cwd = fs.mkdtempSync(path.join(root, '.qa-'))
  for (const file of fs.readdirSync(root).filter(name => name.endsWith('.js'))) fs.copyFileSync(path.join(root, file), path.join(cwd, file))
  const secret = crypto.randomUUID()
  const sandbox = process.env.QA_STRIPE === '1'
  if (sandbox) assert.match(process.env.STRIPE_SECRET_KEY || '', /^sk_test_/)
  const server = spawn(process.execPath, [...(sandbox ? ['--use-system-ca'] : []), 'index.js'], { cwd, env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', PORT: String(port),
    ADMIN_DEMO_SESSION: '1', EXPERT_DEMO_SESSION: '1', DEV_DEMO_SESSION: '0', STRIPE_SECRET_KEY: sandbox ? process.env.STRIPE_SECRET_KEY : 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: secret, NODE_USE_SYSTEM_CA: '1'
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  let startupError = ''
  server.stderr.on('data', (chunk) => { startupError += chunk.toString() })
  server.stdout.on('data', (chunk) => { startupError += chunk.toString() })
  t.after(async () => {
    if (server.exitCode === null && !server.signalCode) await new Promise(resolve => { server.once('exit', resolve); server.kill() })
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  try { await waitForServer() } catch { throw new Error(startupError || 'Server did not start') }

  const studentA = client()
  const studentB = client()
  const suffix = crypto.randomUUID()
  const policyResponse = await fetch(`${base}/api/policies/current`)
  assert.equal(policyResponse.status, 200)
  const { policies } = await policyResponse.json()
  const policyConsents = policies.map(({ id, version, contentHash }) => ({ id, version, contentHash, acceptedAt: new Date().toISOString() }))
  const register = async (api, email) => {
    const result = await api.call('/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test Student', email, password: 'correct horse battery staple', policyConsents }) })
    assert.equal(result.response.status, 201)
  }
  await register(studentA, `a-${suffix}@example.com`)
  await register(studentB, `b-${suffix}@example.com`)

  const setup = await studentA.call('/api/student/task-creation/session', { method: 'POST' })
  assert.equal(setup.response.status, 201)
  const sessionId = setup.body.session.id

  const form = new FormData()
  const pngBrief = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('brief')])
  form.append('file', new Blob([pngBrief], { type: 'image/png' }), 'brief.png')
  form.append('kind', 'brief')
  form.append('sessionId', sessionId)
  const upload = await studentA.call('/api/student/task-creation/files', { method: 'POST', body: form })
  assert.equal(upload.response.status, 201)
  const fileId = upload.body.file.id

  const analysis = await studentA.call('/api/student/task-creation/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileIds: [fileId], sessionId }) })
  assert.equal(analysis.response.status, 202)
  let analyzed
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await studentA.call(`/api/student/task-creation/analysis-jobs/${analysis.body.job.id}`)
    if (result.body.analysis) { analyzed = result.body.analysis; break }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(analyzed?.status, 'COMPLETED')
  assert.equal(analyzed?.estimate?.currency, 'LKR')
  assert.ok(analyzed?.estimate?.low > 0)
  assert.ok(analyzed?.estimate?.high > analyzed?.estimate?.low)

  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': `create-${suffix}` }
  const payload = JSON.stringify({ fileIds: [fileId], analysisId: analyzed.id })
  const created = await studentA.call('/api/student/task-creation/tasks', { method: 'POST', headers, body: payload })
  const replayed = await studentA.call('/api/student/task-creation/tasks', { method: 'POST', headers, body: payload })
  assert.equal(created.response.status, 201)
  assert.equal(created.body.task.status, 'FEASIBILITY_REVIEW')
  assert.equal(replayed.response.status, 200)
  assert.equal(replayed.body.replayed, true)
  assert.equal(replayed.body.task.id, created.body.task.id)

  const conversations = await studentA.call('/api/student/conversations')
  assert.equal(conversations.response.status, 200)
  assert.equal(conversations.body.conversations.length, 1)
  const conversationId = conversations.body.conversations[0].id
  const sent = await studentA.call(`/api/student/conversations/${conversationId}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Please confirm the review requirements.' }) })
  assert.equal(sent.response.status, 201)
  const messages = await studentA.call(`/api/student/conversations/${conversationId}/messages`)
  assert.equal(messages.body.messages.length, 1)
  const payment = await studentA.call('/api/student/payments/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: created.body.task.id, idempotencyKey: `payment-${suffix}` }) })
  assert.equal(payment.response.status, 409)
  const explain = await studentA.call(`/api/student/explain/tasks/${created.body.task.id}/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'explain', question: 'What is the task asking?' }) })
  assert.equal(explain.response.status, 409)

  const access = await studentA.call(`/api/student/files/${fileId}/access`)
  assert.equal(access.response.status, 200)
  const download = await studentA.call(access.body.signedUrl)
  assert.equal(download.response.status, 200)

  const forbiddenTask = await studentB.call(`/api/student/tasks/${created.body.task.id}/preview`)
  const forbiddenFile = await studentB.call(`/api/student/files/${fileId}/access`)
  assert.equal(forbiddenTask.response.status, 404)
  assert.equal(forbiddenFile.response.status, 404)

  const admin = client(), expert = client()
  const post = async (actor, url, data, status = 200) => {
    const result = await actor.call('/api/' + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
    assert.equal(result.response.status, status, url + ' ' + result.response.status + ' ' + result.body?.error)
    return result.body
  }
  const taskId = created.body.task.id
  const task = 'admin/tasks/' + taskId
  const plans = 'student/payments/plans/'
  const proposal = { scope: 'Review and explain the supplied worksheet', delivery: new Date(Date.now()+86400000).toISOString(), revisionAllowance: 1, price: 8000 }
  await post(admin, task + '/plan', proposal, 409)
  await post(admin, task + '/review', { action: 'approve' })
  const original = (await post(admin, task + '/plan', proposal, 201)).plan
  const offer = { proposedPrice: 6500, message: 'Please reduce the review scope.' }
  await post(studentB, plans + original.id + '/negotiate', offer, 404)
  await post(studentA, plans + original.id + '/negotiate', offer, 201)
  await post(studentA, plans + original.id + '/accept', {}, 409)
  const plan = (await post(admin, task + '/plan', { ...proposal, price: 6500 }, 201)).plan
  await post(studentA, plans + original.id + '/accept', {}, 409)
  await post(studentA, plans + plan.id + '/accept', {})
  await post(admin, task + '/assign', { expertId: 'demo-expert' }, 409)
  const db = path.join(cwd, 'data', 'tasks.json')
  const read = () => JSON.parse(fs.readFileSync(db, 'utf8'))
  let providerId = 'cs_test_' + suffix
  if (sandbox) {
    const checkout = await post(studentA, 'student/payments/checkout', { taskId, planId: plan.id }, 201)
    providerId = read().payments.find(p => p.id === checkout.paymentId).providerId
    assert.match(providerId, /^cs_test_/)
  } else {
    const state = read()
    state.payments.push({ id: suffix, providerId, studentId: plan.studentId, taskId, planId: plan.id, amount: 6500, currency: 'lkr', status: 'pending' })
    fs.writeFileSync(db, JSON.stringify(state))
  }
  const event = JSON.stringify({ id: 'evt_' + suffix, type: 'checkout.session.completed', data: { object: { id: providerId, amount_total: 650000, currency: 'lkr', payment_status: 'paid', metadata: { taskId, studentId: plan.studentId } } } })
  const signature = Stripe.webhooks.generateTestHeaderString({ payload: event, secret })
  const webhook = sig => admin.call('/api/payments/stripe/webhook', { method: 'POST', body: event, headers: { 'Content-Type': 'application/json', 'stripe-signature': sig } })
  assert.equal((await webhook('invalid')).response.status, 400)
  assert.equal((await webhook(signature)).response.status, 200)
  assert.equal((await webhook(signature)).body.duplicate, true)
  const { assignmentId } = await post(admin, task + '/assign', { expertId: 'demo-expert' }, 201)
  const work = 'expert/assignments/' + assignmentId
  const submission = new FormData()
  submission.append('section', 'submission')
  submission.append('file', new Blob([pngBrief], { type: 'image/png' }), 'review.png')
  const uploaded = await expert.call('/api/' + work + '/files', { method: 'POST', body: submission })
  assert.ok(uploaded.response.ok, uploaded.body.error)
  await post(expert, work + '/qa/submit', {})
  await post(admin, 'admin/qa/' + assignmentId + '/outcome', { outcome: 'approved' })
  await post(expert, work + '/delivery', {})
  const delivered = read().deliveryFiles.find(file => file.taskId === taskId)
  const downloadPath = '/api/student/files/' + delivered.id + '/access'
  assert.equal((await studentB.call(downloadPath)).response.status, 404)
  const signed = await studentA.call(downloadPath)
  assert.equal(signed.response.status, 200)
  const fileResponse = await studentA.call(signed.body.signedUrl, { binary: true })
  assert.equal(fileResponse.response.status, 200)
  assert.deepEqual(fileResponse.body, pngBrief)
  await post(studentA, 'student/dossiers/' + taskId + '/delivery/accept', {})
  assert.equal(read().tasks.find(t => t.id === taskId).status, 'COMPLETED')
})
