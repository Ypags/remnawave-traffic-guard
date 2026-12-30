import { readFileSync } from 'node:fs'
import { logger } from './logger.js'

/**
 * Бесплатный период у старых аккаунтов (с 30.12.2026).
 *
 * Правило пробников узнаёт пробник по датам в панели: от создания до конца подписки
 * не больше TRIAL_MAX_DAYS. Старый аккаунт, который взял бесплатную неделю, под это не
 * попадает и считался платящим: один такой скачал ~1 ТБ за три дня.
 *
 * Кто не платил, панель не знает, поэтому список готовит внешний скрипт из базы бота:
 *   { "updatedAt": "2026-12-30T16:00:00Z", "userIds": [1, 2, 3] }   — id пользователей в панели.
 * Нет файла, битый или старше часа — никого не считаем бесплатным, работает обычная лестница.
 */
const MAX_AGE_MS = 60 * 60 * 1000

export const parseFreeUsers = (raw: string, now: number): Set<number> => {
	const data = JSON.parse(raw) as { updatedAt?: unknown; userIds?: unknown }
	const updatedAt = Date.parse(String(data.updatedAt))
	if (!Number.isFinite(updatedAt) || !Array.isArray(data.userIds)) throw new Error('неизвестный формат')
	if (now - updatedAt > MAX_AGE_MS) throw new Error(`список устарел, обновлён ${String(data.updatedAt)}`)
	return new Set(data.userIds.filter((id): id is number => Number.isInteger(id)))
}

export const loadFreeUsers = (path: string | undefined, now: number): Set<number> => {
	if (!path) return new Set()
	try {
		return parseFreeUsers(readFileSync(path, 'utf8'), now)
	} catch (error) {
		logger.warn('Список бесплатных недель не прочитан, потолок к ним в этот проход не применяю', { error: String(error) })
		return new Set()
	}
}
