import { test, mock } from 'node:test';
import assert from 'node:assert';
import { RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import buildApp from '../src/app';
import { handleVoiceEvent } from '../src/modules/voice/event-handler';
import { syncVoicePermissions } from '../src/modules/voice/permission-sync';
import { keys } from '../src/modules/voice/sessions';

const livekit = {
  apiKey: 'test-key',
  apiSecret: 'test-secret-at-least-32-chars-long',
  url: 'http://livekit.test:7880',
  publicUrl: 'ws://livekit.test:7880',
};

type Access = { status: number; body?: Record<string, unknown> } | 'unavailable';

interface Update {
  room: string;
  identity: string;
  permission: { canSubscribe?: boolean; canPublish?: boolean; canPublishSources?: TrackSource[]; canPublishData?: boolean };
}

test('Aplicar en vivo los cambios de permisos de voz', async (t) => {
  const app = buildApp({
    redisHost: process.env.REDIS_HOST || 'localhost',
    redisPort: process.env.REDIS_PORT || 6379,
    livekit,
  });
  await app.ready();
  t.after(async () => {
    mock.restoreAll();
    // Solo se borra lo que este archivo sembró: los demás tests corren en paralelo contra el mismo Redis
    if (seeded.length > 0) await app.redis.del(seeded);
    await app.close();
  });

  // Lo que Server-Roles contesta en can-connect, por "canal:usuario"
  const access = new Map<string, Access>();
  const consulted: string[] = [];
  const updates: Update[] = [];
  const removed: [string, string][] = [];
  let rooms: string[] = [];
  let listRoomsCalls = 0;
  let updateError: unknown = null;

  mock.method(global, 'fetch', async (url: string) => {
    const match = /channels\/([^/]+)\/can-connect\?user_id=(.+)$/.exec(String(url));
    assert.ok(match, `URL inesperada: ${url}`);
    const key = `${match[1]}:${decodeURIComponent(match[2])}`;
    consulted.push(key);
    const answer = access.get(key) ?? { status: 200, body: {} };
    if (answer === 'unavailable') throw new TypeError('fetch failed');
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body ?? {} };
  });
  mock.method(RoomServiceClient.prototype, 'listRooms', async () => {
    listRoomsCalls += 1;
    return rooms.map((name) => ({ name }));
  });
  mock.method(
    RoomServiceClient.prototype,
    'updateParticipant',
    async (room: string, identity: string, options: { permission: Update['permission'] }) => {
      if (updateError) throw updateError;
      updates.push({ room, identity, permission: options.permission });
    },
  );
  mock.method(RoomServiceClient.prototype, 'removeParticipant', async (room: string, identity: string) => {
    removed.push([room, identity]);
  });

  const seeded: string[] = [];
  const seedCall = async (userId: string, channelId: string, serverId: string) => {
    seeded.push(
      keys.userChannel(userId),
      keys.userServer(userId),
      keys.channelServer(channelId),
      keys.channelUsers(channelId),
      keys.blocked(serverId, userId),
    );
    await app.redis.set(keys.userChannel(userId), channelId);
    await app.redis.set(keys.userServer(userId), serverId);
    await app.redis.set(keys.channelServer(channelId), serverId);
    await app.redis.sAdd(keys.channelUsers(channelId), userId);
  };
  const allowed = (extra: Record<string, unknown>): Access => ({
    status: 200,
    body: { server_id: 'ps-srv', can_speak: true, can_video: true, can_screen_share: true, ...extra },
  });

  t.beforeEach(() => {
    access.clear();
    consulted.length = 0;
    updates.length = 0;
    removed.length = 0;
    rooms = [];
    listRoomsCalls = 0;
    updateError = null;
  });

  await t.test('member.role_assigned: le corta la cámara a ese usuario, y solo a él', async () => {
    await seedCall('ps-u1', 'ps-chan-1', 'ps-srv');
    await seedCall('ps-u2', 'ps-chan-1', 'ps-srv');
    access.set('ps-chan-1:ps-u1', allowed({ can_video: false }));

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-u1' });

    assert.deepStrictEqual(consulted, ['ps-chan-1:ps-u1']);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].room, 'ps-chan-1');
    assert.strictEqual(updates[0].identity, 'ps-u1');
    assert.deepStrictEqual(updates[0].permission, {
      canSubscribe: true,
      canPublish: true,
      canPublishSources: [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
      canPublishData: true,
    });
    assert.deepStrictEqual(result, { checked: 1, updated: 1, removed: 0, failed: 0 });
    assert.strictEqual(listRoomsCalls, 0, 'con usuario no hace falta listar las salas');
  });

  await t.test('devolver el permiso vuelve a habilitar la cámara sin reconectar', async () => {
    await seedCall('ps-u3', 'ps-chan-3', 'ps-srv');
    access.set('ps-chan-3:ps-u3', allowed({}));

    await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-u3' });

    assert.ok(updates[0].permission.canPublishSources?.includes(TrackSource.CAMERA));
  });

  await t.test('sin ningún permiso de publicación, queda solo escuchando', async () => {
    await seedCall('ps-u4', 'ps-chan-4', 'ps-srv');
    access.set('ps-chan-4:ps-u4', allowed({ can_speak: false, can_video: false, can_screen_share: false }));

    await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-u4' });

    assert.deepStrictEqual(updates[0].permission, {
      canSubscribe: true,
      canPublish: false,
      canPublishSources: [],
      canPublishData: true,
    });
  });

  await t.test('un usuario que no está en una llamada no genera consultas', async () => {
    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-nadie' });

    assert.deepStrictEqual(consulted, []);
    assert.deepStrictEqual(result, { checked: 0, updated: 0, removed: 0, failed: 0 });
  });

  await t.test('no toca la llamada que el usuario tiene en otro servidor', async () => {
    await seedCall('ps-u5', 'ps-chan-5', 'ps-otro-srv');

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-u5' });

    assert.deepStrictEqual(consulted, []);
    assert.strictEqual(result.checked, 0);
  });

  await t.test('role.permissions_updated: recalcula a todos los de las salas del servidor', async () => {
    await seedCall('ps-a', 'ps-chan-a', 'ps-srv');
    await seedCall('ps-b', 'ps-chan-a', 'ps-srv');
    await seedCall('ps-c', 'ps-chan-b', 'ps-srv');
    await seedCall('ps-d', 'ps-chan-ajeno', 'ps-otro-srv');
    // Una llamada privada: su sala no tiene servidor
    seeded.push(keys.channelUsers('ps-llamada-privada'));
    await app.redis.sAdd(keys.channelUsers('ps-llamada-privada'), 'ps-e');
    rooms = ['ps-chan-a', 'ps-chan-b', 'ps-chan-ajeno', 'ps-llamada-privada'];
    access.set('ps-chan-a:ps-b', allowed({ can_video: false }));

    const result = await syncVoicePermissions(app, 'ps-srv');

    assert.deepStrictEqual(consulted.sort(), ['ps-chan-a:ps-a', 'ps-chan-a:ps-b', 'ps-chan-b:ps-c']);
    assert.strictEqual(updates.length, 3);
    const forB = updates.find((u) => u.identity === 'ps-b');
    assert.ok(!forB?.permission.canPublishSources?.includes(TrackSource.CAMERA));
    assert.deepStrictEqual(result, { checked: 3, updated: 3, removed: 0, failed: 0 });
  });

  await t.test('role.channel_permissions_updated: solo las llamadas de ese canal, sin listar salas', async () => {
    await seedCall('ps-f', 'ps-chan-f', 'ps-srv');
    await seedCall('ps-g', 'ps-chan-g', 'ps-srv');

    await syncVoicePermissions(app, 'ps-srv', { channelId: 'ps-chan-f' });

    assert.deepStrictEqual(consulted, ['ps-chan-f:ps-f']);
    assert.strictEqual(listRoomsCalls, 0);
  });

  await t.test('si ya no puede conectarse al canal, lo saca de la llamada y bloquea su token anterior', async () => {
    await seedCall('ps-h', 'ps-chan-h', 'ps-srv');
    access.set('ps-chan-h:ps-h', { status: 403 });

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-h' });

    assert.deepStrictEqual(removed, [['ps-chan-h', 'ps-h']]);
    assert.strictEqual(updates.length, 0);
    assert.strictEqual(await app.redis.exists(keys.blocked('ps-srv', 'ps-h')), 1);
    assert.deepStrictEqual(await app.redis.sMembers(keys.channelUsers('ps-chan-h')), []);
    assert.deepStrictEqual(result, { checked: 1, updated: 0, removed: 1, failed: 0 });
  });

  await t.test('si el canal ya no existe, no hace nada', async () => {
    await seedCall('ps-i', 'ps-chan-i', 'ps-srv');
    access.set('ps-chan-i:ps-i', { status: 404 });

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-i' });

    assert.deepStrictEqual(result, { checked: 1, updated: 0, removed: 0, failed: 0 });
    assert.strictEqual(updates.length, 0);
    assert.deepStrictEqual(removed, []);
  });

  await t.test('si Server-Roles falla para uno, sigue con los demás y no lanza', async () => {
    await seedCall('ps-j', 'ps-chan-j', 'ps-srv');
    await seedCall('ps-k', 'ps-chan-j', 'ps-srv');
    rooms = ['ps-chan-j'];
    access.set('ps-chan-j:ps-j', 'unavailable');
    access.set('ps-chan-j:ps-k', allowed({ can_video: false }));

    const result = await syncVoicePermissions(app, 'ps-srv');

    assert.deepStrictEqual(updates.map((u) => u.identity), ['ps-k']);
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(result.updated, 1);
  });

  await t.test('si el participante ya salió de la sala en LiveKit, no es un error', async () => {
    await seedCall('ps-l', 'ps-chan-l', 'ps-srv');
    updateError = Object.assign(new Error('participant does not exist'), { status: 404 });

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-l' });

    assert.deepStrictEqual(result, { checked: 1, updated: 0, removed: 0, failed: 0 });
  });

  await t.test('un error real de LiveKit cuenta como falla, sin lanzar', async () => {
    await seedCall('ps-m', 'ps-chan-m', 'ps-srv');
    updateError = new Error('livekit caído');

    const result = await syncVoicePermissions(app, 'ps-srv', { userId: 'ps-m' });

    assert.strictEqual(result.failed, 1);
  });

  await t.test('el handler del consumidor enruta los eventos de permisos y deja el resto a moderación', async () => {
    const handle = handleVoiceEvent(app);
    await seedCall('ps-n', 'ps-chan-n', 'ps-srv');
    access.set('ps-chan-n:ps-n', allowed({ can_video: false }));

    await handle('member.role_removed', { server_id: 'ps-srv', user_id: 'ps-n', role_id: 'r1' });
    assert.strictEqual(updates.length, 1);

    // Un baneo sigue sacando al usuario, como antes
    await handle('member.banned', { server_id: 'ps-srv', user_id: 'ps-n' });
    assert.deepStrictEqual(removed, [['ps-chan-n', 'ps-n']]);
  });

  await t.test('los eventos de permisos sin servidor se ignoran', async () => {
    const handle = handleVoiceEvent(app);

    await handle('role.permissions_updated', {});
    await handle('role.permissions_updated', { server_id: '' });

    assert.deepStrictEqual(consulted, []);
    assert.strictEqual(listRoomsCalls, 0);
  });
});
