const sessionKey = "current";
const validSubjectKeys = new Set(["math", "japanese", "english", "science", "social"]);
const waitingPlayerTimeoutMs = 90000;
// Allow several missed 30-second heartbeats before interrupting a match.
const matchPlayerTimeoutMs = 2 * 60 * 1000;
const matchHeartbeatTtlSeconds = 60 * 60;
const matchHeartbeatKeyPrefix = "match:";
const durableObjectBindingName = "GAME_SESSION_DO";
const durableObjectStorageBindingName = "GAME_SESSION_DURABLE_STORAGE";
const durableObjectForwardErrorCode = "GAME_SESSION_DO_FORWARD_FAILED";
const durableObjectName = "school-rpg-session";
const durableObjectConsistencyMessage =
  "Session state is handled by Cloudflare Durable Objects, so match updates are serialized in one strongly consistent coordinator.";
const kvRealtimeConsistencyWarning =
  "Cloudflare KV is eventually consistent, so rapid match synchronization can be delayed or reordered across clients. Use Durable Objects for reliable real-time battles.";

const defaultSession = {
  hosted: false,
  selectedSubjectKey: "math",
  tournamentId: 0,
  round: 0,
  closingRound: false,
  eliminatedPlayerIds: [],
  waitingPlayers: [],
  matches: {},
  updatedAt: 0,
};

let memorySession = defaultSession;

const sessionResponseBody = (body) => {
  if (!body.waitingPlayers || !body.matches) {
    return body;
  }

  // Display names travel with the selected match, not the session-wide lists.
  return {
    ...body,
    waitingPlayers: body.waitingPlayers.map(({ displayName, ...player }) => player),
    matches: Object.fromEntries(
      Object.entries(body.matches).map(([id, match]) => {
        if (!match?.displayNamesByPlayerId) {
          return [id, match];
        }
        const { displayNamesByPlayerId, ...summary } = match;
        return [id, summary];
      }),
    ),
  };
};

const json = (body, init = {}) =>
  Response.json(sessionResponseBody(body), {
    ...init,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      ...init.headers,
    },
  });

const kvBindingNames = ["GAME_SESSION_KV", "GAME_SESSION"];
const sessionStoreBindingNames = [durableObjectStorageBindingName, ...kvBindingNames];

class SessionStoreError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "SessionStoreError";
    this.code = code;
  }
}

const isKvStore = (value) => typeof value?.get === "function" && typeof value?.put === "function";

const createDurableObjectStorageAdapter = (storage) => ({
  get: async (key, type) => {
    const value = await storage.get(key);
    if (type === "json" && typeof value === "string") {
      return JSON.parse(value);
    }
    return value ?? null;
  },
  put: async (key, value) => storage.put(key, value),
  delete: async (key) => storage.delete(key),
  list: async ({ prefix = "", cursor, limit = 100 } = {}) => {
    const startAfter = cursor ? decodeURIComponent(cursor) : undefined;
    const entries = await storage.list({ prefix, startAfter, limit });
    const keys = Array.from(entries.keys()).map((name) => ({ name }));
    const lastKey = keys.at(-1)?.name;
    return {
      keys,
      cursor: keys.length >= limit && lastKey ? encodeURIComponent(lastKey) : undefined,
      list_complete: keys.length < limit,
    };
  },
});

const getConfiguredBindingNames = (env = {}) => sessionStoreBindingNames.filter((name) => env[name] !== undefined && env[name] !== null);

const getSessionStores = (env = {}) => {
  if (isKvStore(env[durableObjectStorageBindingName])) {
    return [{ name: durableObjectStorageBindingName, store: createDurableObjectStorageAdapter(env[durableObjectStorageBindingName]) }];
  }

  const configuredBindingNames = getConfiguredBindingNames(env);
  const stores = configuredBindingNames.filter((name) => kvBindingNames.includes(name) && isKvStore(env[name])).map((name) => ({ name, store: env[name] }));
  if (stores.length > 0) {
    return stores;
  }

  if (configuredBindingNames.length > 0) {
    throw new SessionStoreError(`${configuredBindingNames[0]}_IS_NOT_KV_BINDING`);
  }
  return [];
};


