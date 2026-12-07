import { FastifyInstance } from 'fastify';
import { handleMemberEvent, type MemberEvent } from './moderation';
import { PERMISSION_EVENTS, syncVoicePermissions } from './permission-sync';

const isPermissionEvent = (routingKey: string) => (PERMISSION_EVENTS as readonly string[]).includes(routingKey);

const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * Handler del consumidor de RabbitMQ: los eventos de permisos se aplican a las llamadas en curso, y el resto
 * (bans, suspensiones, servidor eliminado) los resuelve handleMemberEvent. Ignora los eventos sin servidor.
 */
export function handleVoiceEvent(app: FastifyInstance) {
  const handleModeration = handleMemberEvent(app);
  return async (routingKey: string, event: MemberEvent): Promise<void> => {
    if (!isPermissionEvent(routingKey)) return handleModeration(routingKey, event);

    const serverId = nonEmpty(event?.server_id);
    if (!serverId) return;
    await syncVoicePermissions(app, serverId, {
      userId: nonEmpty(event.user_id),
      channelId: nonEmpty(event.channel_id),
    });
  };
}
