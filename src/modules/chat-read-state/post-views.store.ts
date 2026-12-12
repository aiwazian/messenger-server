import { Inject, Injectable } from '@nestjs/common'
import Redis from 'ioredis'
import { REDIS_CLIENT } from '../../providers/redis/redis.module'

const FACT_TTL_SECONDS = 3 * 24 * 60 * 60
const COUNT_TTL_SECONDS = 7 * 24 * 60 * 60
const SCAN_PAGE_SIZE = 200

const FACT_KEY_PREFIX = 'post-views'
const COUNT_KEY_PREFIX = 'post-views:count'
const PENDING_KEY = 'post-views:pending'

type Pipeline = ReturnType<Redis['pipeline']>

type RedisReplies = Array<[Error | null, unknown]>

export type CountEntry = [postId: string, views: number]

@Injectable()
export class PostViewsStore {
	constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

	/**
	 * Records the views of one user and returns the posts whose view is counted.
	 * A view of the same user is counted once within the deduplication window.
	 */
	async reportViews(postIds: bigint[], userId: bigint): Promise<bigint[]> {
		if (postIds.length === 0) return []

		const facts = this.redis.pipeline()

		for (const postId of postIds) {
			facts.set(this.factKey(postId, userId), '1', 'EX', FACT_TTL_SECONDS, 'NX')
		}

		let factReplies: RedisReplies | null = null

		try {
			factReplies = await facts.exec()
		} catch {
			/* Redis down: the view is dropped, the deduplication window restarts on the next visit. */
			return []
		}

		const counted: bigint[] = []
		const counters = this.redis.pipeline()

		postIds.forEach((postId, index) => {
			if (factReplies?.[index]?.[1] !== 'OK') return

			counted.push(postId)
			this.queueCount(counters, postId)
		})

		if (counted.length === 0) return counted

		try {
			await counters.exec()
		} catch {
			/* Redis down after the fact: the count is lost, the user is deduplicated anyway. */
			return counted
		}

		return counted
	}

	/** Views of the posts that are counted in Redis and not transferred to the database yet. */
	async getCountDeltas(postIds: bigint[]): Promise<Map<string, number>> {
		const deltas = new Map<string, number>()

		if (postIds.length === 0) return deltas

		const pipeline = this.redis.pipeline()

		for (const postId of postIds) {
			pipeline.get(this.countKey(postId))
		}

		let replies: RedisReplies | null = null

		try {
			replies = await pipeline.exec()
		} catch {
			return deltas
		}

		postIds.forEach((postId, index) => {
			const views = this.toViews(replies?.[index]?.[1])
			if (views > 0) deltas.set(postId.toString(), views)
		})

		return deltas
	}

	/** Ids of the posts that have views waiting for the transfer. */
	async pendingPostIds(): Promise<string[]> {
		const postIds = new Set<string>()
		let cursor = '0'

		try {
			do {
				const page = await this.redis.sscan(PENDING_KEY, cursor, 'COUNT', SCAN_PAGE_SIZE)
				cursor = page[0]
				for (const postId of page[1]) postIds.add(postId)
			} while (cursor !== '0')
		} catch {
			/* Redis down: the transfer runs on the next interval, Redis-side counts stay in place. */
		}

		return [...postIds]
	}

	/**
	 * Takes the views away from the counters.
	 * Returns the views left for each post, or null when Redis did not answer.
	 */
	async takeCounts(entries: CountEntry[]): Promise<Map<string, number> | null> {
		const left = new Map<string, number>()

		if (entries.length === 0) return left

		const pipeline = this.redis.pipeline()

		for (const [postId, views] of entries) {
			pipeline.decrby(this.countKey(BigInt(postId)), views)
		}

		let replies: RedisReplies | null = null

		try {
			replies = await pipeline.exec()
		} catch {
			return null
		}

		const exhausted: string[] = []

		entries.forEach(([postId], index) => {
			const views = this.toViews(replies?.[index]?.[1])
			if (views > 0) left.set(postId, views)
			else exhausted.push(this.countKey(BigInt(postId)))
		})

		if (exhausted.length > 0) {
			try {
				await this.redis.del(...exhausted)
			} catch {
				/* Zeroed counters keep their 7-day TTL, so the keys still go away on their own. */
			}
		}

		return left
	}

	/** Puts the taken views back: the transfer they were taken for has not happened. */
	async restoreCounts(entries: CountEntry[]): Promise<void> {
		if (entries.length === 0) return

		const pipeline = this.redis.pipeline()

		for (const [postId, views] of entries) {
			const key = this.countKey(BigInt(postId))
			pipeline.incrby(key, views)
			pipeline.expire(key, COUNT_TTL_SECONDS)
		}

		try {
			await pipeline.exec()
		} catch {
			/* Redis down: the restore retries on the next transfer together with new views. */
		}
	}

	/** The posts have no views left in Redis. */
	async forgetPending(postIds: string[]): Promise<void> {
		if (postIds.length === 0) return

		try {
			await this.redis.srem(PENDING_KEY, ...postIds)
		} catch {
			/* The set keeps growing until the next successful transfer cleans it up. */
		}
	}

	private queueCount(pipeline: Pipeline, postId: bigint): void {
		const key = this.countKey(postId)
		pipeline.incr(key)
		pipeline.expire(key, COUNT_TTL_SECONDS)
		pipeline.sadd(PENDING_KEY, postId.toString())
	}

	private factKey(postId: bigint, userId: bigint): string {
		return `${FACT_KEY_PREFIX}:${postId.toString()}:${userId.toString()}`
	}

	private countKey(postId: bigint): string {
		return `${COUNT_KEY_PREFIX}:${postId.toString()}`
	}

	private toViews(value: unknown): number {
		const views = Number(value ?? 0)
		return Number.isFinite(views) ? views : 0
	}
}
