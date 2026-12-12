import { Global, Module } from '@nestjs/common'
import { ChatReadStateService } from './chat-read-state.service'
import { MessageReadsStore } from './message-reads.store'
import { PostViewsStore } from './post-views.store'
import { PostViewsFlushService } from './post-views-flush.service'
import { PrismaService } from '../../providers/prisma/prisma.service'

/**
 * Глобальный по той же причине, что и RealtimeModule: состояние прочтения требуется
 * в chats, messages и группах/каналах, а лишние forwardRef между ними ничего не дают.
 */
@Global()
@Module({
	providers: [ChatReadStateService, MessageReadsStore, PostViewsStore, PostViewsFlushService],
	exports: [ChatReadStateService, MessageReadsStore, PostViewsStore]
})
export class ChatReadStateModule {}
