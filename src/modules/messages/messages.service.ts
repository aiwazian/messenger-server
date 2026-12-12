import {
	BadRequestException,
	ForbiddenException,
	forwardRef,
	Inject,
	Injectable,
	Logger,
	NotFoundException
} from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { ChatsService } from '../chats/chats.service'
import {
	MessageAttachmentDto,
	MessageReadInfoDto,
	MessageReplyPreviewDto,
	MessageResponseDto
} from './dto/message-response.dto'
import { PushService } from '../push/push.service'
import { RealtimeGateway } from '../realtime/realtime.gateway'
import { StorageService } from '../storage/storage.service'
import { FileType } from '../../common/enums/file-type.enum'
import { FileInitDto } from './dto/file-init.dto'
import { FileConfirmDto } from './dto/file-confirm.dto'
import { FileDownloadDto } from './dto/file-download.dto'
import { PrismaService } from '../../providers/prisma/prisma.service'
import { UserId } from '../../common/types/user-id.type'
import { ChatId } from '../../common/types/chat-id.type'
import { ChannelId } from '../../common/types/channel-id.type'
import { GroupId } from '../../common/types/group-id.type'
import { AttachmentType, MessageType, SystemEventType } from '../../generated/prisma/enums'
import { ChatType } from '../../common/enums/chat-type.enum'
import { SocketEvent } from '../../common/socket/socket-events'
import { Prisma } from '../../generated/prisma/client'
import { detectChatType } from '../../common/utils/detect-chat-type.util'
import { EncryptionService } from '../encryption/encryption.service'
import { DeleteMessageDto } from './dto/delete-message.dto'
import { EditMessageDto } from './dto/edit-message.dto'
import { MessagePinResponseDto, PinMessageDto } from './dto/pin-message.dto'
import { MESSAGE_INCLUDE, MessageWithRelations } from './message-include.const'
import { MAX_MEDIA_ATTACHMENTS_PER_MESSAGE, MEDIA_ATTACHMENT_TYPES } from './message-limits.const'
import { ChatSourceMap, ChatSourceResolver } from './chat-source.resolver'
import { ForwardSourceAccess } from '../../common/enums/forward-source-access.enum'
import { ChatReadStateService } from '../chat-read-state/chat-read-state.service'
import { MessageReadEntry, MessageReadsStore } from '../chat-read-state/message-reads.store'
import { MessageEditsStore } from './message-edits.store'
import { assertValidViewOnceAttachment, assertViewOnceChatAllowed } from './view-once-media.util'
import { assertValidSpoilerAttachment, resolveAttachmentSpoiler } from './spoiler-media.util'
import { resolveScheduledTime } from './scheduled-message.util'
import { PostViewsStore } from '../chat-read-state/post-views.store'

/**
 * Сколько времени есть на правку отправленного сообщения.
 *
 * Сутки в личных чатах и группах: собеседник уже прочитал сообщение, и подмена
 * смысла задним числом — это уже не исправление опечатки. В каналах ограничения
 * нет: там пост живёт как публикация. В «Избранном» срока тоже нет: чат виден
 * одному владельцу, и своя заметка правится хоть через год.
 */
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Данные из Redis для одной страницы истории.
 *
 * Считается один раз на страницу: два курсора, два pipeline в Redis и один запрос
 * за именами читателей. Иначе каждое сообщение тянуло бы за собой свои запросы.
 */
export interface MessagePageContext {
	/** Курсор самого пользователя: до какого сообщения он дочитал чат. */
	myCursor: bigint
	/** Самый дальний курсор остальных: прочитано ли моё сообщение хоть кем-то. */
	peerCursor: bigint
	/** Читатели своих сообщений: id сообщения -> отметки от свежих к старым. */
	reads: Map<string, MessageReadEntry[]>
	/** Имена читателей для карточек в списке просмотров. */
	readerNames: Map<string, { firstName: string | null; lastName: string | null }>
	/** Время правки: id сообщения -> когда изменили. Живёт трое суток. */
	edits: Map<string, number>
	/** Неперенесённые просмотры постов канала: id сообщения -> дельта из Redis. */
	views: Map<string, number>
	/** Живые просмотры оригинала у пересланных постов канала: id пересылки -> итог. */
	forwardedViews: Map<string, bigint>
}

@Injectable()
export class MessagesService {
	private readonly logger = new Logger(MessagesService.name)

	constructor(
		private readonly prisma: PrismaService,
		@Inject(forwardRef(() => ChatsService))
		private readonly chatsService: ChatsService,
		private readonly pushService: PushService,
		private readonly realtimeGateway: RealtimeGateway,
		private readonly storageService: StorageService,
		private readonly postViews: PostViewsStore,
		private readonly encryption: EncryptionService,
		private readonly chatSourceResolver: ChatSourceResolver,
		private readonly chatReadState: ChatReadStateService,
		private readonly messageReads: MessageReadsStore,
		private readonly messageEdits: MessageEditsStore
	) {}

	/**
	 * Инициализация загрузки вложения.
	 *
	 * Категорию здесь задаёт клиент: в чат можно отправить и картинку, и видео,
	 * и произвольный документ. Соответствие заявленного и фактического типа
	 * проверяет хранилище: сначала политикой S3, потом по сигнатуре файла.
	 */
	async initFileUpload(userId: UserId, chatId: ChatId, dto: FileInitDto) {
		await this.chatsService.create(userId, chatId)
		return this.storageService.initUpload({
			...dto,
			uploaderId: userId.toString(),
			directory: FileType.CHAT_ATTACHMENT
		})
	}

