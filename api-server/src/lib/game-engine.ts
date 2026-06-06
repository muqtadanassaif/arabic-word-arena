import { Server, Socket } from "socket.io";
import { db } from "@workspace/db";
import {
  roomsTable,
  playersTable,
  roundAnswersTable,
  globalPlayersTable,
} from "@workspace/db";
import { eq, and, sql } from "drizzle-orm";
import { logger } from "./logger";

const ARABIC_LETTERS = [
  "أ", "ب", "ت", "ث", "ج", "ح", "خ", "د", "ذ", "ر",
  "ز", "س", "ش", "ص", "ض", "ط", "ظ", "ع", "غ", "ف",
  "ق", "ك", "ل", "م", "ن", "ه", "و", "ي",
];

const DEFAULT_CATEGORIES = ["شخص", "حيوان", "نبات", "جماد", "بلاد"];

// Track which players have pressed "end round" per room
const endRoundVotes: Map<string, Set<string>> = new Map();
// Track player IPs per room: roomCode → playerName → ip
const roomPlayerIps: Map<string, Map<string, string>> = new Map();
// Track round timers
const roundTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Cache round answers so late-joining sockets (Review page) can receive them
const roundAnswersCache: Map<string, Record<string, Record<string, string>>> = new Map();
// Track used letters per room (resets every 10 rounds)
const usedLetters: Map<string, Set<string>> = new Map();

function pickLetter(code: string, round: number): string {
  // Reset pool at the start of each 10-round window (rounds 1, 11, 21, …)
  if ((round - 1) % 10 === 0) {
    usedLetters.set(code, new Set());
  }
  const used = usedLetters.get(code) ?? new Set<string>();
  const remaining = ARABIC_LETTERS.filter((l) => !used.has(l));
  // Safety fallback: if somehow all letters exhausted, reset
  const pool = remaining.length > 0 ? remaining : ARABIC_LETTERS;
  const letter = pool[Math.floor(Math.random() * pool.length)];
  used.add(letter);
  usedLetters.set(code, used);
  return letter;
}

async function getRoomWithPlayers(code: string) {
  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.code, code));
  if (!room) return null;

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  return { ...room, players };
}

async function startRound(io: Server, code: string) {
  const room = await getRoomWithPlayers(code);
  if (!room) return;

  const newRound = room.currentRound + 1;
  const letter = pickLetter(code, newRound);
  const now = new Date();

  await db
    .update(roomsTable)
    .set({
      status: "playing",
      currentLetter: letter,
      currentRound: newRound,
      roundStartedAt: now,
    })
    .where(eq(roomsTable.code, code));

  // Reset round scores
  await db
    .update(playersTable)
    .set({ roundScore: 0 })
    .where(eq(playersTable.roomId, room.id));

  // Reset end round votes and answer cache for this room
  endRoundVotes.set(code, new Set());
  roundAnswersCache.delete(code);

  // Fire countdown for all clients (3 seconds) before revealing the round
  io.to(code).emit("countdown_started", { seconds: 3 });
  await new Promise<void>((resolve) => setTimeout(resolve, 3000));

  const updatedPlayers = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  // Emit room_updated so Review page navigates away to Game page
  io.to(code).emit("room_updated", {
    players: updatedPlayers,
    status: "playing",
    currentRound: newRound,
    currentLetter: letter,
    roundDuration: room.roundDuration,
    winScore: room.winScore,
    maxRounds: room.maxRounds,
    winner: room.winner,
    roundStartedAt: now.toISOString(),
    categories: room.categories,
  });

  // Also emit round_started for the Game page
  io.to(code).emit("round_started", {
    letter,
    roundNumber: newRound,
    startedAt: now.toISOString(),
    duration: room.roundDuration,
  });

  // Set timer
  const existingTimer = roundTimers.get(code);
  if (existingTimer) clearTimeout(existingTimer);

  const timer = setTimeout(async () => {
    await endRound(io, code);
  }, room.roundDuration * 1000);

  roundTimers.set(code, timer);
}

