import {
	BadRequestException,
	ForbiddenException,
	Injectable,
	NotFoundException
} from '@nestjs/common'
import { PrismaService } from '../../../providers/prisma/prisma.service'
import { EncryptionService } from '../../encryption/encryption.service'
import { ChatsService } from '../../chats/chats.service'
import { MessagesService } from '../messages.service'
import { ChatSourceResolver } from '../chat-source.resolver'
import { UserId } from '../../../common/types/user-id.type'
import { ChatId } from '../../../common/types/chat-id.type'
import { ChatType } from '../../../common/enums/chat-type.enum'
import { detectChatType } from '../../../common/utils/detect-chat-type.util'
import { MessageType, PrivacyRule, AttachmentType } from '../../../generated/prisma/enums'
import { MESSAGE_INCLUDE } from '../message-include.const'
import { MAX_MEDIA_ATTACHMENTS_PER_MESSAGE, MEDIA_ATTACHMENT_TYPES } from '../message-limits.const'
import { MessageResponseDto } from '../dto/message-response.dto'
import { ForwardMessageDto } from '../dto/forward-message.dto'
import { PrivacyAccessService } from '../../../common/privacy/privacy-access.service'
import { PrivacyField } from '../../../generated/prisma/enums'

@Injectable()
export class ForwardMessageUseCase {
	constructor(
		private readonly prisma: PrismaService,
		private readonly encryption: EncryptionService,
		private readonly chatsService: ChatsService,
		private readonly messagesService: MessagesService,
		private readonly chatSourceResolver: ChatSourceResolver,
		private readonly privacyAccess: PrivacyAccessService
	) {}

	async execute(
		userId: UserId,
		sourceChatId: ChatId,
		messageId: number,
		dto: ForwardMessageDto,
		excludeSocketId: string
	): Promise<MessageResponseDto[]> {
		const source = await this.prisma.message.findFirst({
			where: {
				AND: [this.messagesService.buildChatMessagesWhere(userId, sourceChatId), { id: messageId }]
			},
			include: MESSAGE_INCLUDE
		})

		if (!source) throw new NotFoundException('Message not found')
		if (source.messageType === MessageType.SYSTEM) {
			throw new ForbiddenException('System messages cannot be forwarded')
		}
		if (source.attachments.some((attachment) => attachment.viewOnce)) {
			throw new ForbiddenException('View-once media cannot be forwarded')
		}

		const attachments = this.selectAttachments(source.attachments, dto.fileIds)

		if (dto.fileIds?.length && attachments.length !== dto.fileIds.length) {
			throw new BadRequestException('Some fileIds do not belong to the message')
		}

		if (dto.hideCaption && attachments.length === 0) {
			throw new BadRequestException('Caption can only be hidden for messages with attachments')
		}

		this.assertMediaAttachmentsLimit(attachments.map((att) => att.type))

		this.assertSourceForwardable(userId, sourceChatId)

		const originChatId = dto.hideAuthor || dto.hideCaption ? null : this.resolveOriginChatId(source)
		const originMessageId =
			originChatId === null
				? null
				: this.resolveOriginMessageId(source, source.forwardedFromMessageId)
		const plainText = dto.hideCaption
			? null
			: this.messagesService.decryptText(source.text, source.encryptionKeyVersion)

		const targetIds = Array.from(new Set(dto.targetChatIds)).map((id) => ChatId(id))
		const results: MessageResponseDto[] = []

		for (const targetChatId of targetIds) {
			await this.assertCanSend(userId, targetChatId)
			results.push(
				await this.copyToChat(
					userId,
					targetChatId,
					source,
					attachments,
					originChatId,
					originMessageId,
					plainText,
					excludeSocketId,
					dto.silent === true
				)
			)
		}

		return results
	}

	private selectAttachments(
		sourceAttachments: Array<{ fileId: string; type: any; sortOrder: number; spoiler: boolean }>,
		fileIds?: string[]
	): Array<{ fileId: string; type: any; sortOrder: number; spoiler: boolean }> {
		if (!fileIds?.length) {
			return sourceAttachments
		}

		return sourceAttachments.filter((att) => fileIds.includes(att.fileId))
	}

	private assertMediaAttachmentsLimit(types: AttachmentType[]): void {
		const mediaCount = types.filter((type) => MEDIA_ATTACHMENT_TYPES.includes(type)).length

		if (mediaCount > MAX_MEDIA_ATTACHMENTS_PER_MESSAGE) {
			throw new BadRequestException(
				`A message can contain at most ${MAX_MEDIA_ATTACHMENTS_PER_MESSAGE} media attachments`
			)
		}
	}