	async confirmFileUpload(
		userId: UserId,
		chatId: ChatId,
		dto: FileConfirmDto,
		excludeSocketId: string
	): Promise<MessageResponseDto> {
		assertViewOnceChatAllowed(userId, chatId, dto.attachments)

		const scheduledTime = resolveScheduledTime(dto.scheduledAt)

		await this.chatsService.create(userId, chatId)

		this.assertMediaAttachmentsLimit(dto.attachments.map((att) => att.type))

		let replyToId: bigint | null = null
		if (dto.replyToId) {
			const target = await this.prisma.message.findFirst({
				where: {
					AND: [this.buildChatMessagesWhere(userId, chatId), { id: BigInt(dto.replyToId) }]
				},
				select: { id: true }
			})

			if (target) {
				replyToId = target.id
			}
		}

		const attachmentsToCreate = []

		for (let i = 0; i < dto.attachments.length; i++) {
			const att = dto.attachments[i]
			await this.storageService.confirmUpload(att.fileId, userId.toString())

			const file = await this.prisma.file.findUnique({ where: { id: att.fileId } })
			if (!file) throw new NotFoundException(`File ${att.fileId} not found`)

			let attachmentType = att.type || AttachmentType.FILE

			if (attachmentType === AttachmentType.IMAGE && !file.mimeType.startsWith('image/')) {
				attachmentType = AttachmentType.FILE
			} else if (attachmentType === AttachmentType.VIDEO && !file.mimeType.startsWith('video/')) {
				attachmentType = AttachmentType.FILE
			}

			assertValidViewOnceAttachment(att, attachmentType, file.mimeType)
			assertValidSpoilerAttachment(att, attachmentType)

			attachmentsToCreate.push({
				fileId: att.fileId,
				type: attachmentType,
				sortOrder: i,
				viewOnce: att.viewOnce === true,
				viewOnceSeconds: att.viewOnceSeconds ?? null,
				spoiler: resolveAttachmentSpoiler(att)
			})
		}

		const sequenceId = await this.prisma.message.count({
			where: {
				OR: [
					{ chatId: chatId, senderId: userId },
					{ chatId: userId, senderId: chatId }
				]
			}
		})

		const caption = dto.text ? this.encryption.encrypt(dto.text) : null

		const message = await this.prisma.message.create({
			data: {
				sequenceId: sequenceId + 1,
				chatId,
				text: caption?.encrypted ?? null,
				sendTime: scheduledTime ?? Date.now(),
				scheduledAt: scheduledTime,
				senderId: userId,
				messageType: MessageType.TEXT,
				encryptionKeyVersion: caption?.version ?? this.encryption.currentVersion,
				replyToId,
				replyToChatId: replyToId ? chatId : null,
				attachments: {
					createMany: {
						data: attachmentsToCreate
					}
				}
			},
			include: MESSAGE_INCLUDE
		})

		const sources = await this.resolveSources(userId, [message])
		const chatType = detectChatType(chatId)
		const messageInstance = this.mapMessageToDto(message, userId, chatType, sources)
		messageInstance.text = dto.text

		if (scheduledTime != null) {
			this.notifyScheduled(userId, chatId, excludeSocketId)
		} else {
			this.notifyRecipients(userId, chatId, messageInstance, excludeSocketId, dto.silent === true)
		}

		return messageInstance
	}

	private assertMediaAttachmentsLimit(types: AttachmentType[]): void {
		const mediaCount = types.filter((type) => MEDIA_ATTACHMENT_TYPES.includes(type)).length

		if (mediaCount > MAX_MEDIA_ATTACHMENTS_PER_MESSAGE) {
			throw new BadRequestException(
				`A message can contain at most ${MAX_MEDIA_ATTACHMENTS_PER_MESSAGE} media attachments`
			)
		}
	}

	async getFileDownloadUrl(
		userId: UserId,
		chatId: ChatId,
		messageId: number,
		fileId: string
	): Promise<FileDownloadDto> {
		const chatType = detectChatType(chatId)
		const participantWhere: Prisma.MessageWhereInput =
			chatType === ChatType.PRIVATE
				? {
						OR: [
							{ senderId: userId, chatId: chatId },
							{ senderId: chatId, chatId: userId }
						]
					}
				: { chatId }

		const message = await this.prisma.message.findFirst({
			where: { AND: [participantWhere, { id: messageId }] },
			include: { attachments: true }
		})

		if (!message) throw new NotFoundException('Message not found')

		const file = message.attachments.find((f) => f.fileId === fileId)
		if (!file) throw new NotFoundException('File not found in this message')

		return this.storageService.getDownloadUrl(fileId)
	}

	async getActiveViewOnceFileIds(userId: UserId, chatId: ChatId): Promise<{ fileIds: string[] }> {
		const attachments = await this.prisma.messageAttachment.findMany({
			where: {
				viewOnce: true,
				message: this.buildChatMessagesWhere(userId, chatId)
			},
			select: { fileId: true }
		})

		return { fileIds: attachments.map((attachment) => attachment.fileId) }
	}

	async getAll(
		userId: UserId,
		chatId: ChatId,
		limit: number = 50,
		offset: number = 0
	): Promise<MessageResponseDto[]> {
		const chatType = detectChatType(chatId)

		const messages = await this.prisma.message.findMany({
			where: this.buildChatMessagesWhere(userId, chatId),
			include: MESSAGE_INCLUDE,
			orderBy: { id: 'desc' },
			take: limit,
			skip: offset
		})

		const ordered = messages.reverse()
		const sources = await this.resolveSources(userId, ordered)
		const context = await this.resolveMessageContext(userId, chatId, ordered)

		return ordered.map((message) =>
			this.mapMessageToDto(message, userId, chatType, sources, context)
		)
	}

	/**
	 * Единый where для сообщений чата.
	 *
	 * В приватном чате сообщения лежат двумя «сторонами» (chatId и senderId меняются
	 * местами), плюс всегда отсекаем скрытые лично для пользователя (deletedFor).
	 * Критично для окна: границы hasMoreBefore/hasMoreAfter должны считаться по тем же
	 * видимым сообщениям, что и сама выборка.
	 */
	buildChatMessagesWhere(userId: UserId, chatId: ChatId): Prisma.MessageWhereInput {
		const chatType = detectChatType(chatId)

		if (chatType === ChatType.PRIVATE) {
			return {
				OR: [
					{ senderId: userId, chatId: chatId },
					{ senderId: chatId, chatId: userId }
				],
				deletedFor: { none: { userId: userId } },
				scheduledAt: null
			}
		}

		return {
			chatId: chatId,
			deletedFor: { none: { userId: userId } },
			scheduledAt: null
		}
	}