async function endRound(io: Server, code: string) {
  const existingTimer = roundTimers.get(code);
  if (existingTimer) {
    clearTimeout(existingTimer);
    roundTimers.delete(code);
  }

  const room = await getRoomWithPlayers(code);
  if (!room || room.status !== "playing") return;

  await db
    .update(roomsTable)
    .set({ status: "reviewing" })
    .where(eq(roomsTable.code, code));

  // Get all answers for this round
  const answers = await db
    .select()
    .from(roundAnswersTable)
    .where(
      and(
        eq(roundAnswersTable.roomId, room.id),
        eq(roundAnswersTable.roundNumber, room.currentRound)
      )
    );

  // Group answers by player
  const answersByPlayer: Record<string, Record<string, string>> = {};
  for (const ans of answers) {
    if (!answersByPlayer[ans.playerName]) {
      answersByPlayer[ans.playerName] = {};
    }
    answersByPlayer[ans.playerName][ans.category] = ans.answer;
  }

  // Ensure every player appears (even those with no answers)
  for (const p of room.players) {
    if (!answersByPlayer[p.name]) {
      answersByPlayer[p.name] = {};
    }
  }

  // Cache the answers so late-joining Review sockets can receive them
  roundAnswersCache.set(code, answersByPlayer);

  // Notify all clients that the round ended (Game page navigates to Review)
  io.to(code).emit("round_ended", { answers: answersByPlayer, categories: room.categories });

  // Also emit room_updated so any page can react to status change
  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, room.id));

  io.to(code).emit("room_updated", {
    players,
    status: "reviewing",
    currentRound: room.currentRound,
    currentLetter: room.currentLetter,
    roundDuration: room.roundDuration,
    winScore: room.winScore,
    maxRounds: room.maxRounds,
    winner: room.winner,
    roundStartedAt: room.roundStartedAt?.toISOString() ?? null,
    categories: room.categories,
  });
}

async function updateGlobalStats(
  roomCode: string,
  players: Array<{ name: string; totalScore: number; correctAnswers: number; uniqueAnswers: number }>,
  winnerName: string | null
) {
  const ipMap = roomPlayerIps.get(roomCode);
  if (!ipMap) return;

  for (const player of players) {
    const ip = ipMap.get(player.name);
    if (!ip) continue;

    await db
      .insert(globalPlayersTable)
      .values({
        ip,
        name: player.name,
        gamesPlayed: 1,
        wins: player.name === winnerName ? 1 : 0,
        totalScore: player.totalScore,
        correctAnswers: player.correctAnswers,
        uniqueAnswers: player.uniqueAnswers,
      })
      .onConflictDoUpdate({
        target: globalPlayersTable.ip,
        set: {
          name: player.name,
          gamesPlayed: sql`${globalPlayersTable.gamesPlayed} + 1`,
          wins: sql`${globalPlayersTable.wins} + ${player.name === winnerName ? 1 : 0}`,
          totalScore: sql`${globalPlayersTable.totalScore} + ${player.totalScore}`,
          correctAnswers: sql`${globalPlayersTable.correctAnswers} + ${player.correctAnswers}`,
          uniqueAnswers: sql`${globalPlayersTable.uniqueAnswers} + ${player.uniqueAnswers}`,
          updatedAt: new Date(),
        },
      });
  }
}

