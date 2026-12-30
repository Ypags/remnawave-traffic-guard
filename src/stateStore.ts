import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { logger } from './logger.js'

/** Одна точка истории: момент опроса (мс) и значение lifetimeUsedTrafficBytes на тот момент. */
export interface Sample {
	t: number
	b: number
}

/** Счётчик превышений пользователя: сколько раз, когда первое и последнее. */
export interface Strike {
	count: number
	/** С первого предупреждения идёт отсчёт до обнуления. */
	firstAt: number
	lastAt: number
}

interface StateFileV1 {
	version: 1
	users: Record<string, Sample[]>
	/** Появилось вместе с предупреждениями; в старых файлах его нет. */
	strikes?: Record<string, Strike>
	/** Детектор ферм: когда был последний алерт по группе. */
	farm?: { alerts: Record<string, number> }
	/** Пробники, отключённые правилом пробников: id → когда. Снова активен — значит, включила поддержка. */
	trialBlocked?: Record<string, number>
	/** Бесплатная неделя: счётчик трафика на её начало; blocked — уже отключали по потолку. */
	freeWeek?: Record<string, { since: number; base: number; blocked?: boolean }>
}

const EMPTY_STATE: StateFileV1 = { version: 1, users: {} }

/**
 * Хранилище скользящего окна трафика на диске (JSON-файл).
 *
 * Храним на пользователя минимум точек, достаточный для расчёта прироста за
 * окно: все точки внутри окна + одна последняя точка ДО начала окна (якорь,
 * относительно которого считается прирост). Это держит файл маленьким даже
 * при тысячах пользователей и долгой работе процесса.
 *
 * Запись атомарна (tmp-файл + rename), чтобы не словить битый JSON при
 * падении процесса/контейнера посередине записи — история переживает рестарт.
 */
export class StateStore {
	private state: StateFileV1 = EMPTY_STATE

	constructor(private readonly filePath: string) {}

	load(): void {
		try {
			const raw = readFileSync(this.filePath, 'utf8')
			const parsed = JSON.parse(raw) as StateFileV1
			if (parsed.version === 1 && parsed.users) {
				this.state = parsed
				logger.info('Состояние окна загружено с диска', {
					file: this.filePath,
					users: Object.keys(parsed.users).length,
				})
				return
			}
			logger.warn('Файл состояния имеет неизвестный формат, начинаю с чистого листа', {
				file: this.filePath,
			})
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.warn('Не удалось прочитать файл состояния, начинаю с чистого листа', {
					file: this.filePath,
					error: String(error),
				})
			}
		}
		this.state = { version: 1, users: {} }
	}

	getStrike(userId: number): Strike | undefined {
		return this.state.strikes?.[String(userId)]
	}

	setStrike(userId: number, strike: Strike): void {
		this.state.strikes ??= {}
		this.state.strikes[String(userId)] = strike
	}

	clearStrike(userId: number): void {
		delete this.state.strikes?.[String(userId)]
	}

	/** Забывает счётчики, у которых с первого предупреждения прошло больше maxAgeMs. */
	pruneOldStrikes(maxAgeMs: number, now: number): void {
		for (const [key, strike] of Object.entries(this.state.strikes ?? {})) {
			if (now - strike.firstAt > maxAgeMs) delete this.state.strikes![key]
		}
	}

	getFarmAlertAt(groupKey: number): number | undefined {
		return this.state.farm?.alerts[String(groupKey)]
	}

	setFarmAlertAt(groupKey: number, now: number): void {
		this.state.farm ??= { alerts: {} }
		this.state.farm.alerts[String(groupKey)] = now
	}

	/** Забывает отметки детектора ферм старше maxAgeMs. */
	pruneFarm(maxAgeMs: number, now: number): void {
		if (!this.state.farm) return
		const { alerts } = this.state.farm
		for (const [key, at] of Object.entries(alerts)) if (now - at > maxAgeMs) delete alerts[key]
		this.state.farm = { alerts } // заодно убирает отметки «seen» из старых файлов
	}

	markTrialBlocked(userId: number, now: number): void {
		this.state.trialBlocked ??= {}
		this.state.trialBlocked[String(userId)] = now
	}

	/** Был отключён правилом пробников. Раз он снова в выгрузке активных — его включили вручную. */
	isTrialReleased(userId: number): boolean {
		return this.state.trialBlocked?.[String(userId)] !== undefined
	}

	pruneTrialBlocked(maxAgeMs: number, now: number): void {
		for (const [key, at] of Object.entries(this.state.trialBlocked ?? {})) {
			if (now - at > maxAgeMs) delete this.state.trialBlocked![key]
		}
	}

	/**
	 * Сколько скачано за бесплатную неделю. Первая встреча — начало отсчёта.
	 * null — потолок уже срабатывал, а человек снова активен: его включила поддержка.
	 */
	freeWeekUsed(userId: number, sample: Sample): number | null {
		this.state.freeWeek ??= {}
		const entry = (this.state.freeWeek[String(userId)] ??= { since: sample.t, base: sample.b })
		if (entry.blocked) return null
		if (sample.b < entry.base) entry.base = sample.b // счётчик в панели сбросили
		return sample.b - entry.base
	}

	markFreeWeekBlocked(userId: number): void {
		const entry = this.state.freeWeek?.[String(userId)]
		if (entry) entry.blocked = true
	}

	pruneFreeWeek(maxAgeMs: number, now: number): void {
		for (const [key, entry] of Object.entries(this.state.freeWeek ?? {})) {
			if (now - entry.since > maxAgeMs) delete this.state.freeWeek![key]
		}
	}

	/** Убирает историю трафика пользователя (неактивных не храним — меньше файл). */
	forgetUser(userId: number): void {
		delete this.state.users[String(userId)]
	}

	getSamples(userId: number): Sample[] {
		return this.state.users[String(userId)] ?? []
	}

	/**
	 * Добавляет новую точку и обрезает историю: оставляет все точки внутри
	 * окна [now - windowMs, now] плюс одну последнюю точку старше этого окна
	 * (якорь для расчёта прироста).
	 */
	recordSample(userId: number, sample: Sample, windowMs: number): void {
		const key = String(userId)
		const samples = this.state.users[key] ?? []
		samples.push(sample)
		samples.sort((a, b) => a.t - b.t)

		const cutoff = sample.t - windowMs
		let anchorIndex = -1
		for (let i = 0; i < samples.length; i++) {
			if (samples[i]!.t <= cutoff) anchorIndex = i
			else break
		}

		this.state.users[key] = anchorIndex >= 0 ? samples.slice(anchorIndex) : samples
	}

	/** Полностью заменяет историю пользователя одной точкой (используется при обнаружении сброса счётчика). */
	resetUser(userId: number, sample: Sample): void {
		this.state.users[String(userId)] = [sample]
	}

	/** Удаляет пользователей, по которым нет точек свежее maxAgeMs (например, удалённые из панели). */
	pruneStaleUsers(maxAgeMs: number, now: number): void {
		for (const key of Object.keys(this.state.users)) {
			const samples = this.state.users[key]!
			const last = samples[samples.length - 1]
			if (!last || now - last.t > maxAgeMs) {
				delete this.state.users[key]
			}
		}
	}

	persist(): void {
		mkdirSync(dirname(this.filePath), { recursive: true })
		const tmpPath = `${this.filePath}.tmp`
		writeFileSync(tmpPath, JSON.stringify(this.state))
		renameSync(tmpPath, this.filePath)
	}
}
