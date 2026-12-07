import { handle } from "../backend/server.mjs";

export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  return handle(req, res);
}