const normalizeDisplayName = (name) =>
  typeof name === "string" ? Array.from(name.trim()).slice(0, 20).join("").trimEnd() : "";

const normalizeSession = (session) => ({
  hosted: session?.hosted === true,
  selectedSubjectKey: validSubjectKeys.has(session?.selectedSubjectKey) ? session.selectedSubjectKey : "math",
  tournamentId: Number.isInteger(session?.tournamentId) ? session.tournamentId : 0,
  round: Number.isInteger(session?.round) ? session.round : 0,
  closingRound: session?.closingRound === true,
  eliminatedPlayerIds: Array.isArray(session?.eliminatedPlayerIds) ? session.eliminatedPlayerIds.filter(Boolean) : [],
  waitingPlayers: Array.isArray(session?.waitingPlayers)
    ? session.waitingPlayers
        .filter((player) => player?.id)
        .map((player) => ({
          id: String(player.id),
          displayName: normalizeDisplayName(player.displayName),
          joinedAt: Number.isFinite(player.joinedAt) ? player.joinedAt : 0,
          tournamentId: Number.isInteger(player.tournamentId) ? player.tournamentId : session?.tournamentId,
          round: Number.isInteger(player.round) ? player.round : session?.round,
        }))
    : [],
  matches: session?.matches && typeof session.matches === "object" ? session.matches : {},
  updatedAt: Number.isFinite(session?.updatedAt) ? session.updatedAt : 0,
});

const readSession = async (env) => {
  let stores;
  try {
    stores = getSessionStores(env);
  } catch {
    return memorySession;
  }
  if (stores.length === 0) {
    return memorySession;
  }

  for (const { store } of stores) {
    try {
      const savedSession = await store.get(sessionKey, "json");
      return normalizeSession(savedSession);
    } catch {
      // Try the next compatible binding before falling back to isolate memory.
    }
  }
  // If KV is temporarily unavailable or contains malformed JSON, keep /api/session usable.
  return memorySession;
};

const writeSession = async (env, session, { requireStoreWrite = false } = {}) => {
  const nextSession = normalizeSession({ ...session, updatedAt: Date.now() });
  let stores;
  try {
    stores = getSessionStores(env);
  } catch (error) {
    if (requireStoreWrite) {
      throw error;
    }
    memorySession = nextSession;
    return nextSession;
  }
  if (stores.length > 0) {
    let lastError;
    for (const { store } of stores) {
      try {
        await store.put(sessionKey, JSON.stringify(nextSession));
        return nextSession;
      } catch (error) {
        lastError = error;
      }
    }
    if (requireStoreWrite) {
      throw new SessionStoreError(stores[0]?.name === durableObjectStorageBindingName ? "GAME_SESSION_DO_WRITE_FAILED" : "GAME_SESSION_KV_WRITE_FAILED", lastError?.message);
    }
    // Fall back to isolate memory instead of surfacing a 500 to clients during a match.
    memorySession = nextSession;
  } else {
    if (requireStoreWrite) {
      throw new SessionStoreError("GAME_SESSION_STORE_NOT_CONFIGURED");
    }
    memorySession = nextSession;
  }
  return nextSession;
};


const deleteMatchHeartbeats = async (env, { cursor, limit = 100 } = {}) => {
  let stores;
  try {
    stores = getSessionStores(env);
  } catch {
    return { deletedCount: 0, cursor: undefined, complete: true };
  }

  const safeLimit = Math.max(1, Math.min(100, Math.round(normalizeNumber(limit, 100))));
  for (const { store } of stores) {
    if (!store?.list || !store?.delete) {
      continue;
    }
    try {
      const result = await store.list({ prefix: matchHeartbeatKeyPrefix, cursor, limit: safeLimit });
      const keys = Array.isArray(result?.keys) ? result.keys : [];
      for (const key of keys) {
        await store.delete(key.name);
      }
      return {
        deletedCount: keys.length,
        cursor: result?.list_complete ? undefined : result?.cursor,
        complete: result?.list_complete === true || !result?.cursor,
      };
    } catch {
      // Try the next compatible binding before treating cleanup as incomplete.
    }
  }
  // Cleanup is best-effort; do not block tournament administration if KV listing/deletion fails.
  return { deletedCount: 0, cursor, complete: false };
};

