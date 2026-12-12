import { Exclude, Expose, Transform, Type } from 'class-transformer'
import { OmitNull } from '../../../common/decorators/omit-null.decorator'
import { AttachmentType, MessageType } from '../../../generated/prisma/enums'
import { ForwardSourceAccess } from '../../../common/enums/forward-source-access.enum'

@Exclude()
export class MessageAttachmentDto {
	@Expose()
	fileId: string

	@Expose()
	name: string

	@Expose()
	size: number

	@Expose()
	mimeType: string

	@Expose()
	status: string

	@Expose()
	type: AttachmentType

	@Expose()
	sortOrder: number

	@Expose()
	@OmitNull()
	width?: number

	@Expose()
	@OmitNull()
	height?: number

	@Expose()
	viewOnce: boolean

	@Expose()
	@OmitNull()
	viewOnceSeconds?: number

	@Expose()
	spoiler: boolean
}

@Exclude()
export class MessageStickerDto {
	@Expose()
	@Transform(({ value }) => value?.toString())
	id: string

	@Expose()
	@Transform(({ value }) => value?.toString())
	packId: string

	@Expose()
	fileId: string

	@Expose()
	emojis: string[]
}

@Exclude()
export class MessageReadInfoDto {
	@Expose()
	userId: number

	@Expose()
	firstName: string

	@Expose()
	lastName?: string

	@Expose()
	readAt: number
}

@Exclude()
export class MessageReplyPreviewDto {
	@Expose()
	id: number

	@Expose()
	senderId: number

	@Expose()
	@OmitNull()
	chatId?: number

	@Expose()
	@OmitNull()
	text?: string

	@Expose()
	messageType: MessageType

	@Expose()
	@OmitNull()
	senderName?: string

	@Expose()
	@OmitNull()
	chatName?: string

	@Expose()
	@OmitNull()
	attachmentTypes?: AttachmentType[]

	@Expose()
	@OmitNull()
	@Transform(({ obj, value }) => value ?? obj?.sticker?.emojis?.[0])
	stickerEmoji?: string
}

@Exclude()
export class MessageContactDto {
	@Expose()
	name: string

	@Expose()
	phones: string[]

	@Expose()
	emails: string[]

	@Expose()
	urls: string[]

	@Expose()
	addresses: string[]

	@Expose()
	@OmitNull()
	organization?: string

	@Expose()
	@OmitNull()
	jobTitle?: string

	@Expose()
	@OmitNull()
	birthday?: string
}

@Exclude()
export class MessageResponseDto {
	@Expose()
	id: number

	@Expose()
	senderId: number

	@Expose()
	chatId: number

	@Expose()
	@OmitNull()
	text?: string

	@Expose()
	sendTime: number

	@Expose()
	@OmitNull()
	scheduledAt?: number

	@Expose()
	@OmitNull()
	isEdited?: boolean

	@Expose()
	@OmitNull()
	editedAt?: number

	@Expose()
	@OmitNull()
	isRead?: boolean

	@Expose()
	messageType: MessageType

	@Expose()
	@OmitNull()
	attachments: MessageAttachmentDto[]

	@Expose()
	@OmitNull()
	@Type(() => MessageStickerDto)
	sticker?: MessageStickerDto

	@Expose()
	@OmitNull()
	@Type(() => MessageContactDto)
	contact?: MessageContactDto

	@Expose()
	@OmitNull()
	systemEventType?: string

	@Expose()
	@OmitNull()
	readInfo?: MessageReadInfoDto[]

	@Expose()
	@OmitNull()
	commentsCount?: number

	@Expose()
	@OmitNull()
	views?: number

	@Expose()
	@OmitNull()
	replyToId?: number

	@Expose()
	@OmitNull()
	replyToChatId?: number

	@Expose()
	@OmitNull()
	forwardedFromChatId?: number

	@Expose()
	@OmitNull()
	forwardedFromName?: string

	@Expose()
	@OmitNull()
	forwardedFromAccess?: ForwardSourceAccess

	@Expose()
	@OmitNull()
	@Type(() => MessageReplyPreviewDto)
	replyTo?: MessageReplyPreviewDto
}
