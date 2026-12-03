import express, { Application, NextFunction, Request, Response } from "express";
import cors from "cors";
import router from "./routes";
import { handlePaystackWebhook } from "./routes/subscription";
import { fileTooLargeBody, MAX_JSON_BODY_BYTES } from "./lib/uploadLimits";

const app: Application = express();

app.use(cors());

app.post(
  "/api/subscription/webhook",
  express.raw({ type: "application/json" }),
  handlePaystackWebhook
);

app.use(express.json({ limit: MAX_JSON_BODY_BYTES }));
app.use(express.urlencoded({ extended: true, limit: MAX_JSON_BODY_BYTES }));

app.use("/api/", router);
app.get("/", (_req, res) => {
  res.json({ message: "TypeScript backend running 🚀" });
});

app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json(fileTooLargeBody());
  }

  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