const maxHp = 120;

const randomId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

const isCurrentRoundPlayer = (session, player) =>
  player?.id && player.tournamentId === session.tournamentId && player.round === session.round;

const isCurrentRoundMatch = (session, match) =>
  match &&
  match.tournamentId === session.tournamentId &&
  match.round === session.round &&
  match.finished !== true;

const pruneCurrentRoundWaitingPlayers = (session, playerIdToExclude = "", now = Date.now()) => {
  const uniquePlayers = new Map();
  session.waitingPlayers
    .filter(
      (player) =>
        isCurrentRoundPlayer(session, player) &&
        player.id !== playerIdToExclude &&
        now - player.joinedAt <= waitingPlayerTimeoutMs,
    )
    .forEach((player) => uniquePlayers.set(player.id, player));
  session.waitingPlayers = Array.from(uniquePlayers.values());
};

const getMatchHeartbeatKey = (matchId, playerId) => `${matchHeartbeatKeyPrefix}${matchId}:seen:${playerId}`;

const touchMatchPlayer = (match, playerId, now = Date.now()) => {
  match.lastSeenByPlayerId ??= {};
  match.lastSeenByPlayerId[playerId] = now;
};

const writeMatchHeartbeat = async (env, match, playerId, now = Date.now()) => {
  touchMatchPlayer(match, playerId, now);
  let stores;
  try {
    stores = getSessionStores(env);
  } catch {
    stores = [];
  }
  if (match?.id && playerId) {
    for (const { store } of stores) {
      try {
        await store.put(getMatchHeartbeatKey(match.id, playerId), String(now), { expirationTtl: matchHeartbeatTtlSeconds });
        return;
      } catch {
        // Try the next compatible binding before ignoring this liveness hint.
      }
    }
  }
};

const readMatchHeartbeat = async (env, match, playerId) => {
  let stores;
  try {
    stores = getSessionStores(env);
  } catch {
    stores = [];
  }
  if (stores.length === 0 || !match?.id || !playerId) {
    return match.lastSeenByPlayerId?.[playerId];
  }
  for (const { store } of stores) {
    try {
      const savedValue = await store.get(getMatchHeartbeatKey(match.id, playerId));
      const savedLastSeen = savedValue === null ? NaN : Number(savedValue);
      if (Number.isFinite(savedLastSeen)) {
        return savedLastSeen;
      }
    } catch {
      // Try the next compatible binding before falling back to the session copy.
    }
  }
  return match.lastSeenByPlayerId?.[playerId];
};

const interruptMatch = (match, disconnectedPlayerId, now = Date.now()) => {
  if (!match || match.finished) {
    return match;
  }

  match.finished = true;
  match.winnerPlayerId = null;
  match.loserPlayerId = null;
  match.disconnectedPlayerId = disconnectedPlayerId;
  match.disconnectReason = "connectionLost";
  match.version = (Number.isInteger(match.version) ? match.version : 0) + 1;
  match.updatedAt = now;
  return match;
};

const finishMatchIfOpponentTimedOut = async (env, match, playerId, now = Date.now()) => {
  const allPlayersAcknowledged = match.playerIds?.every((id) => match.acknowledgedByPlayerId?.[id] === true);
  if (!allPlayersAcknowledged) {
    return match;
  }

  const opponentId = getOpponentId(match, playerId);
  const lastHeartbeat = (await readMatchHeartbeat(env, match, opponentId)) ?? match.createdAt ?? now;
  const opponentLastSeen = Math.max(lastHeartbeat, match.allPlayersAcknowledgedAt ?? 0);
  if (now - opponentLastSeen > matchPlayerTimeoutMs) {
    interruptMatch(match, opponentId, now);
  }
  return match;
};

