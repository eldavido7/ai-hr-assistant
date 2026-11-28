import { Prisma, type ConversationChannel } from '@prisma/client';
import { db } from './db';
import { getConversationMemoryVectorNamespace } from './hr-document-index';

const MEMORY_INDEX_RETRY_MS = 5 * 60 * 1000;
const MAX_RECENT_SESSION_MESSAGES = 6;
const MAX_SESSION_MESSAGE_CHARS = 500;
const MAX_SESSION_SUMMARY_CHARS = 1200;
const MAX_MEMORY_MESSAGE_CHARS = 800;
const MEMORY_RETRIEVAL_TOP_K = 12;
const MEMORY_RETRIEVAL_LIMIT = 4;
const MEMORY_MIN_SCORE = 0.55;

const END_SESSION_COMMANDS = new Set([
  'bye',
  'goodbye',
  'end',
  'end conversation',
  'end session',
  'start over',
  'restart',
]);

const TELEGRAM_END_COMMANDS = new Set([
  '/end',
  '/stop',
  '/restart',
  '/new',
]);

export interface IncomingConversationMessage {
  sessionId: string;
  messageId: string;
  isDuplicate: boolean;
  isEndCommand: boolean;
}

export interface ConversationTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

export interface ConversationContext {
  active: boolean;
  summary: string;
  recent: ConversationTurn[];
  recentExchangeIds: string[];
}

export interface HistoricalConversationExchange {
  id: string;
  score: number;
  createdAt: number;
  content: string;
}

export interface RecordIncomingConversationMessageInput {
  channel: ConversationChannel;
  channelUserId: string;
  providerMessageId: string;
  content: string;
  startNew?: boolean;
}

function getInactivityTimeoutMinutes(channel: ConversationChannel): number | null {
  if (channel === 'WEB' || channel === 'MOBILE') {
    return null;
  }

  const variable =
    channel === 'WHATSAPP'
      ? 'WHATSAPP_SESSION_TIMEOUT_MINUTES'
      : 'TELEGRAM_SESSION_TIMEOUT_MINUTES';
  const configured = process.env[variable];
  if (configured === undefined) {
    return 30;
  }

  const minutes = Number(configured);
  if (!Number.isInteger(minutes) || minutes < 1) {
    throw new Error(`${variable} must be a positive whole number`);
  }

  return minutes;
}

export function isConversationEndCommand(
  text: string,
  channel: ConversationChannel,
): boolean {
  const normalized = text
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase()
    .replace(/^(\/[a-z]+)@[a-z0-9_]+$/, '$1');
  return (
    END_SESSION_COMMANDS.has(normalized) ||
    (channel === 'TELEGRAM' && TELEGRAM_END_COMMANDS.has(normalized))
  );
}

export async function recordIncomingConversationMessage(
  input: RecordIncomingConversationMessageInput,
): Promise<IncomingConversationMessage> {
  const { channel, channelUserId, providerMessageId, content, startNew = false } = input;
  const now = new Date();
  const endCommand = isConversationEndCommand(content, channel);
  const timeoutMinutes = getInactivityTimeoutMinutes(channel);
  const identityLock = `${channel}:${channelUserId}`;

  try {
    return await db.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ locked: number }>>`
        SELECT 1 AS locked
        FROM (
          SELECT pg_advisory_xact_lock(hashtext(${identityLock}))
        ) AS advisory_lock
      `;

      const duplicate = await transaction.conversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate) {
        return {
          sessionId: duplicate.sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: endCommand,
        };
      }

      let session = await transaction.conversationSession.findFirst({
        where: { channel, channelUserId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });

      if (session && startNew) {
        await transaction.conversationSession.update({
          where: { id: session.id },
          data: { status: 'ENDED', endedAt: now },
        });
        session = null;
      }

      if (
        session?.inactivityTimeoutMinutes !== null &&
        session?.inactivityTimeoutMinutes !== undefined &&
        now.getTime() - session.lastActivityAt.getTime() >=
          session.inactivityTimeoutMinutes * 60 * 1000
      ) {
        await transaction.conversationSession.update({
          where: { id: session.id },
          data: { status: 'EXPIRED', endedAt: now },
        });
        session = null;
      }

      if (!session) {
        session = await transaction.conversationSession.create({
          data: {
            channel,
            channelUserId,
            inactivityTimeoutMinutes: timeoutMinutes,
            status: 'ACTIVE',
            createdAt: now,
            lastActivityAt: now,
          },
        });
      } else {
        session = await transaction.conversationSession.update({
          where: { id: session.id },
          data: { lastActivityAt: now },
        });
      }

      const message = await transaction.conversationMessage.create({
        data: {
          sessionId: session.id,
          direction: 'INBOUND',
          content,
          providerMessageId,
          processingStatus: 'PROCESSING',
          createdAt: now,
        },
        select: { id: true },
      });

      return {
        sessionId: session.id,
        messageId: message.id,
        isDuplicate: false,
        isEndCommand: endCommand,
      };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const duplicate = await db.conversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate) {
        return {
          sessionId: duplicate.sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: endCommand,
        };
      }
    }

    throw error;
  }
}

