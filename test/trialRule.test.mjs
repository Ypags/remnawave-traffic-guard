// Правило пробников (04.12.2026): кого отключаем сразу, кого не трогаем. Запуск: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { trialAction } from '../dist/trialRule.js'
import { buildUserCaption } from '../dist/messages.js'
import { renderCard } from '../dist/card.js'

const GB = 1024 ** 3
const cfg = { trialMaxDays: 10, trialCapBytes: 100 * GB, trialInstantBlock: true, trafficLimitBytes: 50 * GB }
const trial = (gb) => ({ createdAt: '2026-12-02T17:27:00Z', expireAt: '2026-12-05T17:27:00Z', lifetimeBytes: gb * GB }) // 3 дня
const paid = (gb) => ({ createdAt: '2026-11-01T00:00:00Z', expireAt: '2026-12-04T00:00:00Z', lifetimeBytes: gb * GB }) // 33 дня

test('пробник: 100 ГБ за всё время — отключаем, 63 ГБ (самый большой нормальный) — нет', () => {
	assert.equal(trialAction(trial(100), 0, cfg, false), 'trial-cap')
	assert.equal(trialAction(trial(543), 0, cfg, false), 'trial-cap')
	assert.equal(trialAction(trial(63), 10 * GB, cfg, false), null)
})

test('пробник: 50 ГБ за час — отключаем сразу, 49 ГБ — нет', () => {
	assert.equal(trialAction(trial(60), 50 * GB, cfg, false), 'trial-hour')
	assert.equal(trialAction(trial(60), 49 * GB, cfg, false), null)
})

test('платящих правило не касается, сколько бы ни качали', () => {
	assert.equal(trialAction(paid(900), 300 * GB, cfg, false), null)
})

test('поддержка включила пробник обратно — правило к нему больше не применяется', () => {
	assert.equal(trialAction(trial(500), 200 * GB, cfg, true), null)
})

test('выключатели: TRIAL_CAP_GB=0 и TRIAL_INSTANT_BLOCK=0', () => {
	assert.equal(trialAction(trial(500), 0, { ...cfg, trialCapBytes: 0 }, false), null)
	assert.equal(trialAction(trial(60), 80 * GB, { ...cfg, trialInstantBlock: false }, false), null)
})

test('нет дат подписки — не пробник (не рискуем)', () => {
	assert.equal(trialAction({ lifetimeBytes: 500 * GB }, 100 * GB, cfg, false), null)
})

const base = { level: 'blocked', step: 1, totalWarnings: 3, windowMinutes: 45, strikeResetDays: 30, resetAt: new Date() }

test('тексты пробнику: про подписку и «если вы не бот — в поддержку»', () => {
	const cap = buildUserCaption({ ...base, usedBytes: 104.2 * GB, limitBytes: 100 * GB, trial: 'trial-cap' })
	assert.match(cap, /Пробный трафик закончился/)
	assert.match(cap, /104,2 ГБ.*100 ГБ/)
	assert.match(cap, /Если вы не бот и достигли лимита случайно — напишите в поддержку, мы вам поможем\./)
	const hour = buildUserCaption({ ...base, usedBytes: 61 * GB, limitBytes: 50 * GB, trial: 'trial-hour' })
	assert.match(hour, /За 45 минут через VPN прошло <b>61,0 ГБ<\/b> при лимите 50 ГБ в час/)
	assert.match(hour, /Если вы не бот/)
	for (const c of [cap, hour]) assert.ok(c.length < 1024, 'влезает в подпись Telegram')
	// обычная лестница не изменилась
	assert.match(buildUserCaption({ ...base, usedBytes: 71 * GB, limitBytes: 50 * GB }), /Мы предупреждали 3 раза/)
})

test('карточки рисуются', () => {
	const common = { level: 'blocked', step: 1, totalWarnings: 3, windowMinutes: 45, server: 'Нидерланды', devices: 'Android', at: new Date() }
	assert.ok(renderCard({ ...common, usedBytes: 104 * GB, limitBytes: 100 * GB, badge: 'Пробный период', subtitle: 'скачано через VPN за пробный период', limitLabel: 'лимит пробника 100 ГБ' }).length > 10_000)
	assert.ok(renderCard({ ...common, usedBytes: 61 * GB, limitBytes: 50 * GB, badge: 'Пробный период' }).length > 10_000)
})
