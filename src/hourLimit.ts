export interface HourLimitConfig {
	/** Лимит за окно для обычной подписки, в байтах. */
	trafficLimitBytes: number
	/** До скольких устройств действует обычный лимит. */
	devicesIncluded: number
	/** Сколько добавлять к лимиту за каждое устройство сверх этого, в байтах; 0 — у всех один лимит. */
	extraDeviceBytes: number
}

/**
 * Лимит за окно с учётом числа устройств в подписке (hwidDeviceLimit в панели).
 * Берём купленное число, а не подключённое: иначе лимит скакал бы, когда человек
 * добавляет или удаляет устройство. Нет числа в панели — обычный лимит.
 */
export const hourLimitBytes = (deviceLimit: number | null | undefined, cfg: HourLimitConfig): number =>
	cfg.trafficLimitBytes + Math.max(0, (deviceLimit ?? 0) - cfg.devicesIncluded) * cfg.extraDeviceBytes
