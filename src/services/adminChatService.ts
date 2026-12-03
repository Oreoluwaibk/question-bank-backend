import { supabaseAdmin } from "./supabaseAdmin";

type RoomRow = {
  id: string;
  scope: "title" | "domain";
  scope_key: string;
  label: string;
  created_at: string;
};

type MessageRow = {
  id: string;
  room_id: string;
  user_id: string;
  body: string;
  created_at: string;
};

function isMissingChatSchema(message: string) {
  return /chat_|multi_test|relation|schema cache|does not exist/i.test(message);
}

function displayName(profile?: {
  first_name?: string | null;
  last_name?: string | null;
}) {
  const name = [profile?.first_name, profile?.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  return name || "Unnamed user";
}

export async function countChatMetrics() {
  const defaults = {
    totalChatRooms: 0,
    totalChatMessages: 0,
    activeMultiTests: 0,
  };

  const [rooms, messages, tests] = await Promise.all([
    supabaseAdmin
      .from("chat_rooms")
      .select("*", { count: "exact", head: true }),
    supabaseAdmin
      .from("chat_messages")
      .select("*", { count: "exact", head: true }),
    supabaseAdmin
      .from("multi_tests")
      .select("*", { count: "exact", head: true })
      .in("status", ["lobby", "live"]),
  ]);

  if (rooms.error && !isMissingChatSchema(rooms.error.message)) {
    throw new Error(rooms.error.message);
  }
  if (messages.error && !isMissingChatSchema(messages.error.message)) {
    throw new Error(messages.error.message);
  }
  if (tests.error && !isMissingChatSchema(tests.error.message)) {
    throw new Error(tests.error.message);
  }

  return {
    totalChatRooms: rooms.error ? 0 : rooms.count ?? 0,
    totalChatMessages: messages.error ? 0 : messages.count ?? 0,
    activeMultiTests: tests.error ? 0 : tests.count ?? 0,
  };
}

async function messageCountsForRooms(roomIds: string[]) {
  const counts = new Map<string, number>();
  const lastAt = new Map<string, string>();

  if (!roomIds.length) return { counts, lastAt };

  await Promise.all(
    roomIds.map(async (roomId) => {
      const [{ count, error: countError }, { data: latest, error: latestError }] =
        await Promise.all([
          supabaseAdmin
            .from("chat_messages")
            .select("*", { count: "exact", head: true })
            .eq("room_id", roomId),
          supabaseAdmin
            .from("chat_messages")
            .select("created_at")
            .eq("room_id", roomId)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);

      if (countError && !isMissingChatSchema(countError.message)) {
        throw new Error(countError.message);
      }
      if (latestError && !isMissingChatSchema(latestError.message)) {
        throw new Error(latestError.message);
      }

      counts.set(roomId, countError ? 0 : count ?? 0);
      if (latest?.created_at) {
        lastAt.set(roomId, latest.created_at);
      }
    })
  );

  return { counts, lastAt };
}

async function activeTestsForRooms(roomIds: string[]) {
  const map = new Map<
    string,
    { status: string; hostId: string; createdAt: string }
  >();

  if (!roomIds.length) return map;

  const { data, error } = await supabaseAdmin
    .from("multi_tests")
    .select("room_id, host_id, status, created_at")
    .in("room_id", roomIds)
    .in("status", ["lobby", "live"])
    .order("created_at", { ascending: false });

  if (error) {
    if (isMissingChatSchema(error.message)) return map;
    throw new Error(error.message);
  }

  for (const row of data ?? []) {
    if (!map.has(row.room_id)) {
      map.set(row.room_id, {
        status: row.status,
        hostId: row.host_id,
        createdAt: row.created_at,
      });
    }
  }

  return map;
}

export async function listAdminChatRooms(
  query = "",
  page = 1,
  limit = 20
) {
  const offset = (page - 1) * limit;
  const normalized = query.trim();

  let roomQuery = supabaseAdmin
    .from("chat_rooms")
    .select("*", { count: "exact" })
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (normalized) {
    roomQuery = roomQuery.or(
      `label.ilike.%${normalized}%,scope_key.ilike.%${normalized}%`
    );
  }

  const { data, count, error } = await roomQuery;

  if (error) {
    if (isMissingChatSchema(error.message)) {
      return { rooms: [], total: 0, page, limit };
    }
    throw new Error(error.message);
  }

  const rows = (data ?? []) as RoomRow[];
  const roomIds = rows.map((row) => row.id);
  const [{ counts, lastAt }, activeTests] = await Promise.all([
    messageCountsForRooms(roomIds),
    activeTestsForRooms(roomIds),
  ]);

  const rooms = rows.map((row) => {
    const active = activeTests.get(row.id);
    return {
      id: row.id,
      scope: row.scope,
      scopeKey: row.scope_key,
      label: row.label,
      createdAt: row.created_at,
      messageCount: counts.get(row.id) ?? 0,
      lastMessageAt: lastAt.get(row.id) ?? null,
      activeMultiTest: active
        ? { status: active.status, hostId: active.hostId, createdAt: active.createdAt }
        : null,
    };
  });

  return {
    rooms,
    total: count ?? rooms.length,
    page,
    limit,
  };
}

async function profileMap(userIds: string[]) {
  const unique = [...new Set(userIds)];
  const map = new Map<
    string,
    { name: string; email: string | null }
  >();

  if (!unique.length) return map;

  const { data: profiles, error } = await supabaseAdmin
    .from("profiles")
    .select("id, first_name, last_name")
    .in("id", unique);

  if (error) throw new Error(error.message);

  await Promise.all(
    unique.map(async (userId) => {
      const profile = profiles?.find((row) => row.id === userId);
      let email: string | null = null;
      try {
        const { data: authData } = await supabaseAdmin.auth.admin.getUserById(
          userId
        );
        email = authData.user?.email ?? null;
      } catch {
        email = null;
      }
      map.set(userId, {
        name: displayName(profile ?? undefined),
        email,
      });
    })
  );

  return map;
}

export async function getAdminChatRoomDetail(roomId: string) {
  const { data: room, error: roomError } = await supabaseAdmin
    .from("chat_rooms")
    .select("*")
    .eq("id", roomId)
    .maybeSingle();

  if (roomError) {
    if (isMissingChatSchema(roomError.message)) {
      throw new Error("Chat is not available (run chat migrations in Supabase)");
    }
    throw new Error(roomError.message);
  }

  if (!room) {
    throw new Error("Room not found");
  }

  const [
    { count: messageCount },
    { data: messages, error: messagesError },
    { data: shareRows, error: shareError },
    { data: tests, error: testsError },
  ] = await Promise.all([
    supabaseAdmin
      .from("chat_messages")
      .select("*", { count: "exact", head: true })
      .eq("room_id", roomId),
    supabaseAdmin
      .from("chat_messages")
      .select("id, room_id, user_id, body, created_at")
      .eq("room_id", roomId)
      .order("created_at", { ascending: false })
      .limit(80),
    supabaseAdmin
      .from("chat_share_settings")
      .select("user_id, share_questions")
      .eq("room_id", roomId),
    supabaseAdmin
      .from("multi_tests")
      .select(
        "id, room_id, host_id, status, duration_seconds, question_count, started_at, ends_at, created_at"
      )
      .eq("room_id", roomId)
      .order("created_at", { ascending: false })
      .limit(5),
  ]);

  if (messagesError && !isMissingChatSchema(messagesError.message)) {
    throw new Error(messagesError.message);
  }
  if (shareError && !isMissingChatSchema(shareError.message)) {
    throw new Error(shareError.message);
  }
  if (testsError && !isMissingChatSchema(testsError.message)) {
    throw new Error(testsError.message);
  }

  const messageRows = (messages ?? []) as MessageRow[];
  const userIds = [
    ...messageRows.map((row) => row.user_id),
    ...(tests ?? []).map((row) => row.host_id),
  ];

  const people = await profileMap(userIds);

  const recentMessages = messageRows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    author: people.get(row.user_id)?.name ?? "Member",
    email: people.get(row.user_id)?.email ?? null,
    body: row.body,
    createdAt: row.created_at,
  }));

  const sharingEnabled =
    shareRows?.filter((row) => row.share_questions === true).length ?? 0;

  const recentTests = (tests ?? []).map((test) => ({
    id: test.id,
    status: test.status,
    hostId: test.host_id,
    hostName: people.get(test.host_id)?.name ?? "Host",
    durationSeconds: test.duration_seconds,
    questionCount: test.question_count,
    startedAt: test.started_at,
    endsAt: test.ends_at,
    createdAt: test.created_at,
  }));

  return {
    id: room.id,
    scope: room.scope,
    scopeKey: room.scope_key,
    label: room.label,
    createdAt: room.created_at,
    messageCount: messageCount ?? recentMessages.length,
    sharingEnabled,
    recentMessages: recentMessages.reverse(),
    recentMultiTests: recentTests,
  };
}

export async function deleteAdminChatMessage(messageId: string) {
  const { data: existing, error: existingError } = await supabaseAdmin
    .from("chat_messages")
    .select("id, room_id")
    .eq("id", messageId)
    .maybeSingle();

  if (existingError) {
    if (isMissingChatSchema(existingError.message)) {
      throw new Error("Chat is not available");
    }
    throw new Error(existingError.message);
  }

  if (!existing) {
    throw new Error("Message not found");
  }

  const { error } = await supabaseAdmin
    .from("chat_messages")
    .delete()
    .eq("id", messageId);

  if (error) throw new Error(error.message);

  return { deleted: true, roomId: existing.room_id };
}