export async function recordOwnedConversationMessage(
  channel: Extract<ConversationChannel, 'WEB' | 'MOBILE'>,
  ownerUserId: string,
  sessionId: string,
  providerMessageId: string,
  content: string,
): Promise<IncomingConversationMessage> {
  const now = new Date();
  const identityLock = `${channel}:${ownerUserId}:${sessionId}`;

  try {
    return await db.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ locked: number }>>`
        SELECT 1 AS locked
        FROM (
          SELECT pg_advisory_xact_lock(hashtext(${identityLock}))
        ) AS advisory_lock
      `;

      const duplicate = await transaction.conversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate) {
        if (duplicate.sessionId !== sessionId) {
          throw new Error('Idempotency key already belongs to another conversation');
        }

        return {
          sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: isConversationEndCommand(content, channel),
        };
      }

      const session = await transaction.conversationSession.findFirst({
        where: { id: sessionId, channel, ownerUserId },
        select: { id: true, status: true },
      });

      if (!session) {
        throw new Error('Conversation not found');
      }

      if (session.status !== 'ACTIVE') {
        throw new Error('Conversation is not active');
      }

      await transaction.conversationSession.update({
        where: { id: sessionId },
        data: { lastActivityAt: now },
      });
      const message = await transaction.conversationMessage.create({
        data: {
          sessionId,
          direction: 'INBOUND',
          content,
          providerMessageId,
          processingStatus: 'PROCESSING',
          createdAt: now,
        },
        select: { id: true },
      });

      return {
        sessionId,
        messageId: message.id,
        isDuplicate: false,
        isEndCommand: isConversationEndCommand(content, channel),
      };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const duplicate = await db.conversationMessage.findUnique({
        where: { providerMessageId },
        select: { id: true, sessionId: true },
      });

      if (duplicate?.sessionId === sessionId) {
        return {
          sessionId,
          messageId: duplicate.id,
          isDuplicate: true,
          isEndCommand: isConversationEndCommand(content, channel),
        };
      }
    }

    throw error;
  }
}

