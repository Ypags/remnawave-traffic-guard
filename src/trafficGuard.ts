import { appendActionLog } from './actionsLog.js'
import type { Config } from './config.js'
import { renderCard, type CardLevel } from './card.js'
import { logger } from './logger.js'
import { FARM_REASON_LABEL, findSuspects, groupSuspects, isTrialUser, type SuspectGroup } from './farmDetector.js'
import { buildUserCaption } from './messages.js'
import { RemnawaveClient, type RemnawaveHwidDevice, type RemnawaveUser } from './remnawaveClient.js'
import { StateStore } from './stateStore.js'
import { TelegramNotifier } from './telegramNotifier.js'
import { trialAction, type TrialAction } from './trialRule.js'

const MAX_WINDOW_STRETCH = 1.25 // окно 60 мин можно растянуть максимум до 75 мин
const STALE_USER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 // не видели в выгрузке 7 дней — забываем историю

const formatGb = (bytes: number): string => `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Понятный текст вместо сырой ошибки Telegram в отчёте админу (в журнале остаётся полная ошибка). */
export const describeNotifyError = (error: string): string => {
	const e = error.toLowerCase()
	if (e.includes('bot was blocked by the user')) return '🚫 пользователь заблокировал бота'
	if (e.includes('user is deactivated')) return '🚫 аккаунт Telegram удалён'
	if (e.includes('chat not found')) return '🚫 пользователь не запускал бота'
	if (e.includes('нет telegramid')) return '🚫 нет Telegram'
	return `❌ не доставлено: ${escapeHtml(error.slice(0, 80))}`
}

const COUNTRY_NAMES: Record<string, string> = {
	DE: 'Германия',
	NL: 'Нидерланды',
	FI: 'Финляндия',
	PL: 'Польша',
	GB: 'Великобритания',
	UK: 'Великобритания',
	FR: 'Франция',
	SE: 'Швеция',
	US: 'США',
	TR: 'Турция',
	KZ: 'Казахстан',
	LV: 'Латвия',
	EE: 'Эстония',
	LT: 'Литва',
	AT: 'Австрия',
	CH: 'Швейцария',
	RU: 'Россия',
}

/** Понятное название устройства: «iPhone 15», «Android», «Windows». */
const deviceLabel = (d: RemnawaveHwidDevice): string | null => {
	const model = d.deviceModel ?? ''
	const platform = (d.platform ?? '').toLowerCase()
	const ua = (d.userAgent ?? '').toLowerCase()
	if (/^(iphone|ipad)/i.test(model)) return model
	if (platform.startsWith('ios') || ua.includes('ios')) return 'iPhone'
	if (platform.startsWith('android') || ua.includes('android')) return 'Android'
	if (platform.startsWith('windows') || ua.includes('windows')) return 'Windows'
	if (platform.startsWith('mac') || platform.includes('darwin') || ua.includes('macos')) return 'Mac'
	if (platform.startsWith('linux') || ua.includes('linux')) return 'Linux'
	return null
}

interface Candidate {
	user: RemnawaveUser
	incrementBytes: number
	/** За сколько минут набран прирост (реальная длина окна по точкам). */
	windowMinutes: number
	/** Последняя точка: с неё начинаем новый час после предупреждения. */
	latestBytes: number
	/** ladder — обычная лестница предупреждений; trial-* — правило пробников (отключение сразу). */
	kind: 'ladder' | TrialAction
}

/** Результат расчёта прироста трафика пользователя за окно. */
type GrowthResult =
	| { kind: 'ok'; incrementBytes: number; windowMinutes: number }
	| { kind: 'insufficient-history' }
	| { kind: 'counter-reset' }

const evaluateGrowth = (store: StateStore, userId: number, windowMs: number): GrowthResult => {
	const samples = store.getSamples(userId)
	if (samples.length < 2) return { kind: 'insufficient-history' }

	const oldest = samples[0]!
	const latest = samples[samples.length - 1]!
	const cutoff = latest.t - windowMs

	// Самая старая точка в истории всё ещё внутри окна — значит, процесс не
	// работал достаточно долго (или пользователь только появился), чтобы
	// покрыть полное окно. Копим данные дальше, не оцениваем.
	if (oldest.t > cutoff) return { kind: 'insufficient-history' }

	// Якорь сильно старше окна — был перерыв в опросах (сервис или панель
	// лежали). Иначе трафик за несколько часов сравнили бы с лимитом за час.
	// Через windowMs якорь обновится сам.
	if (latest.t - oldest.t > windowMs * MAX_WINDOW_STRETCH) return { kind: 'insufficient-history' }

	const delta = latest.b - oldest.b
	if (delta < 0) return { kind: 'counter-reset' }

	return { kind: 'ok', incrementBytes: delta, windowMinutes: Math.round((latest.t - oldest.t) / 60_000) }
}

/**
 * Прирост за последний час «как есть», даже если истории меньше часа (новые
 * аккаунты фермы качают сразу). После перерыва в опросах — 0, как и в основном правиле.
 */
const recentIncrement = (store: StateStore, userId: number, windowMs: number): number => {
	const samples = store.getSamples(userId)
	if (samples.length < 2) return 0
	const oldest = samples[0]!
	const latest = samples[samples.length - 1]!
	if (latest.t - oldest.t > windowMs * MAX_WINDOW_STRETCH) return 0
	return Math.max(0, latest.b - oldest.b)
}

/** За сколько минут набран recentIncrement (длина истории в окне). */
const recentMinutes = (store: StateStore, userId: number): number => {
	const samples = store.getSamples(userId)
	if (samples.length < 2) return 0
	return Math.max(1, Math.round((samples[samples.length - 1]!.t - samples[0]!.t) / 60_000))
}

const TRIAL_BLOCKED_MEMORY_MS = 30 * 24 * 60 * 60 * 1000

interface ActiveTraffic {
	user: RemnawaveUser
	incrementBytes: number
}

const FARM_ALERT_EVERY_MS = 60 * 60 * 1000 // по одной группе — не чаще раза в час
const FARM_MEMORY_MS = 30 * 24 * 60 * 60 * 1000

export class TrafficGuard {
	private readonly client: RemnawaveClient
	private readonly store: StateStore
	private readonly notifier: TelegramNotifier

	constructor(private readonly config: Config) {
		this.client = new RemnawaveClient(config)
		this.store = new StateStore(config.stateFilePath)
		this.notifier = new TelegramNotifier(config)
	}

	start(): void {
		this.store.load()
		logger.info('remnawave-traffic-guard запущен', {
			limit: formatGb(this.config.trafficLimitBytes),
			windowMinutes: this.config.windowMs / 60_000,
			pollIntervalSeconds: this.config.pollIntervalMs / 1000,
		})

		void this.runCycle() // первый прогон сразу, не дожидаясь первого интервала
		this.timer = setInterval(() => void this.runCycle(), this.config.pollIntervalMs)
	}

	private timer: NodeJS.Timeout | undefined

	stop(): void {
		if (this.timer) clearInterval(this.timer)
	}

	async runCycle(): Promise<void> {
		const now = Date.now()
		const candidates: Candidate[] = []
		const activeTraffic = new Map<number, ActiveTraffic>()
		let scannedActive = 0
		let scannedTotal = 0

		try {
			// Просим у панели только активных: остальных правило не касается.
			// Кто перестал быть активным, просто пропадает из выгрузки — его историю
			// уберёт pruneStaleUsers через STALE_USER_MAX_AGE_MS.
			for await (const page of this.client.iterateAllUsers(this.config.pageSize, 'ACTIVE')) {
				for (const user of page) {
					scannedTotal++
					const bytes = user.userTraffic.lifetimeUsedTrafficBytes

					// Страховка, если панель проигнорирует фильтр: историю храним только
					// активным, иначе файл состояния раздувается в 15 раз.
					if (user.status !== 'ACTIVE') {
						this.store.forgetUser(user.id)
						continue
					}

					this.store.recordSample(user.id, { t: now, b: bytes }, this.config.windowMs)
					const growth = evaluateGrowth(this.store, user.id, this.config.windowMs)

					if (growth.kind === 'counter-reset') {
						logger.info('Обнаружен сброс накопительного счётчика трафика, перезапускаю историю', {
							userId: user.id,
							username: user.username,
						})
						this.store.resetUser(user.id, { t: now, b: bytes })
						continue
					}

					const recent = recentIncrement(this.store, user.id, this.config.windowMs)
					activeTraffic.set(user.id, { user, incrementBytes: recent })

					if (growth.kind !== 'insufficient-history') scannedActive++

					// Пробники: потолок на весь пробник и час без предупреждений. Часовой прирост
					// берём и по неполной истории: ферма начинает качать сразу после регистрации.
					const trial = trialAction(
						{ createdAt: user.createdAt, expireAt: user.expireAt, lifetimeBytes: bytes },
						recent,
						this.config,
						this.store.isTrialReleased(user.id),
					)
					if (trial) {
						candidates.push({
							user,
							incrementBytes: trial === 'trial-cap' ? bytes : recent,
							windowMinutes: recentMinutes(this.store, user.id),
							latestBytes: bytes,
							kind: trial,
						})
						continue
					}

					if (growth.kind === 'insufficient-history') continue

					if (growth.incrementBytes >= this.config.trafficLimitBytes) {
						candidates.push({
							user,
							incrementBytes: growth.incrementBytes,
							windowMinutes: growth.windowMinutes,
							latestBytes: bytes,
							kind: 'ladder',
						})
					}
				}
			}
		} catch (error) {
			logger.error('Прогон остановлен из-за ошибки запроса к Remnawave, попробую в следующий раз', {
				error: String(error),
			})
			return // не трогаем state.persist() с частично собранными данными этого прогона
		}

		// Фермы — до обычных ступеней: отключённых детектором ступени уже не касаются
		const farmDisabled = this.config.farmMode === 'off' ? new Set<number>() : await this.runFarmDetector(activeTraffic, now)
		const ladder = candidates.filter((c) => !farmDisabled.has(c.user.id))

		this.store.pruneStaleUsers(STALE_USER_MAX_AGE_MS, now)
		this.store.pruneOldStrikes(this.config.strikeResetMs, now)
		this.store.pruneFarm(FARM_MEMORY_MS, now)
		this.store.pruneTrialBlocked(TRIAL_BLOCKED_MEMORY_MS, now)
		this.store.persist()

		logger.info('Прогон завершён', {
			durationSec: Math.round((Date.now() - now) / 1000),
			scannedTotal,
			scannedActive,
			candidates: ladder.length,
			trialCandidates: ladder.filter((c) => c.kind !== 'ladder').length,
			farmDisabled: farmDisabled.size,
		})

		if (ladder.length === 0) return

		if (this.isCircuitBreakerTripped(ladder.length, scannedActive)) {
			await this.handleCircuitBreaker(ladder, scannedActive)
			return
		}

		await this.handleCandidates(ladder, now)
	}

	/**
	 * Детектор ферм (см. farmDetector.ts). Смотрит только на активные пробники.
	 * notify — пишет админу о новой группе и о группе, которая вместе качает
	 * больше лимита; block — такую группу ещё и отключает целиком.
	 * Возвращает id отключённых. Ошибка панели не мешает основной защите.
	 */
	private async runFarmDetector(active: Map<number, ActiveTraffic>, now: number): Promise<Set<number>> {
		const disabled = new Set<number>()
		let groups: SuspectGroup[]
		try {
			const devices = await this.client.getRecentHwidDevices(now - this.config.farmLookbackMs)
			groups = groupSuspects(devices, findSuspects(devices, this.config.farmMinClones))
		} catch (error) {
			logger.warn('Детектор ферм: не удалось получить устройства, пропускаю этот проход', { error: String(error) })
			return disabled
		}

		// В работу берём только активных пробников: платящих детектор не трогает никогда
		const isTarget = (id: number): boolean => {
			const a = active.get(id)
			return !!a && isTrialUser(a.user.createdAt, a.user.expireAt, this.config.farmTrialMaxDays)
		}
		const live = groups
			.map((g) => ({ group: g, members: g.userIds.filter(isTarget) }))
			.filter((x) => x.members.length > 0)

		const totalSuspects = live.reduce((sum, x) => sum + x.members.length, 0)
		if (totalSuspects > this.config.farmMaxSuspects) {
			// Похоже на ошибку признака (например, Happ сменил формат), а не на ферму
			if (now - (this.store.getFarmAlertAt(0) ?? 0) >= FARM_ALERT_EVERY_MS) {
				this.store.setFarmAlertAt(0, now)
				await this.notifier.send(
					'🛑 <b>Детектор ферм: предохранитель</b>\n\n' +
						`Подозрительных среди активных пробников — <b>${totalSuspects}</b>, это больше ${this.config.farmMaxSuspects}. ` +
						'Никого не трогаю: возможно, приложение поменяло формат данных. Проверь вручную.',
				)
			}
			logger.error('Детектор ферм: предохранитель', { totalSuspects })
			return disabled
		}

		for (const { group, members } of live) {
			const totalBytes = members.reduce((sum, id) => sum + (active.get(id)?.incrementBytes ?? 0), 0)
			const overLimit = totalBytes >= this.config.farmGroupLimitBytes
			const hasNew = members.some((id) => !this.store.isFarmSeen(id))
			const alertDue = now - (this.store.getFarmAlertAt(group.key) ?? 0) >= FARM_ALERT_EVERY_MS

			if (overLimit && this.config.farmMode === 'block') {
				const done: number[] = []
				const failed: string[] = []
				for (const id of members) {
					try {
						await this.client.disableUser(id)
						done.push(id)
						disabled.add(id)
						this.store.clearStrike(id)
						this.store.forgetUser(id)
						const user = active.get(id)!.user
						appendActionLog(this.config.actionsLogPath, {
							t: new Date().toISOString(),
							action: 'farm-disable',
							userId: id,
							username: user.username,
							telegramId: user.telegramId,
							incrementBytes: active.get(id)!.incrementBytes,
							reason: [...(group.reasons.get(id) ?? [])].join('+'),
						})
					} catch (error) {
						failed.push(`${id}: ${escapeHtml(String(error).slice(0, 80))}`)
					}
				}
				logger.warn('Детектор ферм: группа отключена', { group: group.key, disabled: done.length, failed: failed.length })
				await this.notifier.send(
					this.describeFarm('🛑 <b>Отключил ферму</b>', group, members, totalBytes, active) +
						(failed.length ? `\n\nНе удалось отключить:\n${failed.join('\n')}` : ''),
				)
			} else if ((overLimit && alertDue) || hasNew) {
				const title = overLimit
					? '⚠️ <b>Ферма качает больше лимита</b> · режим наблюдения, никого не отключил'
					: '🕵️ <b>Похоже на ферму</b> · пока просто смотрю'
				await this.notifier.send(this.describeFarm(title, group, members, totalBytes, active))
				appendActionLog(this.config.actionsLogPath, {
					t: new Date().toISOString(),
					action: overLimit ? 'farm-over-limit' : 'farm-suspect',
					reason: `группа ${group.key}: ${members.join(',')}`,
					incrementBytes: totalBytes,
				})
			} else {
				continue
			}

			this.store.setFarmAlertAt(group.key, now)
			for (const id of members) this.store.markFarmSeen(id, now)
		}

		return disabled
	}

	private describeFarm(
		title: string,
		group: SuspectGroup,
		members: number[],
		totalBytes: number,
		active: Map<number, ActiveTraffic>,
	): string {
		const reasons = new Set<string>()
		for (const id of members) for (const r of group.reasons.get(id) ?? []) reasons.add(FARM_REASON_LABEL[r])
		const pick = (f: (d: (typeof group.devices)[number]) => string | null): string =>
			[...new Set(group.devices.map(f).filter((v): v is string => !!v))].slice(0, 3).map(escapeHtml).join(', ') || '—'

		const lines = members
			.slice(0, 20)
			.map((id) => `• ${this.describeUser(active.get(id)!.user)} — ${formatGb(active.get(id)!.incrementBytes)}`)
		const more = members.length > 20 ? `\n…и ещё ${members.length - 20}` : ''

		return (
			`${title}\n\n` +
			`Аккаунтов: <b>${members.length}</b> (активные пробники) · вместе ${formatGb(totalBytes)} за час, лимит группы ${formatGb(this.config.farmGroupLimitBytes)}\n` +
			`Признаки: ${[...reasons].join(', ')}\n` +
			`Устройство: ${pick((d) => d.deviceModel)} · ${pick((d) => d.userAgent)}\n` +
			`Адрес подписки: ${pick((d) => d.requestIp)}\n\n` +
			`${lines.join('\n')}${more}`
		)
	}

	private isCircuitBreakerTripped(candidatesCount: number, scannedActive: number): boolean {
		if (candidatesCount > this.config.circuitBreakerMaxUsers) return true
		if (scannedActive === 0) return false
		const percent = (candidatesCount / scannedActive) * 100
		return percent > this.config.circuitBreakerMaxPercent
	}

	private async handleCircuitBreaker(candidates: Candidate[], scannedActive: number): Promise<void> {
		const percent = scannedActive > 0 ? ((candidates.length / scannedActive) * 100).toFixed(1) : 'н/д'

		logger.error('ПРЕДОХРАНИТЕЛЬ: слишком много кандидатов на отключение за один проход, никого не трогаю', {
			candidates: candidates.length,
			scannedActive,
			percent,
		})

		appendActionLog(this.config.actionsLogPath, {
			t: new Date().toISOString(),
			action: 'circuit-breaker',
			reason: `${candidates.length} кандидатов из ${scannedActive} активных (${percent}%)`,
		})

		const list = candidates
			.slice(0, 20)
			.map((c) => `• ${this.describeUser(c.user)} — +${formatGb(c.incrementBytes)}`)
			.join('\n')
		const more = candidates.length > 20 ? `\n…и ещё ${candidates.length - 20}` : ''

		await this.notifier.send(
			'🛑 <b>remnawave-traffic-guard: предохранитель сработал</b>\n\n' +
				`Под предупреждение или отключение попало <b>${candidates.length}</b> из ${scannedActive} активных пользователей (${percent}%).\n` +
				`Это больше лимита (абсолютный: ${this.config.circuitBreakerMaxUsers}, процентный: ${this.config.circuitBreakerMaxPercent}%).\n` +
				'Никого не отключаю — похоже, что-то сломалось (сброс счётчиков в панели, баг в правиле, аномальный трафик у всех и т.п.). Проверь вручную.\n\n' +
				`${list}${more}`,
		)
	}

	/**
	 * Каждое превышение — «страйк». Первые warningsBeforeBlock страйков —
	 * предупреждения, следующий — отключение. После предупреждения окно
	 * пользователя начинается заново: следующее предупреждение возможно только
	 * за новый полный час. Через strikeResetMs после первого предупреждения счётчик
	 * обнуляется.
	 */
	private async handleCandidates(candidates: Candidate[], now: number): Promise<void> {
		const report: string[] = []
		const failed: { candidate: Candidate; error: string }[] = []
		const nodeNames = await this.loadNodeNames()
		const limit = this.config.warningsBeforeBlock

		for (const candidate of candidates) {
			const { user, incrementBytes } = candidate
			const prev = this.store.getStrike(user.id)
			const isFresh = prev !== undefined && now - prev.firstAt <= this.config.strikeResetMs
			const strike = (isFresh ? prev.count : 0) + 1
			const firstAt = isFresh ? prev.firstAt : now
			const isTrial = candidate.kind !== 'ladder'
			const isBlock = isTrial || strike > limit

			if (isBlock) {
				try {
					await this.client.disableUser(user.id)
				} catch (error) {
					logger.error('Не удалось отключить пользователя', {
						userId: user.id,
						username: user.username,
						error: String(error),
					})
					failed.push({ candidate, error: String(error) })
					continue // окно не сбрасываем — попробуем на следующем проходе
				}
				// После ручного включения поддержкой человек начинает с чистого листа
				this.store.clearStrike(user.id)
				// Пробник, которого поддержка включит обратно, правило пробников больше не трогает
				if (isTrial) this.store.markTrialBlocked(user.id, now)
			} else {
				this.store.setStrike(user.id, { count: strike, firstAt, lastAt: now })
			}
			this.store.resetUser(user.id, { t: now, b: candidate.latestBytes })

			const level: CardLevel = isBlock ? 'blocked' : strike === limit ? 'last-warning' : 'warning'
			const resetAt = new Date(firstAt + this.config.strikeResetMs)
			const notifyError = await this.notifyUser(candidate, level, strike, resetAt, nodeNames)

			const logFields = {
				userId: user.id,
				username: user.username,
				telegramId: user.telegramId,
				strike,
				incrementGb: formatGb(incrementBytes),
				notifyError,
			}
			if (isTrial) logger.warn(`Пробник отключён по правилу пробников (${candidate.kind})`, logFields)
			else if (isBlock) logger.warn('Пользователь отключён после предупреждений', logFields)
			else logger.warn(`Предупреждение ${strike} из ${limit} за превышение трафика`, logFields)

			appendActionLog(this.config.actionsLogPath, {
				t: new Date().toISOString(),
				action: candidate.kind === 'trial-cap' ? 'trial-cap-disable' : candidate.kind === 'trial-hour' ? 'trial-hour-disable' : isBlock ? 'disable' : 'warning',
				userId: user.id,
				username: user.username,
				telegramId: user.telegramId,
				incrementBytes,
				strike,
				...(notifyError && { notifyError }),
			})

			// Админу пишем только об отключениях: предупреждения остаются в журнале действий
			if (isBlock) {
				const delivery = notifyError ? describeNotifyError(notifyError) : '✉️ доставлено'
				const what =
					candidate.kind === 'trial-cap'
						? `пробник, ${formatGb(incrementBytes)} за пробный период (потолок ${formatGb(this.config.trialCapBytes)})`
						: candidate.kind === 'trial-hour'
							? `пробник, ${formatGb(incrementBytes)} за ${candidate.windowMinutes} мин — без предупреждений`
							: `${formatGb(incrementBytes)} за ${candidate.windowMinutes} мин`
				report.push(`⛔️ Отключил: ${this.describeUser(user)} — ${what} · ${delivery}`)
			}
		}

		this.store.persist()
		await this.sendSummary(report, failed)
	}

	/** Карточка + текст пользователю в основного бота. Возвращает ошибку или undefined. */
	private async notifyUser(
		candidate: Candidate,
		level: CardLevel,
		strike: number,
		resetAt: Date,
		nodeNames: Map<string, string>,
	): Promise<string | undefined> {
		const { user } = candidate
		if (!user.telegramId) return 'нет telegramId'

		try {
			const nodeUuid = user.userTraffic.lastConnectedNodeUuid
			const server = (nodeUuid && nodeNames.get(nodeUuid)) || '—'
			const devices = await this.loadDevices(user.id)
			const isCap = candidate.kind === 'trial-cap'
			const trial = candidate.kind === 'ladder' ? undefined : candidate.kind
			const common = {
				level,
				step: strike,
				totalWarnings: this.config.warningsBeforeBlock,
				usedBytes: candidate.incrementBytes,
				limitBytes: isCap ? this.config.trialCapBytes : this.config.trafficLimitBytes,
				windowMinutes: candidate.windowMinutes,
			}
			const png = renderCard({
				...common,
				server,
				devices,
				at: new Date(),
				...(trial && { badge: 'Пробный период' }),
				...(isCap && {
					subtitle: 'скачано через VPN за пробный период',
					limitLabel: `лимит пробника ${Math.round(this.config.trialCapBytes / 1024 ** 3)} ГБ`,
				}),
			})
			const caption = buildUserCaption({ ...common, strikeResetDays: this.config.strikeResetDays, resetAt, trial })
			const button = level === 'blocked' ? { text: 'Написать в поддержку', url: this.config.supportUrl } : undefined
			const error = await this.notifier.sendPhoto(user.telegramId, png, caption, button)
			return error ?? undefined
		} catch (error) {
			return String(error)
		}
	}

	/** uuid ноды → страна по-русски. Ошибка панели не должна мешать предупреждению. */
	private async loadNodeNames(): Promise<Map<string, string>> {
		try {
			const nodes = await this.client.getNodes()
			return new Map(nodes.map((n) => [n.uuid, COUNTRY_NAMES[n.countryCode?.toUpperCase()] ?? n.countryCode ?? '—']))
		} catch (error) {
			logger.warn('Не удалось получить список нод для карточки', { error: String(error) })
			return new Map()
		}
	}

	private async loadDevices(userId: number): Promise<string> {
		try {
			const labels = (await this.client.getHwidDevices(userId)).map(deviceLabel).filter((l): l is string => !!l)
			let unique = [...new Set(labels)]
			// «iPhone» без модели рядом с «iPhone 15» — скорее всего тот же телефон
			if (unique.some((l) => /^iPhone /.test(l))) unique = unique.filter((l) => l !== 'iPhone')
			return unique.length > 0 ? unique.join(', ') : '—'
		} catch {
			return '—'
		}
	}

	private async sendSummary(report: string[], failed: { candidate: Candidate; error: string }[]): Promise<void> {
		if (report.length === 0 && failed.length === 0) return

		const lines: string[] = [
			`🛡 <b>traffic-guard</b> · лимит ${formatGb(this.config.trafficLimitBytes)} / ${this.config.windowMs / 60_000} мин`,
			'',
			...report,
		]
		if (failed.length > 0) {
			lines.push('', `Не удалось отключить (${failed.length}):`)
			for (const f of failed) {
				lines.push(`• ${this.describeUser(f.candidate.user)} — ${escapeHtml(f.error)}`)
			}
		}

		await this.notifier.send(lines.join('\n'))
	}

	private describeUser(user: RemnawaveUser): string {
		const parts = [`id=${user.id}`, user.username]
		if (user.telegramId) parts.push(`tg=${user.telegramId}`)
		return parts.join(' ')
	}
}
