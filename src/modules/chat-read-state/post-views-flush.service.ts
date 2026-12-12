import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Prisma } from '../../generated/prisma/client'
import { PrismaService } from '../../providers/prisma/prisma.service'
import { ChatId } from '../../common/types/chat-id.type'
import { SocketEvent } from '../../common/socket/socket-events'
import { RealtimeGateway } from '../realtime/realtime.gateway'
import { CountEntry, PostViewsStore } from './post-views.store'

const FLUSH_INTERVAL_MS = 30 * 60 * 1000
const BATCH_SIZE = 100

@Injectable()
export class PostViewsFlushService {
	private readonly logger = new Logger(PostViewsFlushService.name)
	private isFlushing = false

	constructor(
		private readonly prisma: PrismaService,
		private readonly postViews: PostViewsStore,
		@Inject(forwardRef(() => RealtimeGateway))
		private readonly realtimeGateway: RealtimeGateway
	) {}

	/** Moves the views counted in Redis to the posts in the database. */
	@Interval(FLUSH_INTERVAL_MS)
	async flush(): Promise<void> {
		if (this.isFlushing) return
		this.isFlushing = true

		try {
			const postIds = await this.postViews.pendingPostIds()

			for (let i = 0; i < postIds.length; i += BATCH_SIZE) {
				await this.flushBatch(postIds.slice(i, i + BATCH_SIZE))
			}
		} catch (error) {
			this.logger.error(`Post views transfer failed: ${this.describe(error)}`)
		} finally {
			this.isFlushing = false
		}
	}

	private async flushBatch(postIds: string[]): Promise<void> {
		const deltas = await this.postViews.getCountDeltas(postIds.map((postId) => BigInt(postId)))
		const entries: CountEntry[] = [...deltas]

		const left = await this.postViews.takeCounts(entries)

		if (left === null) return

		const settled: string[] = []
		const toRestore: CountEntry[] = []

		for (const [postId, views] of entries) {
			const post = await this.transfer(postId, views)

			if (post === undefined) {
				toRestore.push([postId, views])
				continue
			}

			const remaining = left.get(postId) ?? 0

			if (remaining === 0) settled.push(postId)

			if (post) {
				this.realtimeGateway.sendToChat(ChatId(post.chatId), SocketEvent.MESSAGE_VIEWS, {
					chatId: post.chatId.toString(),
					messageId: postId,
					views: (post.views + BigInt(remaining)).toString()
				})
			}
		}

		await this.postViews.restoreCounts(toRestore)
		await this.postViews.forgetPending(settled)
	}

	private async transfer(postId: string, views: number) {
		try {
			return await this.prisma.message.update({
				where: { id: BigInt(postId) },
				data: { views: { increment: BigInt(views) } },
				select: { chatId: true, views: true }
			})
		} catch (error) {
			const isMissing =
				error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025'

			if (isMissing) return null

			this.logger.error(`Post #${postId} views transfer failed: ${this.describe(error)}`)
			return undefined
		}
	}

	private describe(error: unknown): string {
		return error instanceof Error ? error.message : String(error)
	}
}
