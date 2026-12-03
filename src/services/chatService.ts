import { supabaseAdmin } from "./supabaseAdmin";
import { getSubscriptionStatus } from "./subscriptionService";
import {
  calculateMaxScore,
  gradeQuestion,
} from "../lib/grading";

export type RoomScope = "title" | "domain";
export type MultiTestStatus = "lobby" | "live" | "ended";

const DURATIONS = [10, 15, 30];
const QUESTION_COUNTS = [5, 10, 20];
const MESSAGE_LIMIT = 80;

export class ChatError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type RoomRow = {
  id: string;
  scope: RoomScope;
  scope_key: string;
  label: string;
  created_at: string;
};

type TestRow = {
  id: string;
  room_id: string;
  host_id: string;
  status: MultiTestStatus;
  duration_seconds: number;
  question_count: number;
  started_at: string | null;
  ends_at: string | null;
  created_at: string;
};

type QuestionRow = {
  id: string;
  position: number;
  type: string;
  question: string;
  options: string[] | null;
  answer: unknown;
  topic: string | null;
  domain: string | null;
};

type ParticipantRow = {
  multi_test_id: string;
  user_id: string;
  status: "joined" | "finished";
  answers: Record<string, unknown> | null;
  score: number | null;
  max_score: number | null;
  accuracy: number | null;
  left_early: boolean;
  finished_at: string | null;
  joined_at: string;
};

