import test from 'node:test'
import assert from 'node:assert/strict'
import { buildProvisionalEstimate, callSolvy, normalizeSolvyAnalysis } from './solvyClient.js'

test('nested scope distinguishes explanation from implementation and bounds long builds', () => {
  const quote = scope => normalizeSolvyAnalysis({ title: 'Final project', taskType: 'Coursework', estimate: { scope, complexity: 'High', estimatedEffortHours: 40 } }).estimate
  assert.equal(quote('Explain how to build a web application in a report. No implementation required').high, 8000)
  for (const scope of ['Build a complete inventory management system with frontend, backend and database', 'Build a full-stack web application']) {
    assert.deepEqual(quote(scope).urgencyOptions.map(o => o.high), [30000, 45000, 60000])
  }
})

test('software comparison essays do not receive application development pricing', () => {
  const estimate = buildProvisionalEstimate({ title: 'Write a report comparing software database designs', taskType: 'Essay', complexity: 'Medium', estimatedEffortHours: 4 })
  assert.equal(estimate.low, 4500)
  assert.equal(estimate.high, 6500)
})

test('Gemini provider returns normalized Solvy analysis JSON', async (t) => {
  const previousKey = process.env.GEMINI_API_KEY
  const previousModel = process.env.GEMINI_MODEL
  const previousFetch = globalThis.fetch
  process.env.GEMINI_API_KEY = 'test-gemini-key'
  process.env.GEMINI_MODEL = 'gemini-test-model'
  t.after(() => {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = previousKey
    if (previousModel === undefined) delete process.env.GEMINI_MODEL
    else process.env.GEMINI_MODEL = previousModel
    globalThis.fetch = previousFetch
  })

  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /gemini-test-model:generateContent$/)
    assert.equal(options.headers['x-goog-api-key'], 'test-gemini-key')
    const request = JSON.parse(options.body)
    assert.equal(request.generationConfig.responseMimeType, 'application/json')
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ taskType: 'Report', title: 'Research report', subject: 'Business', deadline: null, citationStyle: 'APA 7', requiredSections: ['Introduction'], deliverables: ['Report'], missingInformation: ['deadline'], rubric: null, estimate: { complexity: 'Medium', suggestedDays: 5, notes: 'Provisional' } }) }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const raw = await callSolvy('analyze', { files: [] })
  const analysis = normalizeSolvyAnalysis(raw)
  assert.equal(analysis.provider, 'gemini')
  assert.equal(analysis.providerVersion, 'gemini-test-model')
  assert.equal(analysis.title, 'Research report')
  assert.deepEqual(analysis.requiredSections, ['Introduction'])
  assert.equal(analysis.estimate.currency, 'LKR')
  assert.equal(analysis.estimate.low, 4500)
  assert.equal(analysis.estimate.high, 6500)
  assert.equal(analysis.estimate.label, 'LKR 4,500 – 6,500')
})

test('end-to-end application scopes receive a realistic minimum range', () => {
  const estimate = buildProvisionalEstimate({
    complexity: 'Medium',
    estimatedEffortHours: 6,
    taskType: 'Software development project',
    title: 'Build a full-stack web application',
    deliverables: ['Frontend', 'Backend API', 'Database', 'Authentication', 'Testing', 'Deployment'],
  })
  assert.equal(estimate.complexity, 'Very high')
  assert.ok(estimate.estimatedEffortHours >= 16)
  assert.ok(estimate.low >= 22000)
  assert.ok(estimate.high > estimate.low)
  assert.equal(estimate.pricingBasis, 'End-to-end application scope')
  assert.equal(estimate.deliverables, undefined)
})

test('short guided group activities stay in the lightweight price band', () => {
  const estimate = buildProvisionalEstimate({
    complexity: 'Medium', estimatedEffortHours: 7, taskType: 'Group activity',
    title: 'Week 1 - 2-Hour Group Activity',
    scope: 'Guided HCI comparison worksheet and class discussion',
    deliverables: ['Initial analysis', 'Re-analysis', 'Discussion', 'Short report'],
  })
  assert.equal(estimate.complexity, 'Low')
  assert.equal(estimate.estimatedEffortHours, 3)
  assert.equal(estimate.low, 3000)
  assert.equal(estimate.high, 4500)
  assert.equal(estimate.pricingBasis, 'Short guided activity')
})

test('platform-scale systems separate effort from rush turnaround', () => {
  const estimate = buildProvisionalEstimate({
    complexity: 'Medium', estimatedEffortHours: 6,
    title: 'Full mobile operating platform',
    taskType: 'Application development',
    scope: 'Android and iOS mobile app with web admin console, multi-tenant roles, offline mode, audit trail and deployment',
    deliverables: ['Mobile app', 'Admin console', 'Backend API', 'Database', 'Authentication', 'Testing'],
  })
  assert.equal(estimate.complexity, 'Very high')
  assert.ok(estimate.estimatedEffortHours >= 40)
  assert.equal(estimate.pricingBasis, 'Platform-scale product scope')
  assert.equal(estimate.low, 20000)
  assert.equal(estimate.high, 30000)
  assert.equal(estimate.urgencyOptions.length, 3)
  assert.equal(estimate.urgencyOptions.find((item) => item.id === 'priority').labelPrice, 'LKR 30,000 – 45,000')
  assert.equal(estimate.urgencyOptions.find((item) => item.id === 'rush').labelPrice, 'LKR 45,000 – 60,000')
})

test('R statistics coursework follows the general student-friendly assignment range', () => {
  const estimate = buildProvisionalEstimate({
    complexity: 'High', estimatedEffortHours: 14,
    taskType: 'R programming and statistical analysis assignment',
    title: 'Statistical Methods Assignment 03',
    scope: 'Answer four questions using hypothesis tests, regression, R code, output and plots',
    deliverables: ['1(a) code and output', '1(b) interpretation', '2(a) regression', '2(b) output', '3(a) plot', '3(b) analysis', '4(c) code and output'],
  })
  assert.equal(estimate.complexity, 'High')
  assert.equal(estimate.estimatedEffortHours, 8)
  assert.equal(estimate.low, 6000)
  assert.equal(estimate.high, 8000)
  assert.equal(estimate.pricingBasis, 'High academic scope')
})

test('ordinary assignments never receive the former LKR 18,000 floor', () => {
  const estimate = buildProvisionalEstimate({
    complexity: 'Very high', estimatedEffortHours: 30,
    taskType: 'University assignment',
    title: 'Business strategy report and presentation',
    deliverables: ['Report', 'Presentation', 'References', 'Appendices', 'Charts', 'Reflection'],
  })
  assert.equal(estimate.estimatedEffortHours, 12)
  assert.equal(estimate.low, 8000)
  assert.equal(estimate.high, 12000)
  assert.equal(estimate.pricingBasis, 'Very high academic scope')
})
