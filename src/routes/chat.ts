import { Router, Request, Response } from "express";
import { requireAuth } from "../middlewares/auth";
import { subscriptionErrorResponse } from "../lib/subscriptionErrors";
import {
  ChatError,
  completeMultiTest,
  createMultiTest,
  getChatRoom,
  getMultiTest,
  getShareSetting,
  joinMultiTest,
  leaveMultiTest,
  listChatRooms,
  listMessages,
  listSharedQuestions,
  openChatRoom,
  postMessage,
  saveMultiTestAnswer,
  setShareSetting,
  startMultiTest,
  type RoomScope,
} from "../services/chatService";

const router = Router();

function sendError(res: Response, err: unknown) {
  const subscription = subscriptionErrorResponse(res, err);
  if (subscription) return subscription;
  if (err instanceof ChatError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error("Chat error:", err);
  return res.status(500).json({
    error: err instanceof Error ? err.message : "Chat request failed",
  });
}

router.get("/rooms", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await listChatRooms(req.user!.id));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms", requireAuth, async (req: Request, res: Response) => {
  try {
    const scope = req.body?.scope as RoomScope;
    const scopeKey = String(req.body?.scopeKey ?? "");
    if (scope !== "title" && scope !== "domain") {
      return res.status(400).json({ error: "Choose a title or domain room" });
    }
    if (!scopeKey.trim()) {
      return res.status(400).json({ error: "Room key is required" });
    }
    res.json(await openChatRoom(req.user!.id, scope, scopeKey));
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/rooms/:roomId", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await getChatRoom(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/rooms/:roomId/messages", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await listMessages(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/messages", requireAuth, async (req: Request, res: Response) => {
  try {
    const message = await postMessage(
      req.user!.id,
      String(req.params.roomId),
      String(req.body?.body ?? "")
    );
    res.status(201).json(message);
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/rooms/:roomId/share", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await getShareSetting(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.put("/rooms/:roomId/share", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(
      await setShareSetting(
        req.user!.id,
        String(req.params.roomId),
        Boolean(req.body?.shareQuestions)
      )
    );
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/rooms/:roomId/shared-questions", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await listSharedQuestions(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.get("/rooms/:roomId/multi-test", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await getMultiTest(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/multi-test", requireAuth, async (req: Request, res: Response) => {
  try {
    const view = await createMultiTest(
      req.user!.id,
      String(req.params.roomId),
      Number(req.body?.durationMinutes),
      Number(req.body?.questionCount)
    );
    res.status(201).json(view);
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/multi-test/join", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await joinMultiTest(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/multi-test/start", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await startMultiTest(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/multi-test/leave", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await leaveMultiTest(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.post("/rooms/:roomId/multi-test/finish", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await completeMultiTest(req.user!.id, String(req.params.roomId)));
  } catch (err) {
    sendError(res, err);
  }
});

router.put("/rooms/:roomId/multi-test/answers", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(
      await saveMultiTestAnswer(
        req.user!.id,
        String(req.params.roomId),
        String(req.body?.questionId ?? ""),
        req.body?.answer
      )
    );
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
