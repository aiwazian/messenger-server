export const SocketEvent = {
	ACCESS_DENIED: 'access_denied',

	MESSAGE_NEW: 'message:new',
	MESSAGE_EDIT: 'message:edit',
	MESSAGE_UPDATE: 'message:update',
	MESSAGE_DELETE: 'message:delete',
	MESSAGE_ATTACHMENT_DELETED: 'message:attachment_deleted',

	MESSAGE_SCHEDULED: 'message:scheduled',

	/** Актуальный счётчик просмотров поста канала; событие уходит в комнату канала. */
	MESSAGE_VIEWS: 'message:views',

	/** Новый комментарий под постом канала; событие уходит в комнату канала. */
	COMMENT_NEW: 'comment:new',

	/** Комментарий под постом канала отредактирован. */
	COMMENT_EDIT: 'comment:edit',

	/** Комментарий под постом канала удалён. */
	COMMENT_DELETE: 'comment:delete',

	/** Все комментарии канала удалены владельцем. */
	COMMENTS_CLEARED: 'comments:cleared',

	/**
	 * Сообщение закрепили.
	 *
	 * forEveryone = false: закрепление «для себя» — событие уходит только в другие
	 * сессии того же пользователя. forEveryone = true: закрепление «для всех» —
	 * событие получают все участники чата.
	 */
	MESSAGE_PIN: 'message:pin',

	/** Сообщение открепили; таргетинг тот же, что у message:pin. */
	MESSAGE_UNPIN: 'message:unpin',

	CHAT_TYPING: 'chat:typing',
	CHAT_OPEN: 'chat:open',
	CHAT_CLOSE: 'chat:close',
	CHAT_READ: 'chat:read',
	CHAT_UNREAD: 'chat:unread',
	CHAT_NEW: 'chat:new',
	HISTORY_CLEAR: 'chat:history_clear',

	USER_ONLINE: 'user:online',
	USER_OFFLINE: 'user:offline',
	UNAUTHORIZED: 'Unauthorized',

	CHAT_REMOVED: 'chat:removed',
	CHAT_UPDATED: 'chat:updated',
	PIN_CHAT: 'pin_chat',
	UNPIN_CHAT: 'unpin_chat',

	CHAT_FOLDER_NEW: 'chat_folder:new',
	CHAT_FOLDER_DELETED: 'chat_folder:deleted',

	/**
	 * Настройки уведомлений изменились на одном из устройств.
	 *
	 * Уходит во все сессии пользователя, включая ту, что прислала запрос:
	 * значение идемпотентно, а инициатор к этому моменту уже применил его
	 * локально и просто перезапишет тем же.
	 */
	SETTINGS_NOTIFICATIONS: 'settings:notifications',

	/**
	 * Уведомления по одному чату переключили на одном из устройств.
	 *
	 * Отдельно от settings:notifications: там категории чатов целиком, а здесь
	 * исключение по конкретному чату — остальным устройствам нужно перерисовать
	 * колокольчик в списке чатов и пункт меню в самом чате.
	 */
	CHAT_NOTIFICATIONS: 'chat:notifications'
} as const

export type SocketEventType = (typeof SocketEvent)[keyof typeof SocketEvent]
