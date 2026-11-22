import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hashPin, verifyPin, Throttle, Sessions, readCookie, withParam, redactUrl, PIN_PATTERN } from './lock.ts'

test('a PIN verifies against its own hash and nothing else', () => {
  const stored = hashPin('4821')
  assert.equal(verifyPin('4821', stored), true)
  assert.equal(verifyPin('4822', stored), false)
  assert.notEqual(hashPin('4821').hash, stored.hash, 'salted: the same PIN hashes differently each time')
})

test('only four digits make a PIN', () => {
  assert.ok(PIN_PATTERN.test('0000'))
  for (const bad of ['123', '12345', 'abcd', '12 4', '']) assert.ok(!PIN_PATTERN.test(bad), bad)
})

test('wrong guesses are free at first, then cost a doubling wait', () => {
  let now = 1_000_000
  const t = new Throttle(5, () => now)
  for (let i = 0; i < 4; i++) t.fail()
  assert.equal(t.retryIn(), 0)
  t.fail()
  assert.equal(t.retryIn(), 30_000)
  now += 30_000
  assert.equal(t.retryIn(), 0)
  t.fail()
  assert.equal(t.retryIn(), 60_000)
  for (let i = 0; i < 20; i++) t.fail()
  assert.equal(t.retryIn(), 15 * 60_000, 'capped')
  t.succeed()
  assert.equal(t.retryIn(), 0)
})

test('a session answers to its cookie token or its URL key, until idle or closed', () => {
  let now = 0
  const sessions = new Sessions(1000, () => now)
  const s = sessions.open()
  assert.equal(sessions.find(s.token), s)
  assert.equal(sessions.find(undefined, s.key), s)
  assert.equal(sessions.find('nope', 'nope'), undefined)

  now = 900
  assert.equal(sessions.find(s.token), s, 'use keeps it alive')
  now = 1800
  assert.equal(sessions.find(s.token), s)
  now = 2801
  assert.equal(sessions.find(s.token), undefined, 'idle past the limit')
  assert.equal(sessions.find(undefined, s.key), undefined)

  const again = sessions.open()
  sessions.close(again)
  assert.equal(sessions.find(again.token), undefined)
})

test('readCookie picks one cookie out of a header', () => {
  assert.equal(readCookie('a=1; mq_vault=abc123; b=2', 'mq_vault'), 'abc123')
  assert.equal(readCookie('xmq_vault=no', 'mq_vault'), undefined)
  assert.equal(readCookie(undefined, 'mq_vault'), undefined)
})

test('withParam joins correctly whatever the URL already has', () => {
  assert.equal(withParam('/api/stream/7', 'vk', 'k'), '/api/stream/7?vk=k')
  assert.equal(withParam('/api/transcode/7?caps=h264', 'vk', 'k'), '/api/transcode/7?caps=h264&vk=k')
  assert.equal(withParam('/api/transcode/7?', 'vk', 'k'), '/api/transcode/7?vk=k')
})

test('session keys never reach the log', () => {
  assert.equal(redactUrl('/api/transcode/7?caps=h264&vk=deadbeef&t=12'), '/api/transcode/7?caps=h264&vk=***&t=12')
  assert.equal(redactUrl('/api/stream/7?vk=deadbeef'), '/api/stream/7?vk=***')
  assert.equal(redactUrl('/api/catalog?type=movie'), '/api/catalog?type=movie')
})
