import { FastifyInstance } from 'fastify';
import { isNotFound, removeFromServerVoice } from './moderation';
import { checkConnectAccess, PermissionServiceUnavailableError, type PublishPermissions } from './permissions';
import { keys } from './sessions';
import { publishSources } from './voice.routes';

/**
 * Eventos de Server-Roles (exchange server.events) que cambian lo que alguien puede hacer en una llamada:
 * permisos de un rol, rol borrado, rol asignado o quitado, y permisos de un rol en un canal.
 */
export const PERMISSION_EVENTS = [
  'role.permissions_updated',
  'role.deleted',
  'member.role_assigned',
  'member.role_removed',
  'role.channel_permissions_updated',
] as const;

/** Cuántos participantes se consultan a Server-Roles a la vez: un cambio de rol puede afectar a mucha gente. */
const CONCURRENCY = 5;

/** Sin los campos (Server-Roles anterior a los permisos de voz) se puede publicar todo, como en /join. */
const PUBLISH_ALL: PublishPermissions = { canSpeak: true, canVideo: true, canScreenShare: true };

export interface PermissionScope {
  /** member.role_assigned / member.role_removed: solo ese usuario. */
  userId?: string;
  /** role.channel_permissions_updated: solo las llamadas de ese canal. */
  channelId?: string;
}

export interface PermissionSyncResult {
  /** A cuántos participantes se les recalcularon los permisos. */
  checked: number;
  /** A cuántos se les cambiaron los permisos de publicación en la sala. */
  updated: number;
  /** Cuántos perdieron el acceso al canal y se sacaron de la llamada. */
  removed: number;
  /** Cuántos no se pudieron revisar (Server-Roles o LiveKit fallaron): conservan lo que tenían hasta volver a entrar. */
  failed: number;
}

interface CallTarget {
  channelId: string;
  userId: string;
}

async function mapWithLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += limit) {
    await Promise.all(items.slice(i, i + limit).map(fn));
  }
}

/** Los participantes de las llamadas del servidor a los que alcanza el evento. */
async function findTargets(app: FastifyInstance, serverId: string, scope: PermissionScope): Promise<CallTarget[]> {
  if (scope.userId) {
    const [channelId, callServerId] = await Promise.all([
      app.redis.get(keys.userChannel(scope.userId)),
      app.redis.get(keys.userServer(scope.userId)),
    ]);
    // Un cambio en un servidor no toca la llamada que el usuario tenga en otro
    if (!channelId || callServerId !== serverId) return [];
    if (scope.channelId && scope.channelId !== channelId) return [];
    return [{ channelId, userId: scope.userId }];
  }

  let channelIds: string[];
  if (scope.channelId) {
    channelIds = [scope.channelId];
  } else {
    // Solo las salas con gente: son las que LiveKit tiene abiertas
    const rooms = await app.roomService.listRooms();
    channelIds = rooms.map((room) => room.name);
  }
  if (channelIds.length === 0) return [];

  const channelServers = await app.redis.mGet(channelIds.map((channelId) => keys.channelServer(channelId)));
  const targets: CallTarget[] = [];
  for (const [index, channelId] of channelIds.entries()) {
    // Las llamadas privadas y los canales de otros servidores no tienen este servidor
    if (channelServers.at(index) !== serverId) continue;
    for (const userId of await app.redis.sMembers(keys.channelUsers(channelId))) {
      targets.push({ channelId, userId });
    }
  }
  return targets;
}

/**
 * Aplica en la llamada en curso lo que el usuario puede hacer ahora. El token de LiveKit fija los permisos de
 * publicación al entrar (/join); acá se recalculan con el mismo can-connect y se actualizan en la sala, así
 * que LiveKit corta al instante la cámara, el micrófono o la pantalla que ya no estén permitidos.
 *
 * Si perdió el acceso al canal se lo saca de la llamada y se le bloquea el token anterior. Si Server-Roles o
 * LiveKit fallan para alguien, se sigue con los demás: conserva sus permisos hasta que vuelva a entrar.
 */
export async function syncVoicePermissions(
  app: FastifyInstance,
  serverId: string,
  scope: PermissionScope = {},
): Promise<PermissionSyncResult> {
  if (!app.redis.isOpen) {
    await app.redis.connect();
  }

  const result: PermissionSyncResult = { checked: 0, updated: 0, removed: 0, failed: 0 };
  const targets = await findTargets(app, serverId, scope);

  await mapWithLimit(targets, CONCURRENCY, async ({ channelId, userId }) => {
    result.checked += 1;
    try {
      const access = await checkConnectAccess(userId, channelId);
      if (access.permission === 'not_found') return; // el canal ya no existe
      if (access.permission === 'forbidden') {
        if (await removeFromServerVoice(app, serverId, userId)) result.removed += 1;
        return;
      }

      const sources = publishSources(access.publish ?? PUBLISH_ALL);
      try {
        await app.roomService.updateParticipant(channelId, userId, {
          // La actualización reemplaza todos los permisos: se repite lo que /join le dio al entrar
          permission: {
            canSubscribe: true,
            canPublish: sources.length > 0,
            canPublishSources: sources,
            canPublishData: true,
          },
        });
        result.updated += 1;
      } catch (error) {
        if (!isNotFound(error)) throw error; // ya salió de la sala
      }
    } catch (error) {
      result.failed += 1;
      app.log.warn(
        { err: error, channelId, userId, unavailable: error instanceof PermissionServiceUnavailableError },
        'No se pudieron actualizar los permisos de voz',
      );
    }
  });

  app.log.info({ serverId, ...scope, ...result }, 'Permisos de voz actualizados en las llamadas');
  return result;
}