const createMatch = (session, { id: playerId, displayName }, { id: opponentId, displayName: opponentName }) => {
  const firstPlayerId = Math.random() < 0.5 ? playerId : opponentId;
  const match = {
    id: randomId(),
    tournamentId: session.tournamentId,
    round: session.round,
    playerIds: [playerId, opponentId],
    displayNamesByPlayerId: { [playerId]: displayName, [opponentId]: opponentName },
    firstPlayerId,
    turnPlayerId: firstPlayerId,
    version: 0,
    finished: false,
    winnerPlayerId: null,
    loserPlayerId: null,
    hpByPlayerId: { [playerId]: maxHp, [opponentId]: maxHp },
    guardByPlayerId: { [playerId]: 0, [opponentId]: 0 },
    cooldownsByPlayerId: {
      [playerId]: { recover: 0, guard: 0, burst: 0 },
      [opponentId]: { recover: 0, guard: 0, burst: 0 },
    },
    lastAction: null,
    acknowledgedByPlayerId: { [playerId]: true, [opponentId]: false },
    processedActionIds: [],
    createdAt: Date.now(),
    lastSeenByPlayerId: { [playerId]: Date.now(), [opponentId]: Date.now() },
    updatedAt: Date.now(),
  };
  session.matches[match.id] = match;
  return match;
};

const getOpponentId = (match, playerId) => match.playerIds.find((id) => id !== playerId);

const normalizeNumber = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export const requireAdmin = (payload, env = {}) => {
  const expectedPassword = env.ADMIN_PASSWORD ?? "";
  if (!expectedPassword) {
    return { ok: false, response: json({ ok: false, error: "ADMIN_PASSWORD_NOT_CONFIGURED" }, { status: 400 }) };
  }

  if (payload?.adminPassword !== expectedPassword) {
    return { ok: false, response: json({ ok: false, error: "INVALID_PASSWORD" }, { status: 401 }) };
  }

  return { ok: true };
};

const getDurableObjectStub = (env = {}) => {
  const namespace = env[durableObjectBindingName];
  if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
    return null;
  }
  return namespace.get(namespace.idFromName(durableObjectName));
};

const forwardToDurableObject = async (request, env = {}) => {
  const stub = getDurableObjectStub(env);
  return stub ? stub.fetch(request) : null;
};

export async function onRequestGet({ request, env }) {
  try {
    const durableObjectResponse = await forwardToDurableObject(request, env);
    if (durableObjectResponse) {
      return durableObjectResponse;
    }
  } catch {
    // Keep the session endpoint available if the Durable Object binding is
    // temporarily unavailable or misconfigured; readSession can still serve the
    // KV or in-memory fallback instead of surfacing a 500 to clients.
  }
  return json(await readSession(env));
}