function normalizeTitle(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function displayName(profile?: {
  first_name?: string | null;
  last_name?: string | null;
}) {
  const name = [profile?.first_name, profile?.last_name]
    .filter((part) => part && part.trim())
    .join(" ")
    .trim();
  return name || "Member";
}

async function namesFor(userIds: string[]) {
  const unique = [...new Set(userIds)];
  const names = new Map<string, string>();
  if (!unique.length) return names;

  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("id, first_name, last_name")
    .in("id", unique);

  if (error) throw new ChatError(error.message, 500);

  for (const row of data ?? []) {
    names.set(row.id, displayName(row));
  }
  for (const id of unique) {
    if (!names.has(id)) names.set(id, "Member");
  }
  return names;
}

async function userScopes(userId: string) {
  const [{ data: materials, error: materialError }, { data: questions, error: questionError }] =
    await Promise.all([
      supabaseAdmin.from("materials").select("title").eq("user_id", userId),
      supabaseAdmin
        .from("questions")
        .select("material_title, domain")
        .eq("creator_id", userId),
    ]);

  if (materialError) throw new ChatError(materialError.message, 500);
  if (questionError) throw new ChatError(questionError.message, 500);

  const titles = new Map<string, string>();
  const addTitle = (value: unknown) => {
    const label = String(value ?? "").trim().replace(/\s+/g, " ");
    if (!label) return;
    const key = normalizeTitle(label);
    if (!titles.has(key)) titles.set(key, label);
  };

  for (const material of materials ?? []) addTitle(material.title);
  const domains = new Set<string>();
  for (const question of questions ?? []) {
    addTitle(question.material_title);
    if (question.domain) domains.add(String(question.domain));
  }

  return { titles, domains };
}

function assertRoomAccess(
  room: RoomRow,
  scopes: { titles: Map<string, string>; domains: Set<string> }
) {
  const allowed =
    room.scope === "title"
      ? scopes.titles.has(room.scope_key)
      : scopes.domains.has(room.scope_key);
  if (!allowed) {
    throw new ChatError(
      "You can only enter rooms for a title or domain you already have questions in.",
      403
    );
  }
}

async function requireRoom(userId: string, roomId: string) {
  const { data, error } = await supabaseAdmin
    .from("chat_rooms")
    .select("id, scope, scope_key, label, created_at")
    .eq("id", roomId)
    .maybeSingle();

  if (error) throw new ChatError(error.message, 500);
  if (!data) throw new ChatError("Room not found", 404);

  const scopes = await userScopes(userId);
  assertRoomAccess(data as RoomRow, scopes);
  return data as RoomRow;
}

async function upsertRoom(scope: RoomScope, scopeKey: string, label: string) {
  const { data: existing, error: readError } = await supabaseAdmin
    .from("chat_rooms")
    .select("id, scope, scope_key, label, created_at")
    .eq("scope", scope)
    .eq("scope_key", scopeKey)
    .maybeSingle();

  if (readError) throw new ChatError(readError.message, 500);
  if (existing) return existing as RoomRow;

  const { data, error } = await supabaseAdmin
    .from("chat_rooms")
    .insert({ scope, scope_key: scopeKey, label })
    .select("id, scope, scope_key, label, created_at")
    .single();

  if (error) {
    if (error.code === "23505") {
      const { data: raced, error: racedError } = await supabaseAdmin
        .from("chat_rooms")
        .select("id, scope, scope_key, label, created_at")
        .eq("scope", scope)
        .eq("scope_key", scopeKey)
        .single();
      if (racedError) throw new ChatError(racedError.message, 500);
      return raced as RoomRow;
    }
    throw new ChatError(error.message, 500);
  }

  return data as RoomRow;
}

export async function listChatRooms(userId: string) {
  const scopes = await userScopes(userId);
  const titles = [...scopes.titles.entries()].map(([scopeKey, label]) => ({
    scope: "title" as const,
    scopeKey,
    label,
  }));
  const domains = [...scopes.domains].sort().map((domain) => ({
    scope: "domain" as const,
    scopeKey: domain,
    label: domain,
  }));
  return { rooms: [...titles, ...domains] };
}

export async function openChatRoom(
  userId: string,
  scope: RoomScope,
  scopeKey: string
) {
  const scopes = await userScopes(userId);
  if (scope === "title") {
    const key = normalizeTitle(scopeKey);
    const label = scopes.titles.get(key);
    if (!label) {
      throw new ChatError("You need questions with this title to enter the room.", 403);
    }
    return upsertRoom("title", key, label);
  }

  const domain = scopeKey.trim().toUpperCase();
  if (!scopes.domains.has(domain)) {
    throw new ChatError("You need questions in this domain to enter the room.", 403);
  }
  return upsertRoom("domain", domain, domain);
}

export async function getChatRoom(userId: string, roomId: string) {
  return requireRoom(userId, roomId);
}

export async function listMessages(userId: string, roomId: string) {
  await requireRoom(userId, roomId);
  const { data, error } = await supabaseAdmin
    .from("chat_messages")
    .select("id, room_id, user_id, body, created_at")
    .eq("room_id", roomId)
    .order("created_at", { ascending: false })
    .limit(MESSAGE_LIMIT);

  if (error) throw new ChatError(error.message, 500);

  const rows = [...(data ?? [])].reverse();
  const names = await namesFor(rows.map((row) => row.user_id));
  return {
    messages: rows.map((row) => ({
      id: row.id,
      roomId: row.room_id,
      userId: row.user_id,
      author: names.get(row.user_id) ?? "Member",
      body: row.body,
      createdAt: row.created_at,
    })),
  };
}

export async function postMessage(userId: string, roomId: string, body: string) {
  await requireRoom(userId, roomId);
  const text = body.trim().replace(/\s+/g, " ");
  if (!text) throw new ChatError("Message is empty");
  if (text.length > 1000) throw new ChatError("Message is too long");

  const { data, error } = await supabaseAdmin
    .from("chat_messages")
    .insert({ room_id: roomId, user_id: userId, body: text })
    .select("id, room_id, user_id, body, created_at")
    .single();

  if (error) throw new ChatError(error.message, 500);

  const names = await namesFor([userId]);
  return {
    id: data.id,
    roomId: data.room_id,
    userId: data.user_id,
    author: names.get(userId) ?? "Member",
    body: data.body,
    createdAt: data.created_at,
  };
}

async function shareState(userId: string, roomId: string) {
  const { data, error } = await supabaseAdmin
    .from("chat_share_settings")
    .select("share_questions")
    .eq("room_id", roomId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new ChatError(error.message, 500);
  return Boolean(data?.share_questions);
}

export async function getShareSetting(userId: string, roomId: string) {
  await requireRoom(userId, roomId);
  return { shareQuestions: await shareState(userId, roomId) };
}

export async function setShareSetting(
  userId: string,
  roomId: string,
  shareQuestions: boolean
) {
  await requireRoom(userId, roomId);
  const { error } = await supabaseAdmin.from("chat_share_settings").upsert(
    {
      room_id: roomId,
      user_id: userId,
      share_questions: shareQuestions,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "room_id,user_id" }
  );

  if (error) throw new ChatError(error.message, 500);
  return { shareQuestions };
}

export async function listSharedQuestions(userId: string, roomId: string) {
  const room = await requireRoom(userId, roomId);
  const { data: settings, error } = await supabaseAdmin
    .from("chat_share_settings")
    .select("user_id")
    .eq("room_id", roomId)
    .eq("share_questions", true);

  if (error) throw new ChatError(error.message, 500);
  const ownerIds = (settings ?? []).map((row) => row.user_id);
  if (!ownerIds.length) return { questions: [] };

  let query = supabaseAdmin
    .from("questions")
    .select("id, creator_id, material_title, type, question, options, topic, domain, created_at")
    .in("creator_id", ownerIds)
    .order("created_at", { ascending: false })
    .limit(200);

  if (room.scope === "domain") {
    query = query.eq("domain", room.scope_key);
  }

  const { data: questions, error: questionError } = await query;
  if (questionError) throw new ChatError(questionError.message, 500);

  const matched =
    room.scope === "title"
      ? (questions ?? []).filter(
          (question) => normalizeTitle(question.material_title ?? "") === room.scope_key
        )
      : questions ?? [];

  const names = await namesFor(matched.map((question) => question.creator_id));
  return {
    questions: matched.map((question) => ({
      id: question.id,
      ownerId: question.creator_id,
      owner: names.get(question.creator_id) ?? "Member",
      type: question.type,
      question: question.question,
      options: question.options,
      topic: question.topic,
      domain: question.domain,
    })),
  };
}

async function assertTimedAccess(userId: string) {
  const status = await getSubscriptionStatus(userId);
  if (!status.allowTimed) {
    const error = new Error(
      "Timed multi-tests are a Pro feature. Subscribe to Pro to host or join one."
    );
    (error as Error & { code?: string }).code = "SUBSCRIPTION_REQUIRED";
    throw error;
  }
}

async function loadTestQuestions(testId: string) {
  const { data, error } = await supabaseAdmin
    .from("multi_test_questions")
    .select("id, position, type, question, options, answer, topic, domain")
    .eq("multi_test_id", testId)
    .order("position", { ascending: true });

  if (error) throw new ChatError(error.message, 500);
  return (data ?? []) as QuestionRow[];
}

async function loadParticipants(testId: string) {
  const { data, error } = await supabaseAdmin
    .from("multi_test_participants")
    .select(
      "multi_test_id, user_id, status, answers, score, max_score, accuracy, left_early, finished_at, joined_at"
    )
    .eq("multi_test_id", testId)
    .order("joined_at", { ascending: true });

  if (error) throw new ChatError(error.message, 500);
  return (data ?? []) as ParticipantRow[];
}

function scoreAnswers(questions: QuestionRow[], answers: Record<string, unknown> | null) {
  const given = answers ?? {};
  const score = questions.reduce(
    (sum, question) => sum + gradeQuestion(question, given[question.id]),
    0
  );
  const maxScore = calculateMaxScore(questions);
  return {
    score,
    maxScore,
    accuracy: maxScore ? Number((score / maxScore).toFixed(4)) : 0,
  };
}

async function writeScore(
  participant: ParticipantRow,
  questions: QuestionRow[],
  leftEarly: boolean
) {
  const result = scoreAnswers(questions, participant.answers);
  const finishedAt = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from("multi_test_participants")
    .update({
      status: "finished",
      score: result.score,
      max_score: result.maxScore,
      accuracy: result.accuracy,
      left_early: leftEarly,
      finished_at: finishedAt,
    })
    .eq("multi_test_id", participant.multi_test_id)
    .eq("user_id", participant.user_id)
    .eq("status", "joined");

  if (error) throw new ChatError(error.message, 500);
  return {
    ...participant,
    status: "finished" as const,
    ...result,
    left_early: leftEarly,
    finished_at: finishedAt,
  };
}

async function endIfNobodyLeft(test: TestRow) {
  const participants = await loadParticipants(test.id);
  if (participants.some((participant) => participant.status === "joined")) {
    return test;
  }
  const { error } = await supabaseAdmin
    .from("multi_tests")
    .update({ status: "ended" })
    .eq("id", test.id)
    .eq("status", "live");
  if (error) throw new ChatError(error.message, 500);
  return { ...test, status: "ended" as const };
}

async function settleTest(test: TestRow) {
  if (test.status !== "live" || !test.ends_at) return test;
  if (new Date(test.ends_at).getTime() > Date.now()) return test;

  const [questions, participants] = await Promise.all([
    loadTestQuestions(test.id),
    loadParticipants(test.id),
  ]);

  for (const participant of participants) {
    if (participant.status === "joined") {
      await writeScore(participant, questions, false);
    }
  }

  const { error } = await supabaseAdmin
    .from("multi_tests")
    .update({ status: "ended" })
    .eq("id", test.id)
    .eq("status", "live");
  if (error) throw new ChatError(error.message, 500);
  return { ...test, status: "ended" as const };
}

async function latestRoomTest(roomId: string) {
  const { data, error } = await supabaseAdmin
    .from("multi_tests")
    .select(
      "id, room_id, host_id, status, duration_seconds, question_count, started_at, ends_at, created_at"
    )
    .eq("room_id", roomId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new ChatError(error.message, 500);
  return data ? await settleTest(data as TestRow) : null;
}

function publicQuestion(question: QuestionRow) {
  return {
    id: question.id,
    position: question.position,
    type: question.type,
    question: question.question,
    options: Array.isArray(question.options) ? question.options : null,
    topic: question.topic,
    domain: question.domain,
  };
}

async function presentTest(test: TestRow | null, userId: string) {
  if (!test) return { test: null };

  const participants = await loadParticipants(test.id);
  const mine = participants.find((participant) => participant.user_id === userId);
  const isParticipant = Boolean(mine);
  const names = await namesFor([
    test.host_id,
    ...participants.map((participant) => participant.user_id),
  ]);

  if (test.status !== "lobby" && !isParticipant) {
    return {
      test: {
        id: test.id,
        status: test.status,
        canJoin: false,
        isParticipant: false,
        isHost: false,
        message:
          test.status === "live"
            ? "A multi-test is in progress. Joining is closed."
            : "A multi-test has finished. Scores are visible only to the people who took it.",
      },
    };
  }

  const questions =
    isParticipant && test.status !== "lobby" ? await loadTestQuestions(test.id) : [];

  return {
    test: {
      id: test.id,
      status: test.status,
      hostId: test.host_id,
      hostName: names.get(test.host_id) ?? "Member",
      durationSeconds: test.duration_seconds,
      questionCount: test.question_count,
      startedAt: test.started_at,
      endsAt: test.ends_at,
      canJoin: test.status === "lobby" && !isParticipant,
      isParticipant,
      isHost: test.host_id === userId,
      myStatus: mine?.status ?? null,
      myAnswers: mine?.answers ?? {},
      myScore: mine?.status === "finished" ? mine.score : null,
      myMaxScore: mine?.status === "finished" ? mine.max_score : null,
      questions: questions.map(publicQuestion),
      participants: participants.map((participant) => ({
        userId: participant.user_id,
        name: names.get(participant.user_id) ?? "Member",
        status: participant.status,
        leftEarly: participant.left_early,
        finishedAt: participant.finished_at,
        score: participant.status === "finished" ? participant.score : null,
        maxScore: participant.status === "finished" ? participant.max_score : null,
        accuracy: participant.status === "finished" ? participant.accuracy : null,
      })),
    },
  };
}

export async function getMultiTest(userId: string, roomId: string) {
  await requireRoom(userId, roomId);
  const current = await latestRoomTest(roomId);
  if (!current || (current.status === "ended" && !current.started_at)) return { test: null };

  if (current.status === "ended") {
    const participants = await loadParticipants(current.id);
    if (!participants.some((participant) => participant.user_id === userId)) {
      return { test: null };
    }
  }

  return presentTest(current, userId);
}

export async function createMultiTest(
  userId: string,
  roomId: string,
  durationMinutes: number,
  questionCount: number
) {
  await requireRoom(userId, roomId);
  await assertTimedAccess(userId);
  if (!DURATIONS.includes(durationMinutes)) {
    throw new ChatError("Choose a 10, 15, or 30 minute test");
  }
  if (!QUESTION_COUNTS.includes(questionCount)) {
    throw new ChatError("Choose 5, 10, or 20 questions");
  }

  const current = await latestRoomTest(roomId);
  if (current && current.status !== "ended") {
    throw new ChatError("A multi-test is already open in this room", 409);
  }

  const { data, error } = await supabaseAdmin
    .from("multi_tests")
    .insert({
      room_id: roomId,
      host_id: userId,
      status: "lobby",
      duration_seconds: durationMinutes * 60,
      question_count: questionCount,
    })
    .select(
      "id, room_id, host_id, status, duration_seconds, question_count, started_at, ends_at, created_at"
    )
    .single();

  if (error) throw new ChatError(error.message, 500);

  const { error: joinError } = await supabaseAdmin.from("multi_test_participants").insert({
    multi_test_id: data.id,
    user_id: userId,
    status: "joined",
  });
  if (joinError) throw new ChatError(joinError.message, 500);

  return presentTest(data as TestRow, userId);
}

export async function joinMultiTest(userId: string, roomId: string) {
  await requireRoom(userId, roomId);
  await assertTimedAccess(userId);
  const current = await latestRoomTest(roomId);
  if (!current || current.status !== "lobby") {
    throw new ChatError("This multi-test has already started. Joining is closed.", 403);
  }

  const { error } = await supabaseAdmin.from("multi_test_participants").upsert(
    {
      multi_test_id: current.id,
      user_id: userId,
      status: "joined",
    },
    { onConflict: "multi_test_id,user_id", ignoreDuplicates: true }
  );
  if (error) throw new ChatError(error.message, 500);
  return presentTest(current, userId);
}

async function questionsForSharers(room: RoomRow, userIds: string[]) {
  if (!userIds.length) return [];

  const { data: settings, error: shareError } = await supabaseAdmin
    .from("chat_share_settings")
    .select("user_id")
    .eq("room_id", room.id)
    .eq("share_questions", true)
    .in("user_id", userIds);

  if (shareError) throw new ChatError(shareError.message, 500);
  const sharers = (settings ?? []).map((row) => row.user_id);
  if (!sharers.length) return [];

  let query = supabaseAdmin
    .from("questions")
    .select("type, question, options, answer, topic, domain, material_title, creator_id")
    .in("creator_id", sharers);

  if (room.scope === "domain") query = query.eq("domain", room.scope_key);

  const { data, error } = await query.limit(400);
  if (error) throw new ChatError(error.message, 500);

  return room.scope === "title"
    ? (data ?? []).filter(
        (question) => normalizeTitle(question.material_title ?? "") === room.scope_key
      )
    : data ?? [];
}

function shuffle<T>(items: T[]) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

export async function startMultiTest(userId: string, roomId: string) {
  const room = await requireRoom(userId, roomId);
  const current = await latestRoomTest(roomId);
  if (!current || current.status !== "lobby") {
    throw new ChatError("There is no multi-test waiting to start", 409);
  }
  if (current.host_id !== userId) {
    throw new ChatError("Only the host can start the multi-test", 403);
  }

  const participants = await loadParticipants(current.id);
  const pool = shuffle(
    await questionsForSharers(
      room,
      participants.map((participant) => participant.user_id)
    )
  ).slice(0, current.question_count);

  if (!pool.length) {
    throw new ChatError(
      "Turn on question sharing. The test uses questions from people in the lobby who allow this room to see them."
    );
  }

  const rows = pool.map((question, index) => ({
    multi_test_id: current.id,
    position: index + 1,
    type: question.type,
    question: question.question,
    options: question.options ?? null,
    answer: question.answer ?? null,
    topic: question.topic ?? null,
    domain: question.domain ?? null,
  }));

  const { error: insertError } = await supabaseAdmin
    .from("multi_test_questions")
    .insert(rows);
  if (insertError) throw new ChatError(insertError.message, 500);

  const startedAt = new Date();
  const endsAt = new Date(startedAt.getTime() + current.duration_seconds * 1000);
  const { data, error } = await supabaseAdmin
    .from("multi_tests")
    .update({
      status: "live",
      question_count: rows.length,
      started_at: startedAt.toISOString(),
      ends_at: endsAt.toISOString(),
    })
    .eq("id", current.id)
    .eq("status", "lobby")
    .select(
      "id, room_id, host_id, status, duration_seconds, question_count, started_at, ends_at, created_at"
    )
    .single();

  if (error) throw new ChatError(error.message, 500);
  return presentTest(data as TestRow, userId);
}

async function requireLiveParticipant(userId: string, roomId: string) {
  const current = await latestRoomTest(roomId);
  if (!current || current.status !== "live") {
    throw new ChatError("The multi-test is not in progress", 409);
  }
  const participants = await loadParticipants(current.id);
  const mine = participants.find((participant) => participant.user_id === userId);
  if (!mine) throw new ChatError("You are not in this multi-test", 403);
  if (mine.status !== "joined") {
    throw new ChatError("You have already finished this multi-test", 409);
  }
  return { test: current, participant: mine };
}

export async function saveMultiTestAnswer(
  userId: string,
  roomId: string,
  questionId: string,
  answer: unknown
) {
  await requireRoom(userId, roomId);
  const { test, participant } = await requireLiveParticipant(userId, roomId);
  const questions = await loadTestQuestions(test.id);
  if (!questions.some((question) => question.id === questionId)) {
    throw new ChatError("That question is not part of this multi-test", 404);
  }

  const answers = { ...(participant.answers ?? {}), [questionId]: answer };
  const { error } = await supabaseAdmin
    .from("multi_test_participants")
    .update({ answers })
    .eq("multi_test_id", test.id)
    .eq("user_id", userId)
    .eq("status", "joined");

  if (error) throw new ChatError(error.message, 500);
  return presentTest(test, userId);
}

async function finishParticipant(userId: string, roomId: string, leftEarly: boolean) {
  await requireRoom(userId, roomId);
  const current = await latestRoomTest(roomId);
  if (!current) throw new ChatError("There is no multi-test to leave", 404);

  if (current.status === "lobby") {
    if (current.host_id === userId) {
      const { error } = await supabaseAdmin
        .from("multi_tests")
        .update({ status: "ended" })
        .eq("id", current.id)
        .eq("status", "lobby");
      if (error) throw new ChatError(error.message, 500);
      return { test: null };
    }

    const { error } = await supabaseAdmin
      .from("multi_test_participants")
      .delete()
      .eq("multi_test_id", current.id)
      .eq("user_id", userId);
    if (error) throw new ChatError(error.message, 500);
    return presentTest(current, userId);
  }

  if (current.status !== "live") {
    return presentTest(current, userId);
  }

  const participants = await loadParticipants(current.id);
  const mine = participants.find((participant) => participant.user_id === userId);
  if (!mine) throw new ChatError("You are not in this multi-test", 403);
  if (mine.status === "joined") {
    const questions = await loadTestQuestions(current.id);
    await writeScore(mine, questions, leftEarly);
  }

  const ended = await endIfNobodyLeft(current);
  return presentTest(ended, userId);
}

export function leaveMultiTest(userId: string, roomId: string) {
  return finishParticipant(userId, roomId, true);
}

export function completeMultiTest(userId: string, roomId: string) {
  return finishParticipant(userId, roomId, false);
}
