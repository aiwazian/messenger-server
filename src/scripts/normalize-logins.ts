import { config } from 'dotenv'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client'
import { normalizeLogin } from '../common/utils/login.util'

const DRY_RUN_FLAG = '--dry-run'

type LoginOwner = {
	id: bigint
	login: string
}

type LoginRename = {
	id: bigint
	previousLogin: string
	login: string
}

async function main(): Promise<void> {
	const databaseUrl = process.env.DATABASE_URL
	if (!databaseUrl) {
		throw new Error('DATABASE_URL must be set')
	}

	const dryRun = process.argv.includes(DRY_RUN_FLAG)
	const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) })

	try {
		const users: LoginOwner[] = await prisma.user.findMany({
			select: { id: true, login: true },
			orderBy: { id: 'asc' }
		})

		const ownersByLogin = new Map<string, LoginOwner[]>()
		for (const user of users) {
			const normalized = normalizeLogin(user.login)
			ownersByLogin.set(normalized, [...(ownersByLogin.get(normalized) ?? []), user])
		}

		const renames: LoginRename[] = []
		let conflictedCount = 0

		for (const [normalized, owners] of ownersByLogin) {
			if (owners.length > 1) {
				conflictedCount += owners.length
				const ownerIds = owners.map((owner) => owner.id).join(', ')
				console.error(`conflict: login "${normalized}" is claimed by users ${ownerIds}`)
				continue
			}
			if (owners[0].login !== normalized) {
				renames.push({ id: owners[0].id, previousLogin: owners[0].login, login: normalized })
			}
		}

		if (!dryRun && renames.length > 0) {
			await prisma.$transaction(
				renames.map((rename) =>
					prisma.user.update({
						where: { id: rename.id },
						data: { login: rename.login }
					})
				)
			)
		}

		const verb = dryRun ? 'Would rename' : 'Renamed'
		for (const rename of renames) {
			console.log(`${verb} user ${rename.id}: "${rename.previousLogin}" -> "${rename.login}"`)
		}
		console.log(`${verb} ${renames.length} logins`)

		if (conflictedCount > 0) {
			console.error(
				`${conflictedCount} users hold logins that differ only by case and were left untouched, resolve them manually`
			)
			process.exitCode = 1
		}
	} finally {
		await prisma.$disconnect()
	}
}

config({ quiet: true })

main().catch((error: unknown) => {
	console.error(error)
	process.exitCode = 1
})
