import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Аудит-лог предпринятых действий (JSON Lines, по одной записи на строку).
 * Нужен, чтобы быстро найти, кого и когда отключили (и вручную вернуть при
 * ошибке — см. README, раздел "как вернуть пользователя").
 */
export interface ActionLogEntry {
	t: string // ISO-время
	action: 'warning' | 'disable' | 'enable' | 'circuit-breaker' | 'farm-disable' | 'farm-over-limit' | 'trial-cap-disable' | 'free-week-cap-disable' | 'trial-hour-disable'
	userId?: number
	username?: string
	telegramId?: number | null
	incrementBytes?: number
	/** Номер превышения (1, 2 — предупреждения, 3 — блокировка). */
	strike?: number
	/** Ошибка доставки сообщения пользователю, если была. */
	notifyError?: string
	reason?: string
}

export const appendActionLog = (filePath: string, entry: ActionLogEntry): void => {
	mkdirSync(dirname(filePath), { recursive: true })
	appendFileSync(filePath, `${JSON.stringify(entry)}\n`)
}