	/** Расшифровка текста именно той версией ключа, которой он был зашифрован. */
	decryptText(text: string | null, version?: number | null): string | null {
		if (!text) return null

		try {
			return this.encryption.decrypt(text, version ?? this.encryption.currentVersion)
		} catch {
			return null
		}
	}

	/**
	 * Названия и права доступа для чатов-источников (пересылка + ответы из других чатов).
	 *
	 * Один батч на страницу истории: иначе на 50 сообщений получили бы до 100 запросов.
	 */
	async resolveSources(userId: UserId, messages: MessageWithRelations[]): Promise<ChatSourceMap> {
		const ids: Array<bigint | null> = []

		for (const message of messages) {
			ids.push(message.forwardedFromChatId)
			if (message.replyTo) ids.push(message.replyTo.chatId)
		}

		return this.chatSourceResolver.resolve(userId, ids)
	}

	/**
	 * Контекст страницы истории: прочтения, просмотры постов и время правок.
	 *
	 * Подробности прочтения из Redis запрашиваются только для своих сообщений: список
	 * просмотров всё равно уходит только автору. В канале отметок прочтения нет, но
	 * нужен курсор самого пользователя и неперенесённые просмотры постов — а вот
	 * время правки нужно везде, и потому оно читается до выхода по каналу.
	 * Ключи спрашиваются только для отредактированных: без флага isEdited в Redis
	 * заведомо пусто.
	 */
	async resolveMessageContext(
		userId: UserId,
		chatId: ChatId,
		messages: MessageWithRelations[]
	): Promise<MessagePageContext> {
		const context: MessagePageContext = {
			myCursor: 0n,
			peerCursor: 0n,
			reads: new Map(),
			readerNames: new Map(),
			edits: new Map(),
			views: new Map(),
			forwardedViews: new Map()
		}

		if (messages.length === 0) return context

		const editedIds = messages.filter((message) => message.isEdited).map((message) => message.id)
		context.edits = await this.messageEdits.get(editedIds)
		context.forwardedViews = await this.resolveForwardedViews(messages)

		if (detectChatType(chatId) === ChatType.CHANNEL) {
			const postIds = messages.map((message) => message.id)
			const [myCursor, views] = await Promise.all([
				this.chatReadState.getCursor(userId, chatId),
				this.postViews.getCountDeltas(postIds)
			])

			context.myCursor = myCursor
			context.views = views

			return context
		}

		const [myCursor, peerCursor] = await Promise.all([
			this.chatReadState.getCursor(userId, chatId),
			this.chatReadState.getPeerCursor(userId, chatId)
		])

		context.myCursor = myCursor
		context.peerCursor = peerCursor

		const myMessageIds = messages
			.filter((message) => BigInt(message.senderId) === BigInt(userId))
			.map((message) => message.id)

		context.reads = await this.messageReads.get(myMessageIds)

		const readerIds = new Set<bigint>()
		for (const entries of context.reads.values()) {
			for (const entry of entries) readerIds.add(entry.userId)
		}

		if (readerIds.size > 0) {
			const readers = await this.prisma.user.findMany({
				where: { id: { in: Array.from(readerIds) } },
				select: { id: true, firstName: true, lastName: true }
			})

			for (const reader of readers) {
				context.readerNames.set(reader.id.toString(), {
					firstName: reader.firstName,
					lastName: reader.lastName
				})
			}
		}

		return context
	}

	/**
	 * Единый маппер Message -> MessageResponseDto для всех способов загрузки истории.
	 *
	 * Статус прочтения считается по курсору, а не по отметкам из Redis: подробности
	 * живут трое суток, а галочка должна остаться на сообщении навсегда. Своё
	 * сообщение прочитано, если его прочитал кто-то другой; чужое — если его
	 * прочитал сам пользователь. В канале isRead означает, что курсор читателя уже
	 * прошёл пост, то есть пост показан и просмотр засчитан. Флаг isEdited
	 * и время правки отдаются только тронутым сообщениям: false в каждом — лишний
	 * трафик.
	 */
	mapMessageToDto(
		message: MessageWithRelations,
		userId: UserId,
		chatType: ChatType,
		sources?: ChatSourceMap,
		context?: MessagePageContext
	): MessageResponseDto {
		const isMine = BigInt(message.senderId) === BigInt(userId)

		let isRead: boolean | undefined
		let readInfo: MessageReadInfoDto[] | undefined

		if (chatType === ChatType.CHANNEL) {
			isRead = (context?.myCursor ?? 0n) >= message.id
		} else {
			const cursor = isMine ? (context?.peerCursor ?? 0n) : (context?.myCursor ?? 0n)

			isRead = cursor >= message.id

			if (isMine) readInfo = this.buildReadInfo(message.id, context)
		}

		const replyChatType = message.replyTo
			? detectChatType(ChatId(message.replyTo.chatId))
			: undefined

		const replySource = message.replyTo
			? sources?.get(message.replyTo.chatId.toString())
			: undefined

		const replySenderName = message.replyTo
			? `${message.replyTo.sender.firstName ?? ''} ${message.replyTo.sender.lastName ?? ''}`.trim()
			: ''

		const replyTo = message.replyTo
			? plainToInstance(MessageReplyPreviewDto, {
					id: message.replyTo.id,
					senderId:
						replyChatType === ChatType.CHANNEL ? message.replyTo.chatId : message.replyTo.senderId,
					chatId: message.replyTo.chatId,
					text: this.decryptText(message.replyTo.text, message.replyTo.encryptionKeyVersion),
					messageType: message.replyTo.messageType,
					senderName: replySenderName || undefined,
					chatName: replyChatType === ChatType.PRIVATE ? undefined : replySource?.name || undefined,
					attachmentTypes:
						message.replyTo.attachments.length > 0
							? message.replyTo.attachments.map((a) => a.type)
							: undefined
				})
			: undefined

		const forwardSource = message.forwardedFromChatId
			? (sources?.get(message.forwardedFromChatId.toString()) ?? {
					name: '',
					access: ForwardSourceAccess.UNAVAILABLE
				})
			: undefined

		return plainToInstance(MessageResponseDto, {
			...message,
			text: this.decryptText(message.text, message.encryptionKeyVersion),
			isRead,
			readInfo,
			isEdited: message.isEdited || undefined,
			editedAt: context?.edits.get(message.id.toString()),
			systemEventType: message.systemEvent?.eventType,
			commentsCount: message._count?.comments,
			views: this.buildViews(message, chatType, context),
			attachments: message.attachments.map((f) =>
				plainToInstance(MessageAttachmentDto, {
					...f.file,
					fileId: f.fileId,
					type: f.type,
					sortOrder: f.sortOrder,
					viewOnce: f.viewOnce,
					viewOnceSeconds: f.viewOnceSeconds ?? undefined,
					spoiler: f.spoiler
				})
			),
			senderId: chatType === ChatType.CHANNEL ? message.chatId : message.senderId,
			messageType: message.messageType,
			replyToId: message.replyToId,
			replyToChatId: message.replyToChatId,
			forwardedFromChatId: message.forwardedFromChatId,
			forwardedFromName: forwardSource?.name || undefined,
			forwardedFromAccess: forwardSource?.access,
			replyTo
		})
	}