async function previewScores(roomId: number, roomCode: string, roundNumber: number, io: Server) {
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.id, roomId));
  const categories = room?.categories ?? DEFAULT_CATEGORIES;

  const answers = await db
    .select()
    .from(roundAnswersTable)
    .where(
      and(
        eq(roundAnswersTable.roomId, roomId),
        eq(roundAnswersTable.roundNumber, roundNumber)
      )
    );

  const approvedByCategory: Record<string, string[]> = {};
  for (const cat of categories) {
    approvedByCategory[cat] = answers
      .filter((a) => a.category === cat && a.approved === true && a.answer.trim() !== "")
      .map((a) => a.answer.trim().toLowerCase());
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, roomId));

  const preview = players.map((player) => {
    let roundScore = 0;
    for (const cat of categories) {
      const playerAnswer = answers.find(
        (a) =>
          a.playerName === player.name &&
          a.category === cat &&
          a.approved === true &&
          a.answer.trim() !== ""
      );
      if (!playerAnswer) continue;
      const answerLower = playerAnswer.answer.trim().toLowerCase();
      const duplicates = approvedByCategory[cat].filter((a) => a === answerLower).length;
      roundScore += duplicates === 1 ? 10 : 5;
    }
    return { ...player, roundScore };
  });

  io.to(roomCode).emit("scores_updated", { players: preview });
}

async function calculateScores(roomId: number, roomCode: string, roundNumber: number, io: Server) {
  const [roomForCats] = await db.select().from(roomsTable).where(eq(roomsTable.id, roomId));
  const categories = roomForCats?.categories ?? DEFAULT_CATEGORIES;

  const answers = await db
    .select()
    .from(roundAnswersTable)
    .where(
      and(
        eq(roundAnswersTable.roomId, roomId),
        eq(roundAnswersTable.roundNumber, roundNumber)
      )
    );

  // For each category, find approved answers and check duplicates
  const approvedByCategory: Record<string, string[]> = {};
  for (const cat of categories) {
    const approved = answers
      .filter((a) => a.category === cat && a.approved === true && a.answer.trim() !== "")
      .map((a) => a.answer.trim().toLowerCase());
    approvedByCategory[cat] = approved;
  }

  const players = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, roomId));

  for (const player of players) {
    let roundScore = 0;
    let correctCount = 0;
    let uniqueCount = 0;

    for (const cat of categories) {
      const playerAnswer = answers.find(
        (a) =>
          a.playerName === player.name &&
          a.category === cat &&
          a.approved === true &&
          a.answer.trim() !== ""
      );

      if (!playerAnswer) continue;

      const allApproved = approvedByCategory[cat];
      const answerLower = playerAnswer.answer.trim().toLowerCase();
      const duplicates = allApproved.filter((a) => a === answerLower).length;

      correctCount++;
      if (duplicates === 1) {
        roundScore += 10;
        uniqueCount++;
      } else {
        roundScore += 5;
      }
    }

    await db
      .update(playersTable)
      .set({
        roundScore,
        totalScore: player.totalScore + roundScore,
        correctAnswers: player.correctAnswers + correctCount,
        uniqueAnswers: player.uniqueAnswers + uniqueCount,
      })
      .where(eq(playersTable.id, player.id));
  }

  const updatedPlayers = await db
    .select()
    .from(playersTable)
    .where(eq(playersTable.roomId, roomId));

  io.to(roomCode).emit("scores_updated", { players: updatedPlayers });

  const [room] = await db
    .select()
    .from(roomsTable)
    .where(eq(roomsTable.id, roomId));

  const roundsExhausted =
    room.maxRounds !== null && room.currentRound >= room.maxRounds;

  if (roundsExhausted) {
    const topPlayer = [...updatedPlayers].sort(
      (a, b) => b.totalScore - a.totalScore
    )[0];

    await db
      .update(roomsTable)
      .set({ status: "finished", winner: topPlayer.name })
      .where(eq(roomsTable.id, roomId));

    const leaderboard = [...updatedPlayers]
      .sort((a, b) => b.totalScore - a.totalScore)
      .map((p, i) => ({
        rank: i + 1,
        playerName: p.name,
        totalScore: p.totalScore,
        correctAnswers: p.correctAnswers,
        uniqueAnswers: p.uniqueAnswers,
      }));

    io.to(roomCode).emit("game_ended", {
      winner: topPlayer.name,
      leaderboard,
    });

    await updateGlobalStats(roomCode, updatedPlayers, topPlayer.name);

    return { ended: true, players: updatedPlayers };
  }

  return { ended: false, players: updatedPlayers };
}