export async function recordConversationAssistantResponse(
  inboundProviderMessageId: string,
  response: string,
  endSession: boolean,
  updatedSummary?: string,
): Promise<void> {
  await db.$transaction(async (transaction) => {
    const inboundMessage = await transaction.conversationMessage.findUnique({
      where: { providerMessageId: inboundProviderMessageId },
      select: { id: true, sessionId: true },
    });

    if (!inboundMessage) {
      throw new Error(`No stored conversation message found for ${inboundProviderMessageId}`);
    }

    const now = new Date();
    await transaction.conversationMessage.upsert({
      where: { inReplyToProviderMessageId: inboundProviderMessageId },
      update: {},
      create: {
        sessionId: inboundMessage.sessionId,
        direction: 'OUTBOUND',
        content: response,
        inReplyToProviderMessageId: inboundProviderMessageId,
        processingStatus: 'COMPLETED',
        createdAt: now,
      },
    });

    await transaction.conversationMessage.update({
      where: { id: inboundMessage.id },
      data: { processingStatus: 'COMPLETED' },
    });

    if (endSession) {
      await transaction.conversationSession.update({
        where: { id: inboundMessage.sessionId },
        data: { status: 'ENDED', endedAt: now, lastActivityAt: now },
      });
    } else if (updatedSummary !== undefined) {
      const [session, latestInbound] = await Promise.all([
        transaction.conversationSession.findUnique({
          where: { id: inboundMessage.sessionId },
          select: { status: true },
        }),
        transaction.conversationMessage.findFirst({
          where: { sessionId: inboundMessage.sessionId, direction: 'INBOUND' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        }),
      ]);

      if (session?.status === 'ACTIVE' && latestInbound?.id === inboundMessage.id) {
        await transaction.conversationSession.update({
          where: { id: inboundMessage.sessionId },
          data: { summary: updatedSummary.slice(0, MAX_SESSION_SUMMARY_CHARS) },
        });
      }
    }
  });
}

export async function getConversationContext(
  channel: ConversationChannel,
  sessionId: string,
  currentMessageId: string,
): Promise<ConversationContext> {
  const session = await db.conversationSession.findFirst({
    where: { id: sessionId, channel, status: 'ACTIVE' },
    select: { summary: true },
  });

  if (!session) {
    return { active: false, summary: '', recent: [], recentExchangeIds: [] };
  }

  const messages = await db.conversationMessage.findMany({
    where: {
      sessionId,
      id: { not: currentMessageId },
      session: { is: { id: sessionId, channel, status: 'ACTIVE' } },
      OR: [
        { processingStatus: 'COMPLETED' },
        { direction: 'OUTBOUND', processingStatus: null },
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_RECENT_SESSION_MESSAGES,
    select: { id: true, direction: true, content: true },
  });

  const recent = messages.reverse().map(
    (message): ConversationTurn => ({
      id: message.id,
      role: message.direction === 'INBOUND' ? 'user' : 'assistant',
      content:
        message.content.length > MAX_SESSION_MESSAGE_CHARS
          ? `${message.content.slice(0, MAX_SESSION_MESSAGE_CHARS - 3)}...`
          : message.content,
    }),
  );

  return {
    active: true,
    summary: session.summary ?? '',
    recent,
    recentExchangeIds: messages
      .filter((message) => message.direction === 'INBOUND')
      .map((message) => message.id),
  };
}

export async function retrieveRelevantConversationExchanges(
  channel: ConversationChannel,
  sessionId: string,
  query: string,
  excludedExchangeIds: string[],
): Promise<HistoricalConversationExchange[]> {
  if (!query.trim()) {
    return [];
  }

  if (!/^[a-z0-9]+$/.test(sessionId)) {
    throw new Error('Invalid conversation ID for memory retrieval');
  }

  const matches = await getConversationMemoryVectorNamespace().query({
    data: query,
    topK: MEMORY_RETRIEVAL_TOP_K,
    filter: `sessionId = '${sessionId}'`,
    includeMetadata: true,
    includeData: true,
  });
  const excludedIds = new Set(excludedExchangeIds);

  const relevantExchanges = matches
    .filter((match) => {
      const metadata = match.metadata;
      const metadataChannel = metadata?.channel;
      const channelMatches =
        metadataChannel === channel ||
        (metadataChannel === undefined && channel === 'WHATSAPP');

      return (
        typeof metadata?.sessionId === 'string' &&
        metadata.sessionId === sessionId &&
        channelMatches &&
        typeof metadata.exchangeId === 'string' &&
        !excludedIds.has(metadata.exchangeId) &&
        match.score >= MEMORY_MIN_SCORE &&
        typeof match.data === 'string'
      );
    })
    .flatMap((match) => {
      const metadata = match.metadata;
      if (typeof metadata?.exchangeId !== 'string' || typeof match.data !== 'string') {
        return [];
      }

      return [{
        id: metadata.exchangeId,
        score: match.score,
        createdAt: typeof metadata.createdAt === 'number' ? metadata.createdAt : 0,
        content: match.data,
      }];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, MEMORY_RETRIEVAL_LIMIT);

  return relevantExchanges.sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

function getConversationVectorId(channel: ConversationChannel, messageId: string): string {
  const prefix = channel === 'WHATSAPP' ? 'waexchange' : `${channel.toLowerCase()}exchange`;
  return `${prefix}-${messageId}`;
}

export async function indexConversationExchange(
  inboundMessageId: string,
): Promise<boolean> {
  const now = new Date();
  const retryBefore = new Date(now.getTime() - MEMORY_INDEX_RETRY_MS);
  const claim = await db.conversationMessage.updateMany({
    where: {
      id: inboundMessageId,
      direction: 'INBOUND',
      processingStatus: 'COMPLETED',
      memoryIndexedAt: null,
      OR: [{ memoryIndexingAt: null }, { memoryIndexingAt: { lt: retryBefore } }],
    },
    data: { memoryIndexingAt: now },
  });

  if (claim.count === 0) {
    return false;
  }

  try {
    const inbound = await db.conversationMessage.findUnique({
      where: { id: inboundMessageId },
      select: {
        id: true,
        content: true,
        providerMessageId: true,
        createdAt: true,
        sessionId: true,
        session: { select: { status: true, channel: true } },
      },
    });

    if (!inbound || !inbound.providerMessageId || inbound.session.status !== 'ACTIVE') {
      await db.conversationMessage.updateMany({
        where: { id: inboundMessageId, memoryIndexingAt: now },
        data: { memoryIndexingAt: null },
      });
      return false;
    }

    const assistant = await db.conversationMessage.findUnique({
      where: { inReplyToProviderMessageId: inbound.providerMessageId },
      select: { content: true },
    });

    if (!assistant) {
      await db.conversationMessage.updateMany({
        where: { id: inboundMessageId, memoryIndexingAt: now },
        data: { memoryIndexingAt: null },
      });
      return false;
    }

    await getConversationMemoryVectorNamespace().upsert({
      id: getConversationVectorId(inbound.session.channel, inbound.id),
      data: `User: ${inbound.content.slice(0, MAX_MEMORY_MESSAGE_CHARS)}\nAssistant: ${assistant.content.slice(0, MAX_MEMORY_MESSAGE_CHARS)}`,
      metadata: {
        channel: inbound.session.channel,
        sessionId: inbound.sessionId,
        exchangeId: inbound.id,
        createdAt: inbound.createdAt.getTime(),
      },
    });

    await db.conversationMessage.updateMany({
      where: { id: inboundMessageId, memoryIndexingAt: now },
      data: { memoryIndexedAt: new Date(), memoryIndexingAt: null },
    });
    return true;
  } catch (error) {
    await db.conversationMessage.updateMany({
      where: { id: inboundMessageId, memoryIndexingAt: now },
      data: { memoryIndexingAt: null },
    });
    throw error;
  }
}

export async function reindexActiveConversationMemory(): Promise<number> {
  const pendingMessages = await db.conversationMessage.findMany({
    where: {
      direction: 'INBOUND',
      processingStatus: 'COMPLETED',
      memoryIndexedAt: null,
      OR: [
        { memoryIndexingAt: null },
        { memoryIndexingAt: { lt: new Date(Date.now() - MEMORY_INDEX_RETRY_MS) } },
      ],
      session: { status: 'ACTIVE' },
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: { id: true },
  });

  let indexedCount = 0;
  for (const message of pendingMessages) {
    if (await indexConversationExchange(message.id)) {
      indexedCount += 1;
    }
  }

  return indexedCount;
}