	/**
	 * Просмотры оригинала для пересланных постов канала.
	 *
	 * Пересылка хранит id исходного поста: счётчик читается из базы и из Redis
	 * вместе с дельтой и потому всегда совпадает с тем, что видит канал. Пересылка
	 * пересылки ссылается на самый первый пост, поэтому все копии показывают одно
	 * число. Оригинал удалён — счётчик у копии не показывается вовсе.
	 */
	private async resolveForwardedViews(
		messages: MessageWithRelations[]
	): Promise<Map<string, bigint>> {
		const forwarded = new Map<string, bigint>()

		const candidates = messages.filter(
			(message) =>
				message.forwardedFromMessageId !== null &&
				message.forwardedFromChatId !== null &&
				detectChatType(ChatId(message.forwardedFromChatId)) === ChatType.CHANNEL
		)

		if (candidates.length === 0) return forwarded

		const originalIds = [
			...new Set(candidates.map((message) => message.forwardedFromMessageId as bigint))
		]

		const [rows, deltas] = await Promise.all([
			this.prisma.message.findMany({
				where: { id: { in: originalIds } },
				select: { id: true, views: true }
			}),
			this.postViews.getCountDeltas(originalIds)
		])

		const totals = new Map(
			rows.map((row) => [row.id, row.views + BigInt(deltas.get(row.id.toString()) ?? 0)])
		)

		for (const message of candidates) {
			const total = totals.get(message.forwardedFromMessageId as bigint)

			if (total !== undefined) forwarded.set(message.id.toString(), total)
		}

		return forwarded
	}

	private buildViews(
		message: MessageWithRelations,
		chatType: ChatType,
		context?: MessagePageContext
	): string | undefined {
		const forwardedTotal = context?.forwardedViews.get(message.id.toString())

		if (forwardedTotal !== undefined) {
			return forwardedTotal > 0n ? forwardedTotal.toString() : undefined
		}

		if (chatType !== ChatType.CHANNEL) return undefined

		const delta = BigInt(context?.views.get(message.id.toString()) ?? 0)

		return (message.views + delta).toString()
	}

	/**
	 * Список просмотров сообщения: кто и когда прочитал.
	 *
	 * Уходит только автору и только пока подробности живы в Redis: дальше у сообщения
	 * остаётся одна галочка «прочитано» без имён и времени.
	 */
	private buildReadInfo(
		messageId: bigint,
		context?: MessagePageContext
	): MessageReadInfoDto[] | undefined {
		const entries = context?.reads.get(messageId.toString())
		if (!entries || entries.length === 0) return undefined

		return entries.map((entry) => {
			const reader = context?.readerNames.get(entry.userId.toString())

			return plainToInstance(MessageReadInfoDto, {
				userId: entry.userId,
				firstName: reader?.firstName,
				lastName: reader?.lastName,
				readAt: entry.readAt
			})
		})
	}

	/**
	 * Прочитано всё до messageId включительно.
	 *
	 * Раньше здесь в цикле делался upsert на каждое ранее отправленное сообщение
	 * автора — на длинной истории это тысячи запросов на один просмотр.
	 * Теперь всё сводится к курсору в ChatReadState.
	 */
	async markRead(userId: UserId, messageId: number): Promise<void> {
		const message = await this.prisma.message.findUnique({
			where: { id: messageId },
			select: { chatId: true, senderId: true }
		})

		if (!message) throw new NotFoundException('Message not found')

		await this.chatReadState.markReadUpTo(
			userId,
			this.resolveUserFacingChatId(userId, message),
			BigInt(messageId)
		)
	}

	async markAllRead(userId: UserId, chatId: ChatId): Promise<void> {
		await this.chatReadState.markReadUpTo(userId, chatId)
	}

	/**
	 * В личном чате Message.chatId — это получатель, а не «чат» в терминах UI.
	 * Для читателя чатом является собеседник, то есть автор сообщения.
	 */
	private resolveUserFacingChatId(
		userId: UserId,
		message: { chatId: bigint; senderId: bigint }
	): ChatId {
		if (detectChatType(ChatId(message.chatId)) !== ChatType.PRIVATE) {
			return ChatId(message.chatId)
		}

		return BigInt(message.chatId) === BigInt(userId)
			? ChatId(message.senderId)
			: ChatId(message.chatId)
	}

	async deleteMessage(
		userId: UserId,
		chatId: ChatId,
		messageId: number,
		dto: DeleteMessageDto,
		excludeSocketId?: string
	): Promise<void> {
		const chatType = detectChatType(chatId)
		const isPrivateChat = chatType === ChatType.PRIVATE

		const message = await this.prisma.message.findUnique({
			where: { id: messageId },
			select: { chatId: true, senderId: true }
		})

		if (!message) throw new NotFoundException('Message not found')

		const peerId: bigint = isPrivateChat
			? BigInt(message.chatId) === BigInt(userId)
				? message.senderId
				: message.chatId
			: chatId

		if (isPrivateChat && !dto.deleteForRecipient) {
			const existingDeletes = await this.prisma.deletedMessage.findMany({
				where: { messageId, userId: { in: [userId, peerId] } },
				select: { userId: true }
			})

			const isHiddenForPeer = existingDeletes.some((row) => row.userId === peerId)

			if (isHiddenForPeer) {
				await this.deleteMessageWithFiles(messageId)
			} else if (!existingDeletes.length) {
				try {
					await this.prisma.deletedMessage.create({
						data: {
							messageId,
							userId,
							deletedAt: Date.now()
						}
					})
				} catch (error) {
					if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
						return
					}
					throw error
				}
			}
		} else {
			await this.deleteMessageWithFiles(messageId)
		}

