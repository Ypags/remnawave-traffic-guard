/**
 * Проверка детектора ферм на настоящих данных панели — только чтение.
 * Печатает все группы, которые нашёл бы детектор, и кого из них он реально
 * взял бы в работу (активные пробники).
 *
 *   npm run farm-report            — устройства за FARM_LOOKBACK_DAYS
 *   npm run farm-report -- 200     — за 200 дней (вся история)
 */
import { loadConfig } from '../config.js'
import { FARM_REASON_LABEL, findSuspects, groupSuspects, isTrialUser } from '../farmDetector.js'
import { RemnawaveClient, type RemnawaveUser } from '../remnawaveClient.js'

const main = async (): Promise<void> => {
	const config = loadConfig()
	const client = new RemnawaveClient(config)
	const days = Number(process.argv[2]) || config.farmLookbackMs / 86_400_000
	const since = Date.now() - days * 86_400_000

	const devices = await client.getRecentHwidDevices(since)
	const active = new Map<number, RemnawaveUser>()
	for await (const page of client.iterateAllUsers(config.pageSize, 'ACTIVE')) for (const u of page) active.set(u.id, u)

	const groups = groupSuspects(devices, findSuspects(devices, config.farmMinClones))
	console.log(`Устройств за ${days} дн.: ${devices.length}, активных: ${active.size}, групп: ${groups.length}`)

	let targets = 0
	for (const g of groups) {
		const ips = [...new Set(g.devices.map((d) => d.requestIp))].join(', ')
		const models = [...new Set(g.devices.map((d) => `${d.deviceModel} ${d.userAgent}`))].join(' | ')
		console.log(`\nГруппа ${g.key}: ${g.userIds.length} акк. · ${models} · ${ips}`)
		for (const id of g.userIds) {
			const u = active.get(id)
			const trial = u ? isTrialUser(u.createdAt, u.expireAt, config.farmTrialMaxDays) : false
			if (u && trial) targets++
			const why = [...(g.reasons.get(id) ?? [])].map((r) => FARM_REASON_LABEL[r]).join('+')
			const state = u ? (trial ? 'АКТИВНЫЙ ПРОБНИК — в работу' : 'активный, НЕ пробник — не трогаю') : 'не активный'
			console.log(`  ${id} ${u?.username ?? ''} · ${why} · ${state}`)
		}
	}
	console.log(`\nВзял бы в работу: ${targets}`)
}

main().catch((error) => {
	console.error(error)
	process.exit(1)
})
