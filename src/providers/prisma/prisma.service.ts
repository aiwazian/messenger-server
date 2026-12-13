import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaClient } from '../../generated/prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { EncryptionService } from '../../modules/encryption/encryption.service'
import { normalizeLogin } from '../../common/utils/login.util'

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
	private SYSTEM_USER_ID = 0n
	private readonly logger = new Logger(PrismaService.name)

	constructor(
		private readonly config: ConfigService,
		private readonly encryption: EncryptionService
	) {
		const adapter = new PrismaPg({
			connectionString: config.get('DATABASE_URL')
		})
		super({ adapter })
	}

	async onModuleInit() {
		await this.$connect()
		await this.ensureSystemUser()
		await this.ensureEncryptionKey()
	}

	/*
	 * Без явного отключения пул соединений остаётся открытым до убийства
	 * процесса: при перезапусках и в тестах это копит висящие сессии в Postgres.
	 */
	async onModuleDestroy() {
		await this.$disconnect()
		this.logger.log('Database connection closed')
	}

	private async ensureSystemUser() {
		const login = normalizeLogin(this.config.get('SYSTEM_USER_LOGIN')!)
		await this.user.upsert({
			where: { id: this.SYSTEM_USER_ID },
			update: {
				id: this.SYSTEM_USER_ID,
				login,
				password: this.config.get('SYSTEM_USER_PASSWORD')!,
				firstName: this.config.get('SYSTEM_USER_NAME')!
			},
			create: {
				id: this.SYSTEM_USER_ID,
				login,
				password: this.config.get('SYSTEM_USER_PASSWORD')!,
				firstName: this.config.get('SYSTEM_USER_NAME')!
			}
		})
	}

	private async ensureEncryptionKey() {
		const version = this.encryption.currentVersion
		const existing = await this.encryptionKey.findUnique({
			where: { version }
		})

		if (!existing) {
			await this.encryptionKey.create({
				data: {
					version,
					createdAt: BigInt(Date.now())
				}
			})
			this.logger.log(`Encryption key version ${version} initialized`)
		}
	}
}