const handlePost = async ({ request, env, durableObjectForwardError }) => {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "INVALID_REQUEST" }, { status: 400 });
  }

  const action = payload?.action ?? "adminSave";
  const session = await readSession(env);

  if (action === "joinMatch") {
    const playerId = String(payload?.playerId ?? "");
    const displayName = normalizeDisplayName(payload?.displayName);
    const now = Date.now();
    if (!playerId) {
      return json({ ...session, matchStatus: "missing" }, { status: 400 });
    }
    if (!session.hosted) {
      return json({ ...session, matchStatus: "closed" });
    }
    if (session.eliminatedPlayerIds.includes(playerId)) {
      return json({ ...session, matchStatus: "eliminated" });
    }
    pruneCurrentRoundWaitingPlayers(session, playerId, now);
    const existingMatch = Object.values(session.matches).find((match) => isCurrentRoundMatch(session, match) && match.playerIds?.includes(playerId));
    if (existingMatch) {
      existingMatch.acknowledgedByPlayerId ??= Object.fromEntries(existingMatch.playerIds.map((id) => [id, false]));
      const wasAcknowledged = existingMatch.acknowledgedByPlayerId[playerId] === true;
      existingMatch.acknowledgedByPlayerId[playerId] = true;
      const allPlayersAcknowledged = existingMatch.playerIds.every((id) => existingMatch.acknowledgedByPlayerId?.[id] === true);
      if (allPlayersAcknowledged) {
        if (!existingMatch.allPlayersAcknowledgedAt) {
          existingMatch.allPlayersAcknowledgedAt = now;
          existingMatch.updatedAt = now;
          return json({ ...(await writeSession(env, session)), matchStatus: "matched", match: existingMatch });
        }
        return json({ ...session, matchStatus: "matched", match: existingMatch });
      }
      if (!wasAcknowledged) {
        return json({ ...(await writeSession(env, session)), matchStatus: "matchedPending", match: existingMatch });
      }
      return json({ ...session, matchStatus: "matchedPending", match: existingMatch });
    }

    // Already paired players can finish their handshake while new entries are closed.
    if (session.closingRound) {
      return json({ ...session, matchStatus: "closed" });
    }

    const otherPlayers = session.waitingPlayers.filter((player) => isCurrentRoundPlayer(session, player) && player.id !== playerId);
    if (otherPlayers.length > 0) {
      const opponent = otherPlayers[Math.floor(Math.random() * otherPlayers.length)];
      session.waitingPlayers = session.waitingPlayers.filter((player) => player.id !== playerId && player.id !== opponent.id);
      const match = createMatch(session, { id: playerId, displayName }, opponent);
      return json({ ...(await writeSession(env, session)), matchStatus: "matchedPending", match });
    }

    const alreadyWaiting = session.waitingPlayers.some((player) => isCurrentRoundPlayer(session, player) && player.id === playerId);
    if (alreadyWaiting) {
      return json({ ...session, matchStatus: "waiting" });
    }

    session.waitingPlayers = [
      ...session.waitingPlayers.filter((player) => isCurrentRoundPlayer(session, player) && player.id !== playerId),
      { id: playerId, displayName, joinedAt: now, tournamentId: session.tournamentId, round: session.round },
    ];
    return json({ ...(await writeSession(env, session)), matchStatus: "waiting" });
  }


  if (action === "getMatch") {
    const playerId = String(payload?.playerId ?? "");
    const matchId = String(payload?.matchId ?? "");
    const now = Date.now();
    const match = session.matches[matchId] ?? Object.values(session.matches).find((item) => isCurrentRoundMatch(session, item) && item.playerIds?.includes(playerId));
    if (!match || !match.playerIds?.includes(playerId)) {
      return json({ ...session, matchStatus: "missing" });
    }

    if (match.finished) {
      return json({ ...session, matchStatus: "finished", match });
    }

    if (payload?.heartbeat !== false) {
      await writeMatchHeartbeat(env, match, playerId, now);
    } else {
      touchMatchPlayer(match, playerId, now);
    }
    await finishMatchIfOpponentTimedOut(env, match, playerId, now);
    // Do not persist ordinary polling by rewriting the whole session: a stale getMatch
    // write can overwrite a just-submitted skill in KV and leave the other player stuck
    // on an old turn. Heartbeats are stored separately above, and the session is persisted
    // only when the poll actually changes the match outcome, such as a disconnect timeout.
    if (match.finished) {
      return json({ ...(match.disconnectReason ? await writeSession(env, session) : session), matchStatus: "finished", match });
    }
    return json({ ...session, matchStatus: "matched", match });
  }

  if (action === "leaveMatch") {
    const playerId = String(payload?.playerId ?? "");
    const matchId = String(payload?.matchId ?? "");
    session.waitingPlayers = session.waitingPlayers.filter((player) => player.id !== playerId);
    const match = session.matches[matchId] ?? Object.values(session.matches).find((item) => isCurrentRoundMatch(session, item) && item.playerIds?.includes(playerId));
    if (match?.playerIds?.includes(playerId) && match.finished !== true) {
      interruptMatch(match, playerId);
    }
    return json(await writeSession(env, session));
  }

  if (action === "submitSkill") {
    const playerId = String(payload?.playerId ?? "");
    const matchId = String(payload?.matchId ?? "");
    const match = session.matches[matchId];
    if (!match || !match.playerIds?.includes(playerId)) {
      return json({ ...session, matchStatus: "missing" }, { status: 404 });
    }
    const actionId = String(payload?.actionId ?? "");
    if (actionId && match.processedActionIds?.includes(actionId)) {
      return json({ ...session, matchStatus: match.finished ? "finished" : "matched", match });
    }
    if (match.finished) {
      return json({ ...session, matchStatus: "finished", match });
    }
    const now = Date.now();
    await writeMatchHeartbeat(env, match, playerId, now);
    if (Number.isInteger(payload?.expectedVersion) && payload.expectedVersion !== match.version) {
      return json({ ...session, matchStatus: "versionMismatch", match }, { status: 409 });
    }
    if (match.turnPlayerId !== playerId) {
      return json({ ...session, matchStatus: "notYourTurn", match }, { status: 409 });
    }

    const opponentId = getOpponentId(match, playerId);
    const skillType = payload?.skillType === "recover" || payload?.skillType === "guard" ? payload.skillType : "damage";
    const skillKey = String(payload?.skillKey ?? "attack");
    const effectValue = Math.max(0, Math.round(normalizeNumber(payload?.effectValue)));
    const guardReduction = Math.max(0, Math.min(60, Math.round(normalizeNumber(payload?.guardReduction))));
    const cooldownTurns = Math.max(0, Math.round(normalizeNumber(payload?.cooldownTurns)));
    const correct = Math.max(0, Math.round(normalizeNumber(payload?.correct)));
    const wrong = Math.max(0, Math.round(normalizeNumber(payload?.wrong)));

    match.hpByPlayerId[playerId] ??= maxHp;
    match.hpByPlayerId[opponentId] ??= maxHp;
    match.guardByPlayerId[playerId] ??= 0;
    match.guardByPlayerId[opponentId] ??= 0;
    match.cooldownsByPlayerId[playerId] ??= { recover: 0, guard: 0, burst: 0 };

    if (skillType === "damage") {
      const reducedDamage = Math.max(0, Math.round(effectValue * (1 - (match.guardByPlayerId[opponentId] ?? 0) / 100)));
      match.hpByPlayerId[opponentId] = Math.max(0, match.hpByPlayerId[opponentId] - reducedDamage);
      match.guardByPlayerId[opponentId] = 0;
      match.lastAction = { playerId, skillKey, skillType, effectValue: reducedDamage, correct, wrong, at: Date.now() };
    }
    if (skillType === "recover") {
      const beforeHp = match.hpByPlayerId[playerId];
      match.hpByPlayerId[playerId] = Math.min(maxHp, match.hpByPlayerId[playerId] + effectValue);
      match.lastAction = { playerId, skillKey, skillType, effectValue: match.hpByPlayerId[playerId] - beforeHp, correct, wrong, at: Date.now() };
    }
    if (skillType === "guard") {
      match.guardByPlayerId[playerId] = guardReduction;
      match.lastAction = { playerId, skillKey, skillType, effectValue: guardReduction, correct, wrong, at: Date.now() };
    }

    if (cooldownTurns > 0) {
      match.cooldownsByPlayerId[playerId][skillKey] = cooldownTurns + 1;
    }

    if (match.hpByPlayerId[opponentId] <= 0) {
      match.finished = true;
      match.winnerPlayerId = playerId;
      match.loserPlayerId = opponentId;
      if (!session.eliminatedPlayerIds.includes(opponentId)) {
        session.eliminatedPlayerIds.push(opponentId);
      }
    } else {
      match.cooldownsByPlayerId[opponentId] ??= { recover: 0, guard: 0, burst: 0 };
      Object.keys(match.cooldownsByPlayerId[opponentId]).forEach((key) => {
        match.cooldownsByPlayerId[opponentId][key] = Math.max(0, match.cooldownsByPlayerId[opponentId][key] - 1);
      });
      match.turnPlayerId = opponentId;
    }
    if (actionId) {
      match.processedActionIds = [...(match.processedActionIds ?? []), actionId].slice(-40);
    }
    match.version += 1;
    match.updatedAt = Date.now();
    return json({ ...(await writeSession(env, session)), matchStatus: match.disconnectReason ? "disconnected" : match.finished ? "finished" : "matched", match });
  }

  if (action === "finishMatch") {
    const playerId = String(payload?.playerId ?? "");
    const result = payload?.result === "lose" ? "lose" : "win";
    const matchId = String(payload?.matchId ?? "");
    if (session.matches[matchId]) {
      session.matches[matchId].finished = true;
    }
    if (result === "lose" && !session.eliminatedPlayerIds.includes(playerId)) {
      session.eliminatedPlayerIds.push(playerId);
    }
    return json(await writeSession(env, session));
  }

  const adminCheck = requireAdmin(payload, env);
  if (!adminCheck.ok) {
    return adminCheck.response;
  }

  if (action === "diagnoseSessionStore") {
    return json({ ...session, ...(await getSessionStoreDiagnostic(env, { durableObjectForwardError })) });
  }

  if (action === "cleanupMatchHeartbeats") {
    const cleanup = await deleteMatchHeartbeats(env, { cursor: payload?.cursor, limit: payload?.limit });
    return json({ ...session, heartbeatKeysDeleted: cleanup.deletedCount, cleanupCursor: cleanup.cursor, cleanupComplete: cleanup.complete });
  }

  if (action === "resetTournamentNumber") {
    session.tournamentId = 0;
    session.round = 0;
    session.closingRound = false;
    session.eliminatedPlayerIds = [];
    session.waitingPlayers = [];
    session.matches = {};
    const heartbeatKeysDeleted = await deleteMatchHeartbeats(env);
    return json({ ...(await writeSession(env, session, { requireStoreWrite: true })), heartbeatKeysDeleted });
  }

  // Older open tabs may still send advanceRound: treat it as closing admission.
  if (action === "setRegistrationClosed" || action === "advanceRound") {
    if (action === "setRegistrationClosed" && typeof payload.closed !== "boolean") {
      return json({ ok: false, error: "INVALID_REQUEST" }, { status: 400 });
    }
    if (!session.hosted) {
      return json({ ok: false, error: "SESSION_NOT_HOSTED" }, { status: 409 });
    }
    session.closingRound = action === "advanceRound" || payload.closed;
    if (session.closingRound) {
      session.waitingPlayers = [];
    }
    return json(await writeSession(env, session, { requireStoreWrite: true }));
  }

  const nextHosted = payload?.hosted === true;
  const nextSession = {
    ...session,
    hosted: nextHosted,
    selectedSubjectKey: validSubjectKeys.has(payload?.selectedSubjectKey) ? payload.selectedSubjectKey : session.selectedSubjectKey,
  };
  if (nextHosted && !session.hosted) {
    nextSession.tournamentId = session.tournamentId + 1;
    nextSession.round = 0;
    nextSession.eliminatedPlayerIds = [];
    nextSession.waitingPlayers = [];
    nextSession.matches = {};
  }
  if (!nextHosted) {
    nextSession.waitingPlayers = [];
    nextSession.matches = {};
    nextSession.closingRound = false;
    const heartbeatKeysDeleted = await deleteMatchHeartbeats(env);
    return json({ ...(await writeSession(env, nextSession, { requireStoreWrite: true })), heartbeatKeysDeleted });
  }
  return json(await writeSession(env, nextSession, { requireStoreWrite: true }));
};

