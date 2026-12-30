// Лестница платящих: ступень в час; админу — только аварии. Запуск: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TrafficGuard } from '../dist/trafficGuard.js'
import { loadConfig } from '../dist/config.js'
import { hourLimitBytes } from '../dist/hourLimit.js'

const GB = 1024 ** 3
const STEP = 5 * 60_000
const HOUR = 60 * 60_000
const START = Date.parse('2027-01-10T00:00:00Z')

/** Прогоняет часы работы с поддельной панелью. rate(userId, час) → ГБ в час. */
const simulate = async ({ users, hours, rate, devices = [], disableFails = false, freeUsers, freeListAge = 0, support }) => {
	const dir = mkdtempSync(join(tmpdir(), 'tg-test-'))
	process.env.REMNAWAVE_URL = 'http://panel.invalid'
	process.env.REMNAWAVE_API_TOKEN = 'test'
	delete process.env.TELEGRAM_BOT_TOKEN
	process.env.STATE_FILE_PATH = join(dir, 'state.json')
	process.env.ACTIONS_LOG_PATH = join(dir, 'actions.jsonl')
	if (freeUsers) process.env.FREE_USERS_FILE = join(dir, 'free.json')
	else delete process.env.FREE_USERS_FILE
	const guard = new TrafficGuard(loadConfig())
	const list = users.map((u) => ({ status: 'ACTIVE', username: String(u.id), telegramId: u.id, userTraffic: { lifetimeUsedTrafficBytes: 0 }, ...u }))
	const events = []
	const admin = []
	const realNow = Date.now
	const log = console.log, warn = console.warn, err = console.error
	console.log = console.warn = console.error = () => {}
	let now = START
	guard.store.load() // как в start(): у каждой симуляции своё состояние
	guard.client = {
		async *iterateAllUsers() { yield list.filter((u) => u.status === 'ACTIVE') },
		async disableUser(id) {
			if (disableFails) throw new Error('панель лежит')
			list.find((u) => u.id === id).status = 'DISABLED'
			events.push({ id, h: (now - START) / HOUR, what: 'disable' })
		},
		async getNodes() { return [] },
		async getHwidDevices() { return [] },
		async getRecentHwidDevices() { return devices },
	}
	guard.notifier = {
		async send(text) { admin.push(text) },
		async sendPhoto(id, _png, caption) { events.push({ id, h: (now - START) / HOUR, what: 'msg', caption }); return null },
	}
	try {
		Date.now = () => now
		for (let i = 0; i <= (hours * HOUR) / STEP; i++) {
			if (freeUsers) writeFileSync(process.env.FREE_USERS_FILE, JSON.stringify({ updatedAt: new Date(now - freeListAge).toISOString(), userIds: freeUsers }))
			await guard.runCycle()
			if (support) for (const u of list) if (u.status === 'DISABLED' && !u.returned) Object.assign(u, { status: 'ACTIVE', returned: true })
			now += STEP
			for (const u of list) if (u.status === 'ACTIVE') u.userTraffic.lifetimeUsedTrafficBytes += (rate(u.id, (now - START) / HOUR) * GB) / 12
		}
		let actions = []
		try { actions = readFileSync(process.env.ACTIONS_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch {}
		return { events, admin, actions }
	} finally {
		Date.now = realNow
		Object.assign(console, { log, warn, error: err })
		rmSync(dir, { recursive: true, force: true })
	}
}

const paid = (id) => ({ id, createdAt: '2026-09-01T00:00:00Z', expireAt: '2027-06-01T00:00:00Z' })
const trial = (id) => ({ id, createdAt: '2027-01-09T00:00:00Z', expireAt: '2027-01-12T00:00:00Z' })

test('качает без остановки — 1, 2, 3 с шагом в час, на 4-й отключение, админу тихо', async () => {
	const { events, admin, actions } = await simulate({ users: [paid(1)], hours: 8, rate: () => 60 })
	const msgs = events.filter((e) => e.what === 'msg')
	assert.equal(msgs.length, 4)
	for (let i = 1; i < 4; i++) {
		const gap = msgs[i].h - msgs[i - 1].h
		assert.ok(gap >= 1 && gap < 1.2, `шаг ${gap} ч`)
	}
	assert.match(msgs[2].caption, /последнее/)
	assert.match(msgs[3].caption, /Доступ приостановлен/)
	assert.deepEqual(actions.map((a) => a.action), ['warning', 'warning', 'warning', 'disable'])
	assert.deepEqual(admin, [], 'об отключении админу не пишем, в журнале оно есть')
})

test('пробник: по-прежнему отключаем сразу, админу тихо', async () => {
	const { events, admin, actions } = await simulate({ users: [trial(1)], hours: 3, rate: () => 80 })
	assert.ok(events.find((e) => e.what === 'disable').h <= 1)
	assert.equal(actions[0].action, 'trial-hour-disable')
	assert.deepEqual(admin, [])
})

test('отключить не вышло — админ узнаёт', async () => {
	const { admin } = await simulate({ users: [trial(1)], hours: 1, rate: () => 80, disableFails: true })
	assert.ok(admin.length > 0)
	assert.match(admin[0], /Не удалось отключить \(1\)/)
})

test('предохранитель: 6 нарушителей сразу — никого не трогаем, пишем админу', async () => {
	const { events, admin } = await simulate({ users: [1, 2, 3, 4, 5, 6].map(paid), hours: 1.1, rate: () => 60 })
	assert.equal(events.length, 0)
	assert.match(admin[0], /предохранитель сработал/)
})

const fake = (id) => ({ userId: id, hwid: `00000000-0000-4000-8000-00000000000${id}`, platform: 'Android', osVersion: '15', deviceModel: 'X', userAgent: 'Happ/3.15.2', requestIp: '192.0.2.1', createdAt: '2027-01-09T01:00:00Z' })

test('ферма: пока не качает — молчим, вместе больше 50 ГБ/ч — пишем раз в час', async () => {
	const users = [1, 2, 3].map(trial)
	const devices = [1, 2, 3].map(fake)
	const quiet = await simulate({ users, devices, hours: 3, rate: () => 0 })
	assert.deepEqual(quiet.admin, [])
	assert.deepEqual(quiet.actions, [])
	const loud = await simulate({ users, devices, hours: 1.5, rate: () => 20 })
	assert.equal(loud.admin.length, 1)
	assert.match(loud.admin[0], /Ферма качает больше лимита/)
})

test('лимит по числу устройств: до 5 — 50 ГБ, 7 — 70, 10 — 100, 0 в настройке — у всех 50', () => {
	const cfg = { trafficLimitBytes: 50 * GB, devicesIncluded: 5, extraDeviceBytes: 10 * GB }
	for (const [devices, gb] of [[null, 50], [undefined, 50], [0, 50], [1, 50], [4, 50], [5, 50], [7, 70], [10, 100]]) {
		assert.equal(hourLimitBytes(devices, cfg), gb * GB, `устройств: ${devices}`)
		assert.equal(hourLimitBytes(devices, { ...cfg, extraDeviceBytes: 0 }), 50 * GB)
	}
})

test('60 ГБ/ч: обычному предупреждение, с 7 и 10 устройствами — тихо; 80 ГБ/ч: семи пишем про 70 ГБ', async () => {
	const users = [paid(1), { ...paid(2), hwidDeviceLimit: 7 }, { ...paid(3), hwidDeviceLimit: 10 }]
	const calm = await simulate({ users, hours: 1.05, rate: () => 60 })
	assert.deepEqual(calm.events.map((e) => e.id), [1])
	assert.match(calm.events[0].caption, /50 ГБ в час/)
	const busy = await simulate({ users: users.slice(1), hours: 1.05, rate: () => 80 })
	assert.deepEqual(busy.events.map((e) => e.id), [2])
	assert.match(busy.events[0].caption, /70 ГБ в час/)
})

test('пробнику число устройств лимит не поднимает', async () => {
	const { events } = await simulate({ users: [{ ...trial(1), hwidDeviceLimit: 10 }], hours: 1.2, rate: () => 60 })
	assert.ok(events.some((e) => e.what === 'disable'))
	assert.match(events.find((e) => e.what === 'msg').caption, /50 ГБ в час/)
})

const old = (id, lifetime = 0) => ({ id, createdAt: '2026-06-13T00:00:00Z', expireAt: '2027-01-15T00:00:00Z', userTraffic: { lifetimeUsedTrafficBytes: lifetime * GB } })

test('бесплатная неделя: 45 ГБ/ч под часовым лимитом — отключение на 150 ГБ, прошлый трафик не в счёт', async () => {
	process.env.TRIAL_CAP_GB = '150'
	try {
		const { events, admin, actions } = await simulate({ users: [old(1, 60), old(2, 500)], freeUsers: [1], hours: 6, rate: () => 45 })
		assert.deepEqual(actions.map((a) => [a.userId, a.action]), [[1, 'free-week-cap-disable']], 'второй не в списке — его не трогаем')
		const off = events.find((e) => e.what === 'disable')
		assert.ok(off.h >= 3.3 && off.h < 3.5, `отключён через ${off.h} ч`)
		assert.match(events.find((e) => e.what === 'msg').caption, /За бесплатную неделю.*150 ГБ/)
		assert.deepEqual(admin, [])
	} finally {
		delete process.env.TRIAL_CAP_GB
	}
})

test('бесплатная неделя: обычный человек не задет; устаревший список — потолок молчит', async () => {
	const calm = await simulate({ users: [old(1)], freeUsers: [1], hours: 24, rate: () => 2 })
	assert.deepEqual(calm.actions, [])
	const stale = await simulate({ users: [old(1)], freeUsers: [1], freeListAge: 2 * HOUR, hours: 5, rate: () => 45 })
	assert.deepEqual(stale.actions, [])
})

test('бесплатная неделя: поддержка включила обратно — потолок больше не трогает', async () => {
	const { actions } = await simulate({ users: [old(1)], freeUsers: [1], hours: 8, rate: () => 45, support: true })
	assert.deepEqual(actions.map((a) => a.action), ['free-week-cap-disable'])
})
