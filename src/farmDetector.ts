import type { HwidDeviceRecord } from './remnawaveClient.js'

/**
 * Детектор ферм: пачки фейковых аккаунтов, которые качают каждый понемногу
 * (ниже лимита на одного), а вместе — терабайты.
 *
 * Признаки выбраны по данным панели (проверено 28.11.2026 на всех ~18 тыс.
 * устройствах с мая): под них попали только две фермы, ни одного обычного
 * пользователя.
 *
 *  - «Поддельный Happ»: Android-клиент называет себя Happ, но номер устройства
 *    в формате UUID. Настоящий Happ на Android всегда шлёт 16 hex-символов
 *    (5195 устройств из 5195), UUID был только у фермы.
 *  - «Клоны»: 3+ аккаунта за сутки с одного адреса, у которых устройство
 *    совпадает до мелочей (платформа, версия ОС, модель, приложение с версией),
 *    а номера устройств разные. С порогом 2 попадала реальная семья — поэтому 3.
 *
 * Здесь только расчёт, без запросов и действий — так его легко проверить.
 */

export type FarmReason = 'fake-happ' | 'clone'

export const FARM_REASON_LABEL: Record<FarmReason, string> = {
	'fake-happ': 'поддельный Happ',
	clone: 'клоны',
}

export interface SuspectGroup {
	/** Наименьший userId группы — устойчивый ключ для антиспама сообщений. */
	key: number
	userIds: number[]
	reasons: Map<number, Set<FarmReason>>
	/** Устройства участников (для текста сообщения). */
	devices: HwidDeviceRecord[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const UUID4_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export const isFakeHapp = (d: HwidDeviceRecord): boolean =>
	d.platform === 'Android' && /^Happ\//.test(d.userAgent ?? '') && UUID4_LOWER.test(d.hwid)

const cloneKey = (d: HwidDeviceRecord): string | null => {
	if (!d.userAgent || !d.requestIp) return null
	return [d.platform ?? '', d.osVersion ?? '', d.deviceModel ?? '', d.userAgent, d.requestIp].join('\u0001')
}

/** userId → какие признаки сработали. */
export const findSuspects = (devices: HwidDeviceRecord[], minClones: number): Map<number, Set<FarmReason>> => {
	const reasons = new Map<number, Set<FarmReason>>()
	const mark = (userId: number, reason: FarmReason): void => {
		const set = reasons.get(userId) ?? new Set<FarmReason>()
		set.add(reason)
		reasons.set(userId, set)
	}

	for (const d of devices) if (isFakeHapp(d)) mark(d.userId, 'fake-happ')

	const byKey = new Map<string, HwidDeviceRecord[]>()
	for (const d of devices) {
		const key = cloneKey(d)
		if (!key) continue
		const list = byKey.get(key) ?? []
		list.push(d)
		byKey.set(key, list)
	}

	for (const list of byKey.values()) {
		if (list.length < minClones) continue
		list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
		// Скользящее окно в сутки: в нём должно быть minClones разных аккаунтов и номеров устройств
		let left = 0
		for (let right = 0; right < list.length; right++) {
			const tRight = Date.parse(list[right]!.createdAt)
			while (tRight - Date.parse(list[left]!.createdAt) > DAY_MS) left++
			const window = list.slice(left, right + 1)
			const users = new Set(window.map((d) => d.userId))
			const hwids = new Set(window.map((d) => d.hwid))
			if (users.size >= minClones && hwids.size >= minClones) {
				for (const userId of users) mark(userId, 'clone')
			}
		}
	}

	return reasons
}

/**
 * Склеивает подозрительных в группы: общий адрес подписки или общий «отпечаток»
 * устройства — одна ферма. Трафик группы потом считается вместе.
 */
export const groupSuspects = (devices: HwidDeviceRecord[], reasons: Map<number, Set<FarmReason>>): SuspectGroup[] => {
	const parent = new Map<number, number>()
	const find = (x: number): number => {
		let root = x
		while (parent.get(root) !== root) root = parent.get(root)!
		parent.set(x, root)
		return root
	}
	const union = (a: number, b: number): void => {
		const ra = find(a)
		const rb = find(b)
		if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb))
	}

	for (const userId of reasons.keys()) parent.set(userId, userId)

	const suspectDevices = devices.filter((d) => reasons.has(d.userId))
	const firstByLink = new Map<string, number>()
	for (const d of suspectDevices) {
		const links = [d.requestIp ? `ip:${d.requestIp}` : null, cloneKey(d) ? `fp:${cloneKey(d)}` : null]
		for (const link of links) {
			if (!link) continue
			const first = firstByLink.get(link)
			if (first === undefined) firstByLink.set(link, d.userId)
			else union(first, d.userId)
		}
	}

	const groups = new Map<number, SuspectGroup>()
	for (const userId of reasons.keys()) {
		const root = find(userId)
		const group: SuspectGroup = groups.get(root) ?? { key: root, userIds: [], reasons: new Map(), devices: [] }
		group.userIds.push(userId)
		group.reasons.set(userId, reasons.get(userId)!)
		groups.set(root, group)
	}
	for (const d of suspectDevices) groups.get(find(d.userId))!.devices.push(d)
	for (const g of groups.values()) g.userIds.sort((a, b) => a - b)

	return [...groups.values()].sort((a, b) => b.userIds.length - a.userIds.length)
}

/** Пробник: подписка от создания не длиннее maxDays (оплата продлевает срок минимум на месяц). */
export const isTrialUser = (createdAt: string | undefined, expireAt: string | undefined, maxDays: number): boolean => {
	const created = Date.parse(createdAt ?? '')
	const expire = Date.parse(expireAt ?? '')
	if (!Number.isFinite(created) || !Number.isFinite(expire)) return false
	return expire - created <= maxDays * DAY_MS
}