const getPublicErrorCode = (error) => {
  if (error instanceof SessionStoreError) {
    return error.code;
  }
  return "SESSION_TEMPORARILY_UNAVAILABLE";
};

const serializeDiagnosticError = (error) =>
  error
    ? {
        message: error?.message ?? String(error),
        name: error?.name,
        stack: error?.stack,
      }
    : undefined;

const getSessionStoreDiagnostic = async (env = {}, { durableObjectForwardError } = {}) => {
  const durableObjectNamespaceConfigured = env[durableObjectBindingName] !== undefined && env[durableObjectBindingName] !== null;
  const durableObjectStorageConfigured = env[durableObjectStorageBindingName] !== undefined && env[durableObjectStorageBindingName] !== null;
  const durableObjectForwardErrorDetail = serializeDiagnosticError(durableObjectForwardError);
  const bindings = {
    [durableObjectBindingName]: {
      configured: durableObjectNamespaceConfigured,
      isDurableObjectNamespace:
        typeof env[durableObjectBindingName]?.idFromName === "function" &&
        typeof env[durableObjectBindingName]?.get === "function",
      forwardedToDurableObject: !durableObjectForwardErrorDetail && durableObjectStorageConfigured,
      forwardError: durableObjectForwardErrorDetail,
    },
    [durableObjectStorageBindingName]: {
      configured: durableObjectStorageConfigured,
      isDurableObjectStorage: isKvStore(env[durableObjectStorageBindingName]),
    },
    ...Object.fromEntries(
    kvBindingNames.map((name) => [
      name,
      {
        configured: env[name] !== undefined && env[name] !== null,
        isKvBinding: isKvStore(env[name]),
      },
    ]),
  ),
  };

  let stores;
  try {
    stores = getSessionStores(env);
  } catch (error) {
    return {
      ok: false,
      error: getPublicErrorCode(error),
      bindings,
      consistencyWarning: durableObjectStorageConfigured ? durableObjectConsistencyMessage : kvRealtimeConsistencyWarning,
    };
  }
  if (stores.length === 0) {
    return {
      ok: false,
      error: durableObjectForwardErrorDetail ? durableObjectForwardErrorCode : "GAME_SESSION_STORE_NOT_CONFIGURED",
      bindings,
      consistencyWarning: kvRealtimeConsistencyWarning,
    };
  }

  const diagnosticKey = `diagnostic:${crypto.randomUUID?.() ?? Date.now()}`;
  let lastError;
  for (const { name, store } of stores) {
    try {
      await store.put(diagnosticKey, "ok", { expirationTtl: 60 });
      const savedValue = await store.get(diagnosticKey);
      await store.delete?.(diagnosticKey);
      bindings[name].readWriteOk = savedValue === "ok";
      if (bindings[name].readWriteOk) {
        return { ok: true, activeBinding: name, bindings, consistencyWarning: name === durableObjectStorageBindingName ? durableObjectConsistencyMessage : kvRealtimeConsistencyWarning };
      }
      bindings[name].readWriteError = "READ_AFTER_WRITE_MISMATCH";
    } catch (error) {
      lastError = error;
      bindings[name].readWriteOk = false;
      bindings[name].readWriteError = error?.message ?? String(error);
      bindings[name].readWriteErrorName = error?.name;
    }
  }
  return {
    ok: false,
    error: stores[0]?.name === durableObjectStorageBindingName ? "GAME_SESSION_DO_WRITE_FAILED" : "GAME_SESSION_KV_WRITE_FAILED",
    message: lastError?.message,
    bindings,
    consistencyWarning: kvRealtimeConsistencyWarning,
  };
};

export async function onRequestPost(context) {
  try {
    const durableObjectResponse = await forwardToDurableObject(context.request.clone(), context.env);
    if (durableObjectResponse) {
      return durableObjectResponse;
    }
  } catch (error) {
    context.durableObjectForwardError = error;
    // Keep POST actions usable when a configured Durable Object namespace still
    // points at an old/template Worker that does not implement fetch(). The
    // original request body is preserved by forwarding a clone above, so the
    // Pages Function can continue with the KV or in-memory fallback below.
  }

  try {
    return await handlePost(context);
  } catch (error) {
    return json({ ...(await readSession(context?.env)), ok: false, error: getPublicErrorCode(error) });
  }
}


export class SessionDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const env = {
      ...this.env,
      [durableObjectStorageBindingName]: this.state.storage,
    };
    try {
      if (request.method === "GET") {
        return json(await readSession(env));
      }
      if (request.method === "POST") {
        return await handlePost({ request, env });
      }
      return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    } catch (error) {
      return json({ ...(await readSession(env)), ok: false, error: getPublicErrorCode(error) });
    }
  }
}
