import { isTrialUser } from './farmDetector.js'

/**
 * Правило для пробников (решение автора 04.12.2026, после фермы 12,7 ТБ за 2 недели).
 *
 * Ферма регистрирует пробники и гоняет через каждый 100–640 ГБ в час. Обычная лестница
 * «3 предупреждения → отключение» даёт такому аккаунту ~3 часа и сотни гигабайт, а IP
 * ноды после этого попадает под заморозку ТСПУ — ломается у всех.
 *
 * Для пробника (подписка не длиннее TRIAL_MAX_DAYS от создания) — две вещи:
 * - потолок TRIAL_CAP_GB на весь пробник (по умолчанию 100 ГБ). За 14 дней до 04.12 у
 *   нормальных пробников максимум был ~63 ГБ, у 95 % — до 41 ГБ; выше 190 ГБ — только ферма;
 * - превышение часового лимита (TRAFFIC_LIMIT_GB) — отключение сразу, без предупреждений.
 *
 * Платящих не касается. Если поддержка включила пробник обратно — правило к нему больше
 * не применяется (released), дальше его ведёт обычная лестница.
 */
export type TrialAction = 'trial-cap' | 'trial-hour'

export interface TrialRuleConfig {
	trialMaxDays: number
	/** 0 — потолок выключен. */
	trialCapBytes: number
	trialInstantBlock: boolean
	/** Часовой лимит, общий с лестницей. */
	trafficLimitBytes: number
}

export interface TrialUserView {
	createdAt?: string
	expireAt?: string
	lifetimeBytes: number
}

export const trialAction = (
	user: TrialUserView,
	hourBytes: number,
	cfg: TrialRuleConfig,
	released: boolean,
): TrialAction | null => {
	if (released) return null
	if (!isTrialUser(user.createdAt, user.expireAt, cfg.trialMaxDays)) return null
	if (cfg.trialCapBytes > 0 && user.lifetimeBytes >= cfg.trialCapBytes) return 'trial-cap'
	if (cfg.trialInstantBlock && hourBytes >= cfg.trafficLimitBytes) return 'trial-hour'
	return null
}