export function registerSocketHandlers(io: Server) {
  io.on("connection", (socket: Socket) => {
    logger.info({ socketId: socket.id }, "Socket connected");

    socket.on(
      "join_room",
      async ({ roomCode, playerName }: { roomCode: string; playerName: string }) => {
        try {
          const room = await getRoomWithPlayers(roomCode);
          if (!room) {
            socket.emit("error", { message: "الغرفة غير موجودة" });
            return;
          }

          socket.join(roomCode);

          // Track player IP for global stats
          const rawIp =
            (socket.handshake.headers["x-forwarded-for"] as string)
              ?.split(",")[0]
              ?.trim() || socket.handshake.address;
          if (!roomPlayerIps.has(roomCode)) roomPlayerIps.set(roomCode, new Map());
          roomPlayerIps.get(roomCode)!.set(playerName, rawIp);

          // Update socket ID for player
          await db
            .update(playersTable)
            .set({ socketId: socket.id, isConnected: true })
            .where(
              and(
                eq(playersTable.roomId, room.id),
                eq(playersTable.name, playerName)
              )
            );

          const players = await db
            .select()
            .from(playersTable)
            .where(eq(playersTable.roomId, room.id));

          const player = players.find((p) => p.name === playerName);
          socket.to(roomCode).emit("player_joined", { player, players });

          // Send current state to the (re)connecting player — include roundStartedAt
          socket.emit("room_updated", {
            players,
            status: room.status,
            currentRound: room.currentRound,
            currentLetter: room.currentLetter,
            roundDuration: room.roundDuration,
            winScore: room.winScore,
            maxRounds: room.maxRounds,
            winner: room.winner,
            roundStartedAt: room.roundStartedAt?.toISOString() ?? null,
            categories: room.categories,
          });

          // If playing: resend round_started so timer can start
          if (room.status === "playing" && room.currentLetter && room.roundStartedAt) {
            socket.emit("round_started", {
              letter: room.currentLetter,
              roundNumber: room.currentRound,
              startedAt: room.roundStartedAt.toISOString(),
              duration: room.roundDuration,
            });
          }

          // If reviewing: resend round_ended with cached answers so Review page populates
          if (room.status === "reviewing") {
            const cached = roundAnswersCache.get(roomCode);
            if (cached) {
              socket.emit("round_ended", { answers: cached, categories: room.categories });
            } else {
              // Fallback: load from DB
              const dbAnswers = await db
                .select()
                .from(roundAnswersTable)
                .where(
                  and(
                    eq(roundAnswersTable.roomId, room.id),
                    eq(roundAnswersTable.roundNumber, room.currentRound)
                  )
                );

              const answersByPlayer: Record<string, Record<string, string>> = {};
              for (const p of players) answersByPlayer[p.name] = {};
              for (const ans of dbAnswers) {
                if (!answersByPlayer[ans.playerName]) answersByPlayer[ans.playerName] = {};
                answersByPlayer[ans.playerName][ans.category] = ans.answer;
              }
              roundAnswersCache.set(roomCode, answersByPlayer);
              socket.emit("round_ended", { answers: answersByPlayer, categories: room.categories });
            }
          }
        } catch (err) {
          logger.error({ err }, "Error in join_room");
          socket.emit("error", { message: "خطأ في الانضمام للغرفة" });
        }
      }
    );

    socket.on("start_game", async ({ roomCode }: { roomCode: string }) => {
      try {
        const room = await getRoomWithPlayers(roomCode);
        if (!room) return;
        if (room.status !== "waiting") return;

        await startRound(io, roomCode);
      } catch (err) {
        logger.error({ err }, "Error in start_game");
      }
    });

    socket.on(
      "save_answers",
      async ({
        roomCode,
        playerName,
        answers,
      }: {
        roomCode: string;
        playerName: string;
        answers: Record<string, string>;
      }) => {
        try {
          const [room] = await db
            .select()
            .from(roomsTable)
            .where(eq(roomsTable.code, roomCode));
          if (!room || room.status !== "playing") return;

          const [player] = await db
            .select()
            .from(playersTable)
            .where(
              and(
                eq(playersTable.roomId, room.id),
                eq(playersTable.name, playerName)
              )
            );
          if (!player) return;

          for (const [category, answer] of Object.entries(answers)) {
            const existing = await db
              .select()
              .from(roundAnswersTable)
              .where(
                and(
                  eq(roundAnswersTable.roomId, room.id),
                  eq(roundAnswersTable.playerId, player.id),
                  eq(roundAnswersTable.roundNumber, room.currentRound),
                  eq(roundAnswersTable.category, category)
                )
              );

            if (existing.length > 0) {
              await db
                .update(roundAnswersTable)
                .set({ answer: answer ?? "" })
                .where(eq(roundAnswersTable.id, existing[0].id));
            } else {
              await db.insert(roundAnswersTable).values({
                roomId: room.id,
                playerId: player.id,
                playerName: player.name,
                roundNumber: room.currentRound,
                category,
                answer: answer ?? "",
              });
            }
          }
        } catch (err) {
          logger.error({ err }, "Error in save_answers");
        }
      }
    );

    socket.on(
      "end_round",
      async ({
        roomCode,
        playerName,
      }: {
        roomCode: string;
        playerName: string;
      }) => {
        try {
          const room = await getRoomWithPlayers(roomCode);
          if (!room || room.status !== "playing") return;

          if (!endRoundVotes.has(roomCode)) {
            endRoundVotes.set(roomCode, new Set());
          }
          const votes = endRoundVotes.get(roomCode)!;
          votes.add(playerName);

          const connectedPlayers = room.players.filter((p) => p.isConnected);
          if (votes.size >= connectedPlayers.length) {
            await endRound(io, roomCode);
          }
        } catch (err) {
          logger.error({ err }, "Error in end_round");
        }
      }
    );

    socket.on(
      "approve_answer",
      async ({
        roomCode,
        targetPlayer,
        category,
        approved,
      }: {
        roomCode: string;
        targetPlayer: string;
        category: string;
        approved: boolean;
      }) => {
        try {
          const [room] = await db
            .select()
            .from(roomsTable)
            .where(eq(roomsTable.code, roomCode));
          if (!room || room.status !== "reviewing") return;

          const [player] = await db
            .select()
            .from(playersTable)
            .where(
              and(
                eq(playersTable.roomId, room.id),
                eq(playersTable.name, targetPlayer)
              )
            );
          if (!player) return;

          await db
            .update(roundAnswersTable)
            .set({ approved })
            .where(
              and(
                eq(roundAnswersTable.roomId, room.id),
                eq(roundAnswersTable.playerName, targetPlayer),
                eq(roundAnswersTable.category, category),
                eq(roundAnswersTable.roundNumber, room.currentRound)
              )
            );

          io.to(roomCode).emit("answer_reviewed", {
            targetPlayer,
            category,
            approved,
          });

          // Emit live score preview (recalculates duplicates in real-time)
          await previewScores(room.id, roomCode, room.currentRound, io);
        } catch (err) {
          logger.error({ err }, "Error in approve_answer");
        }
      }
    );

    socket.on("next_round", async ({ roomCode }: { roomCode: string }) => {
      try {
        const [room] = await db
          .select()
          .from(roomsTable)
          .where(eq(roomsTable.code, roomCode));
        if (!room || room.status !== "reviewing") return;

        // Calculate scores — this may emit game_ended if win condition met
        const result = await calculateScores(room.id, roomCode, room.currentRound, io);

        // If game ended, stop here
        if (result.ended) return;

        // Start the next round (emits room_updated + round_started)
        await startRound(io, roomCode);
      } catch (err) {
        logger.error({ err }, "Error in next_round");
      }
    });

    socket.on("restart_game", async ({ roomCode }: { roomCode: string }) => {
      try {
        const [room] = await db
          .select()
          .from(roomsTable)
          .where(eq(roomsTable.code, roomCode));
        if (!room) return;

        // Reset room to waiting state
        await db
          .update(roomsTable)
          .set({
            status: "waiting",
            currentRound: 0,
            currentLetter: null,
            roundStartedAt: null,
            winner: null,
          })
          .where(eq(roomsTable.code, roomCode));

        // Reset all player scores
        await db
          .update(playersTable)
          .set({
            totalScore: 0,
            roundScore: 0,
            correctAnswers: 0,
            uniqueAnswers: 0,
          })
          .where(eq(playersTable.roomId, room.id));

        // Clear caches for this room
        roundAnswersCache.delete(roomCode);
        endRoundVotes.delete(roomCode);
        usedLetters.delete(roomCode);
        roomPlayerIps.delete(roomCode);
        const t = roundTimers.get(roomCode);
        if (t) { clearTimeout(t); roundTimers.delete(roomCode); }

        const players = await db
          .select()
          .from(playersTable)
          .where(eq(playersTable.roomId, room.id));

        io.to(roomCode).emit("game_restarted", { players });
      } catch (err) {
        logger.error({ err }, "Error in restart_game");
      }
    });

    socket.on("end_game", async ({ roomCode }: { roomCode: string }) => {
      try {
        const [room] = await db
          .select()
          .from(roomsTable)
          .where(eq(roomsTable.code, roomCode));
        if (!room) return;

        const players = await db
          .select()
          .from(playersTable)
          .where(eq(playersTable.roomId, room.id));

        const topPlayer = [...players].sort((a, b) => b.totalScore - a.totalScore)[0];

        await db
          .update(roomsTable)
          .set({ status: "finished", winner: topPlayer?.name ?? null })
          .where(eq(roomsTable.code, roomCode));

        const leaderboard = [...players]
          .sort((a, b) => b.totalScore - a.totalScore)
          .map((p, i) => ({
            rank: i + 1,
            playerName: p.name,
            totalScore: p.totalScore,
            correctAnswers: p.correctAnswers,
            uniqueAnswers: p.uniqueAnswers,
          }));

        io.to(roomCode).emit("game_ended", {
          winner: topPlayer?.name ?? null,
          leaderboard,
        });

        if (topPlayer) await updateGlobalStats(roomCode, players, topPlayer.name);
      } catch (err) {
        logger.error({ err }, "Error in end_game");
      }
    });

    socket.on("disconnect", async () => {
      logger.info({ socketId: socket.id }, "Socket disconnected");
      try {
        const [player] = await db
          .select()
          .from(playersTable)
          .where(eq(playersTable.socketId, socket.id));

        if (player) {
          await db
            .update(playersTable)
            .set({ isConnected: false })
            .where(eq(playersTable.id, player.id));

          const [room] = await db
            .select()
            .from(roomsTable)
            .where(eq(roomsTable.id, player.roomId));

          if (room) {
            const players = await db
              .select()
              .from(playersTable)
              .where(eq(playersTable.roomId, room.id));

            socket.to(room.code).emit("player_left", {
              playerName: player.name,
              players,
            });

            // If player presses "end_round" and now all connected players voted, trigger end
            if (room.status === "playing") {
              const votes = endRoundVotes.get(room.code) ?? new Set();
              const stillConnected = players.filter((p) => p.isConnected && p.id !== player.id);
              if (stillConnected.length > 0 && votes.size >= stillConnected.length) {
                await endRound(io, room.code);
              }
            }
          }
        }
      } catch (err) {
        logger.error({ err }, "Error in disconnect handler");
      }
    });
  });
}