		const deletePayload = { chatId: peerId, messageId }
		this.realtimeGateway.sendToUser(
			userId,
			SocketEvent.MESSAGE_DELETE,
			deletePayload,
			excludeSocketId
		)

		if (isPrivateChat && dto.deleteForRecipient) {
			this.realtimeGateway.sendToUser(UserId(peerId), SocketEvent.MESSAGE_DELETE, {
				chatId: userId,
				messageId
			})
		}

		if (!isPrivateChat) {
			const recipients = await this.getRecipients(userId, chatId, chatType)
			const recipientPayload = { chatId: userId, messageId }
			for (const recipientId of recipients) {
				this.realtimeGateway.sendToUser(recipientId, SocketEvent.MESSAGE_DELETE, recipientPayload)
			}
		}
	}

	async editMessage(
		userId: UserId,
		chatId: ChatId,
		messageId: number,
		dto: EditMessageDto,
		excludeSocketId: string
	): Promise<MessageResponseDto> {
		const chatType = detectChatType(chatId)

		await this.assertEditable(userId, chatId, chatType, messageId)

		const existing = await this.prisma.message.findUnique({
			where: { id: messageId },
			select: { scheduledAt: true }
		})

		const now = Date.now()
		const { encrypted, version } = this.encryption.encrypt(dto.text)

		const message = await this.prisma.message.update({
			where: { id: messageId },
			data: {
				text: encrypted,
				isEdited: true,
				encryptionKeyVersion: version
			},
			include: {
				attachments: { include: { file: true } }
			}
		})

		await this.messageEdits.set(BigInt(messageId), now)

		const messageInstance = plainToInstance(MessageResponseDto, {
			...message,
			text: dto.text,
			isRead: undefined,
			isEdited: true,
			editedAt: now,
			attachments: message.attachments.map((f) =>
				plainToInstance(MessageAttachmentDto, {
					...f.file,
					fileId: f.fileId,
					type: f.type,
					sortOrder: f.sortOrder,
					viewOnce: f.viewOnce,
					viewOnceSeconds: f.viewOnceSeconds ?? undefined,
					spoiler: f.spoiler
				})
			),
			senderId: chatType === ChatType.CHANNEL ? message.chatId : message.senderId,
			messageType: message.messageType
		})

		if (existing?.scheduledAt != null) {
			this.notifyScheduled(userId, chatId, excludeSocketId)

			return messageInstance
		}

		if (chatType === ChatType.PRIVATE) {
			this.realtimeGateway.sendToUser(
				userId,
				SocketEvent.MESSAGE_EDIT,
				messageInstance,
				excludeSocketId
			)
		} else {
			this.realtimeGateway.sendToChat(
				chatId,
				SocketEvent.MESSAGE_EDIT,
				messageInstance,
				excludeSocketId
			)
		}

		const recipients = await this.getRecipients(userId, chatId, chatType)
		if (recipients.length > 0) {
			this.realtimeGateway.sendToUsersExceptChat(
				recipients,
				chatId,
				SocketEvent.MESSAGE_EDIT,
				messageInstance,
				excludeSocketId
			)
		}

		return messageInstance
	}

	/**
	 * Можно ли ещё править это сообщение.
	 *
	 * В личном чате и группе — сутки с момента отправки, в канале — всегда.
	 * Срок считается от sendTime, а не от предыдущей правки: иначе правка каждые
	 * двадцать три часа продлевала бы окно бесконечно.
	 *
	 * «Избранное» — личный чат с самим собой, и там срок не считается вовсе:
	 * собеседника нет, подменять смысл задним числом не перед кем, а самая старая
	 * заметка остаётся заметкой. Пересылка в «Избранном» под исключение не попадает:
	 * это копия чужого текста, и её правку запрещает CanEditMessageGuard.
	 *
	 * Проверка обязательно на сервере: скрытый в интерфейсе пункт меню — это не
	 * ограничение, запрос можно отправить напрямую.
	 */
	private async assertEditable(
		userId: UserId,
		chatId: ChatId,
		chatType: ChatType,
		messageId: number
	): Promise<void> {
		if (chatType === ChatType.CHANNEL) return

		const message = await this.prisma.message.findUnique({
			where: { id: messageId },
			select: { sendTime: true, forwardedFromChatId: true }
		})

		if (!message) throw new NotFoundException('Message not found')

		const isSavedMessages = chatType === ChatType.PRIVATE && BigInt(chatId) === BigInt(userId)

		if (isSavedMessages && message.forwardedFromChatId === null) return

		if (Date.now() - Number(message.sendTime) > EDIT_WINDOW_MS) {
			throw new ForbiddenException('Message can be edited within 24 hours after sending')
		}
	}

	/**
	 * Закрепляет сообщение «для себя» или «для всех».
	 *
	 * «Для всех» в группе и канале разрешено только владельцу и администраторам
	 * с правом canPinMessages; обычный участник закрепляет только у себя.
	 * Повторный запрос с forEveryone = false от пользователя с этим правом
	 * переводит общее закрепление в личное — это кнопка «Изменить закреп».
	 */
	async pinMessage(
		userId: UserId,
		chatId: ChatId,
		messageId: number,
		dto: PinMessageDto,
		excludeSocketId: string
	): Promise<MessagePinResponseDto> {
		const chatType = detectChatType(chatId)

		const message = await this.prisma.message.findFirst({
			where: { AND: [this.buildChatMessagesWhere(userId, chatId), { id: messageId }] },
			include: MESSAGE_INCLUDE
		})
		if (!message) throw new NotFoundException('Message not found')

		if (message.attachments.some((attachment) => attachment.viewOnce)) {
			throw new ForbiddenException('View-once media cannot be pinned')
		}

		const now = BigInt(Date.now())

		if (dto.forEveryone) {
			if (chatType !== ChatType.PRIVATE) {
				const allowed = await this.hasPinPermission(chatId, chatType, userId)
				if (!allowed) {
					throw new ForbiddenException('You are not allowed to pin messages for everyone')
				}
			}

			await this.prisma.chatPinnedMessage.upsert({
				where: { chatId_messageId: { chatId: message.chatId, messageId } },
				create: { chatId: message.chatId, messageId, pinnedBy: userId, pinnedAt: now },
				update: { pinnedBy: userId, pinnedAt: now }
			})

			await this.notifyPinEvent(userId, chatId, messageId, true, now, chatType, excludeSocketId)
		} else {
			await this.prisma.messagePin.upsert({
				where: { messageId_userId: { messageId, userId } },
				create: { messageId, userId, chatId, pinnedAt: now },
				update: { chatId, pinnedAt: now }
			})

			await this.notifyPinEvent(userId, chatId, messageId, false, now, chatType, excludeSocketId)

			if (
				chatType === ChatType.PRIVATE ||
				(await this.hasPinPermission(chatId, chatType, userId))
			) {
				const dropped = await this.prisma.chatPinnedMessage
					.delete({ where: { chatId_messageId: { chatId: message.chatId, messageId } } })
					.catch(() => null)

				if (dropped) {
					await this.notifyPinEvent(
						userId,
						chatId,
						messageId,
						true,
						null,
						chatType,
						excludeSocketId
					)
				}
			}
		}

		return plainToInstance(MessagePinResponseDto, {
			chatId,
			messageId,
			forEveryone: dto.forEveryone,
			pinnedAt: now
		})
	}

	/**
	 * Снимает закрепление сообщения.
	 *
	 * Личное закрепление удаляется всегда. Общее — только если открепляющий
	 * вправе управлять закреплениями: в личном чате им равноправно владеют оба
	 * участника, в группе и канале — владелец и администраторы с правом.
	 */
	async unpinMessage(
		userId: UserId,
		chatId: ChatId,
		messageId: number,
		excludeSocketId: string
	): Promise<void> {
		const chatType = detectChatType(chatId)

		const message = await this.prisma.message.findFirst({
			where: { AND: [this.buildChatMessagesWhere(userId, chatId), { id: messageId }] },
			select: { id: true, chatId: true }
		})
		if (!message) throw new NotFoundException('Message not found')

		const deleted = await this.prisma.messagePin.deleteMany({ where: { messageId, userId } })

		if (deleted.count > 0) {
			await this.notifyPinEvent(userId, chatId, messageId, false, null, chatType, excludeSocketId)
		}

		if (chatType === ChatType.PRIVATE || (await this.hasPinPermission(chatId, chatType, userId))) {
			const dropped = await this.prisma.chatPinnedMessage
				.delete({ where: { chatId_messageId: { chatId: message.chatId, messageId } } })
				.catch(() => null)

			if (dropped) {
				await this.notifyPinEvent(userId, chatId, messageId, true, null, chatType, excludeSocketId)
			}
		}
	}

	/**
	 * Все закрепления чата для текущего пользователя: личные и общие.
	 *
	 * Одно сообщение может быть закреплено и «для себя», и «для всех» — в панели
	 * остаётся одно, общее имеет приоритет. Список отсортирован от свежих к старым.
	 */
	async getPinnedMessages(userId: UserId, chatId: ChatId): Promise<MessagePinResponseDto[]> {
		const chatType = detectChatType(chatId)

		const selfPins = await this.prisma.messagePin.findMany({
			where: { userId, chatId },
			include: { message: { include: MESSAGE_INCLUDE } },
			orderBy: { pinnedAt: 'desc' }
		})

		const sharedPins = await this.prisma.chatPinnedMessage.findMany({
			where: {
				chatId: chatType === ChatType.PRIVATE ? { in: [userId, chatId] } : chatId,
				...(chatType === ChatType.PRIVATE
					? {
							message: {
								OR: [
									{ chatId: chatId, senderId: userId },
									{ chatId: userId, senderId: chatId }
								]
							}
						}
					: {})
			},
			include: { message: { include: MESSAGE_INCLUDE } },
			orderBy: { pinnedAt: 'desc' }
		})

		const pins = [
			...selfPins.map((pin) => ({
				messageId: pin.messageId,
				forEveryone: false,
				pinnedAt: pin.pinnedAt,
				message: pin.message
			})),
			...sharedPins.map((pin) => ({
				messageId: pin.messageId,
				forEveryone: true,
				pinnedAt: pin.pinnedAt,
				message: pin.message
			}))
		].sort((a, b) => (a.pinnedAt > b.pinnedAt ? -1 : a.pinnedAt < b.pinnedAt ? 1 : 0))

		const unique = new Map<string, (typeof pins)[number]>()
		for (const pin of pins) {
			const key = pin.messageId.toString()
			const existing = unique.get(key)
			if (!existing || (!existing.forEveryone && pin.forEveryone)) {
				unique.set(key, pin)
			}
		}

		const deduped = [...unique.values()].filter(
			(pin) => !pin.message.attachments.some((attachment) => attachment.viewOnce)
		)
		const sources = await this.resolveSources(
			userId,
			deduped.map((pin) => pin.message)
		)
		const context = await this.resolveMessageContext(
			userId,
			chatId,
			deduped.map((pin) => pin.message)
		)

		return deduped.map((pin) =>
			plainToInstance(MessagePinResponseDto, {
				chatId,
				messageId: pin.messageId,
				forEveryone: pin.forEveryone,
				pinnedAt: pin.pinnedAt,
				message: this.mapMessageToDto(pin.message, userId, chatType, sources, context)
			})
		)
	}

	/**
	 * Право закреплять для всех: владелец проходит всегда, у администратора
	 * читается флаг canPinMessages.
	 *
	 * Проверка повторяет логику гвардов RequireAdminPermission — те же запросы
	 * к таблицам прав: провайдеры ChannelAdminsService и GroupAdminsService
	 * отсюда недоступны без цикла между модулями.
	 */
	private async hasPinPermission(
		chatId: ChatId,
		chatType: ChatType,
		userId: UserId
	): Promise<boolean> {
		if (chatType === ChatType.CHANNEL) {
			const channel = await this.prisma.channel.findUnique({
				where: { id: ChannelId(chatId) },
				select: { ownerId: true }
			})
			if (!channel) return false
			if (channel.ownerId === userId) return true

			const admin = await this.prisma.channelAdminPermission.findUnique({
				where: { channelId_userId: { channelId: ChannelId(chatId), userId } }
			})
			return admin?.canPinMessages === true
		}

		const group = await this.prisma.group.findUnique({
			where: { id: GroupId(chatId) },
			select: { ownerId: true }
		})
		if (!group) return false
		if (group.ownerId === userId) return true

		const admin = await this.prisma.groupAdminPermission.findUnique({
			where: { groupId_userId: { groupId: GroupId(chatId), userId } }
		})
		return admin?.canPinMessages === true
	}

	/**
	 * Рассылка событий закрепления.
	 *
	 * Личное закрепление уходит только в другие сессии автора. Общее — всем
	 * участникам; в личном чате у каждого своя «сторона» истории, поэтому
	 * собеседнику payload собирается с его chatId. Свои прочие сессии включены
	 * в рассылку общего закрепления: чат у них может быть закрыт.
	 */
	private async notifyPinEvent(
		actorId: UserId,
		chatId: ChatId,
		messageId: number,
		forEveryone: boolean,
		pinnedAt: bigint | null,
		chatType: ChatType,
		excludeSocketId: string
	): Promise<void> {
		const event = pinnedAt === null ? SocketEvent.MESSAGE_UNPIN : SocketEvent.MESSAGE_PIN
		const payloadFor = (facingChatId: bigint) => ({
			chatId: facingChatId.toString(),
			messageId: messageId.toString(),
			forEveryone,
			...(pinnedAt === null ? {} : { pinnedAt: pinnedAt.toString() })
		})

		if (!forEveryone) {
			this.realtimeGateway.sendToUser(actorId, event, payloadFor(chatId), excludeSocketId)
			return
		}

		if (chatType === ChatType.PRIVATE) {
			this.realtimeGateway.sendToUser(actorId, event, payloadFor(chatId), excludeSocketId)

			if (BigInt(chatId) !== BigInt(actorId)) {
				this.realtimeGateway.sendToUser(UserId(chatId), event, payloadFor(actorId))
			}
			return
		}

		this.realtimeGateway.sendToChat(chatId, event, payloadFor(chatId), excludeSocketId)

		const recipients = await this.getRecipients(actorId, chatId, chatType)
		const audience = recipients.includes(actorId) ? recipients : [...recipients, actorId]
		if (audience.length > 0) {
			this.realtimeGateway.sendToUsersExceptChat(
				audience,
				chatId,
				event,
				payloadFor(chatId),
				excludeSocketId
			)
		}
	}

	async clearHistory(
		userId: UserId,
		chatId: ChatId,
		clearForRecipient: boolean = false
	): Promise<void> {
		const chatType = detectChatType(chatId)

		const isPrivateChat = chatType === ChatType.PRIVATE

		let messageWhere: Prisma.MessageWhereInput
		if (isPrivateChat) {
			messageWhere = {
				OR: [
					{ senderId: userId, chatId: chatId },
					{ senderId: chatId, chatId: userId }
				],
				scheduledAt: null
			}
		} else {
			messageWhere = {
				chatId: chatId,
				scheduledAt: null,
				OR: [
					{ systemEvent: null },
					{
						systemEvent: {
							eventType: { notIn: [SystemEventType.CHANNEL_CREATED, SystemEventType.GROUP_CREATED] }
						}
					}
				]
			}
		}

		if (isPrivateChat && !clearForRecipient) {
			const messagesToHide = await this.prisma.message.findMany({
				where: {
					...messageWhere,
					deletedFor: {
						none: { userId }
					}
				},
				select: { id: true }
			})

			if (messagesToHide.length > 0) {
				const now = Date.now()
				await this.prisma.deletedMessage.createMany({
					data: messagesToHide.map((m) => ({
						messageId: m.id,
						userId: userId,
						deletedAt: now
					}))
				})
			}
		} else {
			const messages = await this.prisma.message.findMany({
				where: messageWhere,
				select: { id: true, attachments: { select: { fileId: true } } }
			})

			await this.prisma.message.deleteMany({ where: messageWhere })

			await this.messageEdits.remove(messages.map((message) => message.id))

			await this.releaseFiles(
				messages.flatMap((message) => message.attachments.map((f) => f.fileId))
			)
		}

		const recipients = await this.getRecipients(userId, chatId, chatType)
		const targets = Array.from(new Set([...recipients, userId]))

		if (isPrivateChat) {
			const otherUserId = recipients[0]
			const payloadForMe = { chatId: chatId }
			this.realtimeGateway.sendToUser(userId, SocketEvent.HISTORY_CLEAR, payloadForMe)

			if (otherUserId && clearForRecipient) {
				const payloadForOther = { chatId: userId }
				this.realtimeGateway.sendToUser(otherUserId, SocketEvent.HISTORY_CLEAR, payloadForOther)
			}
		} else {
			const payload = { chatId: chatId }
			this.realtimeGateway.sendToChat(chatId, SocketEvent.HISTORY_CLEAR, payload)
			this.realtimeGateway.sendToUsersExceptChat(
				targets,
				chatId,
				SocketEvent.HISTORY_CLEAR,
				payload,
				undefined
			)
		}

		if (!isPrivateChat || clearForRecipient) {
			await this.prisma.message.create({
				data: {
					sequenceId: 0,
					chatId: chatId,
					senderId: userId,
					text: null,
					sendTime: Date.now(),
					messageType: MessageType.SYSTEM,
					systemEvent: { create: { eventType: SystemEventType.HISTORY_CLEARED } },
					encryptionKeyVersion: this.encryption.currentVersion
				}
			})
		}

		await this.chatReadState.recount(userId, chatId)

		if (isPrivateChat && clearForRecipient && recipients[0]) {
			await this.chatReadState.recount(recipients[0], ChatId(userId))
		}
	}

	async deleteViewOnceAttachment(
		messageId: bigint,
		fileId: string
	): Promise<{ chatId: bigint; senderId: bigint; messageDeleted: boolean } | null> {
		const result = await this.prisma.$transaction(async (tx) => {
			const messages = await tx.$queryRaw<Array<{ chatId: bigint; senderId: bigint }>>`
				SELECT "chatId", "senderId"
				FROM "Message"
				WHERE "id" = ${messageId}
				FOR UPDATE
			`
			const message = messages[0]
			if (!message) return null

			const attachment = await tx.messageAttachment.findFirst({
				where: { messageId, fileId },
				select: { id: true }
			})
			if (!attachment) return null

			await tx.messageAttachment.delete({ where: { id: attachment.id } })

			const remaining = await tx.messageAttachment.count({ where: { messageId } })
			let messageDeleted = false

			if (remaining === 0) {
				await tx.message.delete({ where: { id: messageId } })
				messageDeleted = true
			}

			return {
				chatId: message.chatId,
				senderId: message.senderId,
				messageDeleted
			}
		})

		if (!result) return null

		if (result.messageDeleted) {
			try {
				await this.messageReads.remove([messageId])
				await this.messageEdits.remove([messageId])
				await this.chatReadState.recount(UserId(result.senderId), ChatId(result.chatId))

				if (detectChatType(ChatId(result.chatId)) === ChatType.PRIVATE) {
					await this.chatReadState.recount(UserId(result.chatId), ChatId(result.senderId))
				}
			} catch (error) {
				this.logger.error(
					`Failed to update read state after deleting message ${messageId}: ${String(error)}`
				)
			}
		}

		try {
			await this.releaseFiles([fileId])
		} catch (error) {
			this.logger.error(`Failed to release view-once file ${fileId}: ${String(error)}`)
		}

		return result
	}

	/**
	 * Удаляет сообщение и освобождает его файлы.
	 *
	 * Пересланные копии ссылаются на те же File, поэтому безусловное удаление
	 * ломало бы вложения в чужих чатах.
	 */
	private async deleteMessageWithFiles(messageId: number): Promise<void> {
		const attachments = await this.prisma.messageAttachment.findMany({
			where: { messageId },
			select: { fileId: true }
		})

		await this.prisma.message.delete({ where: { id: messageId } })
		await this.messageReads.remove([BigInt(messageId)])
		await this.messageEdits.remove([BigInt(messageId)])
		await this.releaseFiles(attachments.map((a) => a.fileId))
	}

	/**
	 * Удаляет файлы, на которые не осталось ни одной ссылки.
	 *
	 * Сам подсчёт ссылок живёт в хранилище: раньше та же пятёрка count() была
	 * скопирована в двух местах, и новая связь с File легко терялась в одном из них.
	 */
	private async releaseFiles(fileIds: string[]): Promise<void> {
		for (const fileId of Array.from(new Set(fileIds))) {
			await this.storageService.releaseFile(fileId)
		}
	}

	async hardDeleteMessage(messageId: number): Promise<void> {
		await this.deleteMessageWithFiles(messageId)
	}

	notifyScheduled(userId: UserId, chatId: ChatId, excludeSocketId?: string): void {
		this.realtimeGateway.sendToUser(
			userId,
			SocketEvent.MESSAGE_SCHEDULED,
			{ chatId: chatId.toString() },
			excludeSocketId
		)
	}

	async notifyRecipients(
		senderUserId: UserId,
		chatId: ChatId,
		message: MessageResponseDto,
		excludeSocketId?: string,
		silent = false
	): Promise<void> {
		const chatType = detectChatType(chatId)
		const recipients = await this.getRecipients(senderUserId, chatId, chatType)
		const wsTargets = Array.from(new Set([...recipients, senderUserId]))

		await this.chatReadState.onNewMessage(chatId, BigInt(message.id), recipients)

		await this.chatReadState.markReadOnSend(senderUserId, chatId, BigInt(message.id))

		const offline: UserId[] = []

		for (const userId of wsTargets) {
			if (!this.realtimeGateway.isUserOnline(userId) && userId !== senderUserId) {
				offline.push(userId)
			}
		}

		if (chatType === ChatType.PRIVATE) {
			this.realtimeGateway.sendToUser(
				senderUserId,
				SocketEvent.MESSAGE_NEW,
				message,
				excludeSocketId
			)
		} else {
			this.realtimeGateway.sendToChat(chatId, SocketEvent.MESSAGE_NEW, message, excludeSocketId)
		}

		const batchTargets = chatType === ChatType.PRIVATE ? recipients : wsTargets

		if (batchTargets.length > 0) {
			this.realtimeGateway.sendToUsersExceptChat(
				batchTargets,
				chatId,
				SocketEvent.MESSAGE_NEW,
				message,
				excludeSocketId
			)
		}

		if (offline.length > 0) {
			const actualChatId = chatType === ChatType.CHANNEL ? message.chatId : message.senderId

			this.pushService.sendToUsers(offline, {
				title: 'Новое сообщение',
				body: message.text || 'Вложение',
				chatId: actualChatId.toString(),
				chatType,
				recipientChatId: (chatType === ChatType.PRIVATE ? message.senderId : chatId).toString(),
				sendTime: message.sendTime.toString(),
				silent
			})
		}
	}

	private async getRecipients(
		senderUserId: UserId,
		chatId: ChatId,
		chatType: ChatType
	): Promise<UserId[]> {
		if (chatType === ChatType.PRIVATE) {
			const recipient = UserId(chatId)
			return recipient === senderUserId ? [] : [recipient]
		}

		if (chatType === ChatType.GROUP) {
			const members = await this.prisma.groupMember.findMany({
				where: { groupId: chatId },
				select: { userId: true }
			})
			return members.map((m) => UserId(m.userId)).filter((id) => id !== senderUserId)
		}

		if (chatType === ChatType.CHANNEL) {
			const subs = await this.prisma.channelSubscriber.findMany({
				where: { channelId: chatId },
				select: { userId: true }
			})
			return subs.map((s) => UserId(s.userId)).filter((id) => id !== senderUserId)
		}

		return []
	}
}