	private async assertSourceForwardable(userId: UserId, sourceChatId: ChatId): Promise<void> {
		const chatType = detectChatType(sourceChatId)

		if (chatType === ChatType.GROUP) {
			const group = await this.prisma.group.findUnique({
				where: { id: sourceChatId },
				select: { noCopy: true }
			})

			if (group?.noCopy) {
				throw new ForbiddenException('Forwarding is restricted in this chat')
			}

			return
		}

		if (chatType === ChatType.CHANNEL) {
			const channel = await this.prisma.channel.findUnique({
				where: { id: sourceChatId },
				select: { noCopy: true }
			})

			if (channel?.noCopy) {
				throw new ForbiddenException('Forwarding is restricted in this chat')
			}

			return
		}

		if (chatType !== ChatType.PRIVATE) return
		if (BigInt(sourceChatId) === BigInt(userId)) return

		const [viewerSettings, peerSettings, peerExceptions] = await Promise.all([
			this.prisma.privacySettings.findUnique({
				where: { userId: UserId(userId) },
				select: { forwardAndCopy: true }
			}),
			this.prisma.privacySettings.findUnique({
				where: { userId: UserId(sourceChatId) },
				select: { forwardAndCopy: true }
			}),
			this.privacyAccess.getExceptionsForOwner(UserId(sourceChatId), [
				PrivacyField.FORWARD_AND_COPY
			])
		])

		const viewerAllows = viewerSettings?.forwardAndCopy !== PrivacyRule.NOBODY
		const peerAllows = this.privacyAccess.isAllowed(
			peerSettings?.forwardAndCopy ?? PrivacyRule.EVERYBODY,
			peerExceptions.get(PrivacyField.FORWARD_AND_COPY),
			userId
		)

		if (!viewerAllows || !peerAllows) {
			throw new ForbiddenException('Forwarding is restricted in this chat')
		}
	}

	private resolveOriginChatId(source: {
		chatId: bigint
		senderId: bigint
		forwardedFromChatId: bigint | null
	}): bigint {
		if (source.forwardedFromChatId) return source.forwardedFromChatId

		return detectChatType(ChatId(source.chatId)) === ChatType.PRIVATE
			? source.senderId
			: source.chatId
	}

	/**
	 * Пересылка пересылки ссылается на самый первый пост: именно его счётчик
	 * просмотр показывает во всех копиях.
	 */
	private resolveOriginMessageId(
		source: { id: bigint; forwardedFromMessageId: bigint | null },
		ownForwardedMessageId: bigint | null
	): bigint {
		if (ownForwardedMessageId) return ownForwardedMessageId

		return source.id
	}

	private async assertCanSend(userId: UserId, targetChatId: ChatId): Promise<void> {
		const chatType = detectChatType(targetChatId)

		if (chatType === ChatType.PRIVATE) {
			const blocked = await this.prisma.userBlackList.findFirst({
				where: {
					OR: [
						{ blockerId: userId, blockedId: targetChatId },
						{ blockerId: targetChatId, blockedId: userId }
					]
				},
				select: { id: true }
			})

			if (blocked) {
				throw new ForbiddenException('Sending messages is restricted due to blocking')
			}

			const exists = await this.prisma.user.count({ where: { id: targetChatId } })
			if (exists === 0) throw new NotFoundException('User not found')
			return
		}

		if (chatType === ChatType.GROUP) {
			const member = await this.prisma.groupMember.findFirst({
				where: { groupId: targetChatId, userId },
				select: { id: true }
			})
			if (!member) throw new ForbiddenException('User is not a group member')
			return
		}

		if (chatType === ChatType.CHANNEL) {
			const owner = await this.prisma.channel.findFirst({
				where: { id: targetChatId, ownerId: userId },
				select: { id: true }
			})
			if (!owner) throw new ForbiddenException('Only channel admins can write')
			return
		}

		throw new ForbiddenException('Unsupported chat type')
	}

	private async copyToChat(
		userId: UserId,
		targetChatId: ChatId,
		source: {
			messageType: MessageType
			stickerId: bigint | null
			contactId: number | null
			attachments: Array<{ fileId: string; type: any; sortOrder: number; spoiler: boolean }>
		},
		attachments: Array<{ fileId: string; type: any; sortOrder: number; spoiler: boolean }>,
		originChatId: bigint | null,
		originMessageId: bigint | null,
		plainText: string | null,
		excludeSocketId: string,
		silent: boolean
	): Promise<MessageResponseDto> {
		await this.chatsService.create(userId, targetChatId)

		const encryptedText = plainText ? this.encryption.encrypt(plainText) : null

		const sequenceId = await this.prisma.message.count({
			where: {
				OR: [
					{ chatId: targetChatId, senderId: userId },
					{ chatId: userId, senderId: targetChatId }
				]
			}
		})

		const created = await this.prisma.message.create({
			data: {
				sequenceId: sequenceId + 1,
				chatId: targetChatId,
				senderId: userId,
				text: encryptedText?.encrypted ?? null,
				sendTime: Date.now(),
				messageType: source.messageType,
				stickerId: source.stickerId,
				contactId: source.contactId,
				encryptionKeyVersion: encryptedText?.version ?? this.encryption.currentVersion,
				forwardedFromChatId: originChatId,
				forwardedFromMessageId: originMessageId,
				attachments: {
					createMany: {
						data: attachments.map((attachment) => ({
							fileId: attachment.fileId,
							type: attachment.type,
							sortOrder: attachment.sortOrder,
							spoiler: attachment.spoiler
						}))
					}
				}
			},
			include: MESSAGE_INCLUDE
		})

		const chatType = detectChatType(targetChatId)
		const sources = await this.chatSourceResolver.resolve(
			userId,
			originChatId !== null ? [originChatId] : []
		)
		const context = await this.messagesService.resolveMessageContext(userId, targetChatId, [
			created
		])
		const dto = this.messagesService.mapMessageToDto(created, userId, chatType, sources, context)

		this.messagesService.notifyRecipients(userId, targetChatId, dto, excludeSocketId, silent)

		return dto
	}
}
