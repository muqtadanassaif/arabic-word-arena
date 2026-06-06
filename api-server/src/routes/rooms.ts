import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  roomsTable,
  playersTable,
  globalPlayersTable,
} from "@workspace/db";
import { eq, and, desc, sql } from "drizzle-orm";
import {
  CreateRoomBody,
  JoinRoomBody,
  GetRoomParams,
  JoinRoomParams,
  ListPlayersParams,
  GetLeaderboardParams,
  GetGameStateParams,
  UpsertProfileBody,
} from "@workspace/api-zod";
import { logger } from "../lib/logger";

const router: IRouter = Router();

function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

async function generateUniqueCode(): Promise<string> {
  let code = generateRoomCode();
  let tries = 0;
  while (tries < 10) {
    const [existing] = await db
      .select()
      .from(roomsTable)
      .where(eq(roomsTable.code, code));
    if (!existing) return code;
    code = generateRoomCode();
    tries++;
  }
  throw new Error("Could not generate unique room code");
}

router.post("/rooms", async (req, res): Promise<void> => {
  const parsed = CreateRoomBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { hostName, roundDuration, maxRounds, categories } = parsed.data;

  const DEFAULT_CATS = ["شخص", "حيوان", "نبات", "جماد", "بلاد"];
  const finalCategories =
    categories && categories.length >= 1 ? categories : DEFAULT_CATS;

  try {
    const code = await generateUniqueCode();

    const [room] = await db
      .insert(roomsTable)
      .values({
        code,
        hostName,
        roundDuration,
        winScore: 99999,
        maxRounds,
        categories: finalCategories,
        status: "waiting",
        currentRound: 0,
      })
      .returning();

    const [player] = await db
      .insert(playersTable)
      .values({
        roomId: room.id,
        name: hostName,
        isHost: true,
      })
      .returning();

    res.status(201).json({
      ...room,
      players: [player],
    });
  } catch (err) {
    req.log.error({ err }, "Error creating room");
    res.status(500).json({ error: "Failed to create room" });
  }
});

router.get("/rooms/:code", async (req, res): Promise<void> => {
  const params = GetRoomParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, params.data.code));

  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  res.json({ ...room, players });
});

router.post("/rooms/:code/join", async (req, res): Promise<void> => {
  const params = JoinRoomParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = JoinRoomBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { playerName } = parsed.data;

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, params.data.code));

  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  const nameTaken = players.some(
    (p) => p.name.toLowerCase() === playerName.toLowerCase()
  );

  if (nameTaken) {
    // Check if they're reconnecting (already in the room)
    const existing = players.find(
      (p) => p.name.toLowerCase() === playerName.toLowerCase()
    );
    if (existing) {
      // Allow reconnect
      res.json({ ...room, players });
      return;
    }
    res.status(400).json({ error: "اسم اللاعب مستخدم بالفعل في هذه الغرفة" });
    return;
  }

  const [player] = await db
    .insert(playersTable)
    .values({
      roomId: room.id,
      name: playerName,
      isHost: false,
    })
    .returning();

  const allPlayers = [...players, player];
  res.json({ ...room, players: allPlayers });
});

router.get("/rooms/:code/players", async (req, res): Promise<void> => {
  const params = ListPlayersParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, params.data.code));

  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  res.json(players);
});

router.get("/rooms/:code/leaderboard", async (req, res): Promise<void> => {
  const params = GetLeaderboardParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, params.data.code));

  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id))
    .orderBy(desc(playersTable.totalScore));

  const leaderboard = players.map((p, i) => ({
    rank: i + 1,
    playerName: p.name,
    totalScore: p.totalScore,
    correctAnswers: p.correctAnswers,
    uniqueAnswers: p.uniqueAnswers,
  }));

  res.json(leaderboard);
});

router.get("/rooms/:code/game", async (req, res): Promise<void> => {
  const params = GetGameStateParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, params.data.code));

  if (!room) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  res.json({
    roomCode: room.code,
    status: room.status,
    currentRound: room.currentRound,
    currentLetter: room.currentLetter,
    roundDuration: room.roundDuration,
    winScore: room.winScore,
    maxRounds: room.maxRounds,
    roundStartedAt: room.roundStartedAt?.toISOString() ?? null,
    players,
    winner: room.winner,
  });
});

router.get("/profile", async (req, res): Promise<void> => {
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";
  try {
    const [profile] = await db
      .select()
      .from(globalPlayersTable)
      .where(eq(globalPlayersTable.ip, ip));

    if (!profile) {
      res.json({ name: "", gamesPlayed: 0, wins: 0, totalScore: 0, correctAnswers: 0, uniqueAnswers: 0 });
      return;
    }
    res.json({
      name: profile.name,
      gamesPlayed: profile.gamesPlayed,
      wins: profile.wins,
      totalScore: profile.totalScore,
      correctAnswers: profile.correctAnswers,
      uniqueAnswers: profile.uniqueAnswers,
    });
  } catch (err) {
    req.log.error({ err }, "Error fetching profile");
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});

router.post("/profile", async (req, res): Promise<void> => {
  const parsed = UpsertProfileBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || "unknown";
  const { name } = parsed.data;
  try {
    const [profile] = await db
      .insert(globalPlayersTable)
      .values({ ip, name })
      .onConflictDoUpdate({
        target: globalPlayersTable.ip,
        set: { name, updatedAt: new Date() },
      })
      .returning();
    res.json({
      name: profile.name,
      gamesPlayed: profile.gamesPlayed,
      wins: profile.wins,
      totalScore: profile.totalScore,
      correctAnswers: profile.correctAnswers,
      uniqueAnswers: profile.uniqueAnswers,
    });
  } catch (err) {
    req.log.error({ err }, "Error upserting profile");
    res.status(500).json({ error: "Failed to save profile" });
  }
});

router.get("/global-leaderboard", async (req, res): Promise<void> => {
  try {
    const players = await db
      .select()
      .from(globalPlayersTable)
      .where(sql`${globalPlayersTable.gamesPlayed} > 0`)
      .orderBy(desc(globalPlayersTable.totalScore))
      .limit(50);

    res.json(
      players.map((p) => ({
        name: p.name,
        gamesPlayed: p.gamesPlayed,
        wins: p.wins,
        totalScore: p.totalScore,
        correctAnswers: p.correctAnswers,
        uniqueAnswers: p.uniqueAnswers,
      }))
    );
  } catch (err) {
    req.log.error({ err }, "Error fetching global leaderboard");
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

export default router;
