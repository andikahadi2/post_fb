// Dimuat lewat `node --import` oleh test.js: mengganti fetch dengan respons palsu per skenario.
import { appendFileSync } from "node:fs";

const scenario = JSON.parse(process.env.MOCK_SCENARIO);
const calls = {};

// Panggilan AI dibedakan lewat isi prompt: penilaian ("scores"), 3 kandidat ("candidates"), atau 1 caption (legacy).
function aiRoute(body) {
  const prompt = JSON.parse(body).messages.at(-1).content;
  if (prompt.includes('"scores"')) return "ai:judge";
  if (prompt.includes('"candidates"')) return "ai:gen";
  return "ai";
}

function routeOf(url, body) {
  if (url.includes("news.google.com")) return "rss";
  if (url.includes("/chat/completions")) return aiRoute(body);
  if (url.includes("/download")) return "download";
  if (url.includes("/photos/random")) return `unsplash:${new URL(url).searchParams.get("query")}`;
  if (url.includes("/debug_token")) return "debug";
  if (url.includes("fields=access_token")) return "pagetoken";
  if (url.includes("/insights?")) return "insights";
  if (url.includes("fields=")) return "metrics";
  if (url.includes("graph.facebook.com")) return "fb";
  if (url.includes("api.telegram.org")) return "telegram";
  return "unknown";
}

globalThis.fetch = async (input, opts = {}) => {
  const url = String(input);
  const route = routeOf(url, opts.body);
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ route, url, body: opts.body ? String(opts.body) : null }) + "\n");

  let r = scenario[route] ?? (route.startsWith("unsplash:") ? scenario["unsplash:*"] : undefined);
  if (r === undefined) throw new Error(`mock: route belum didefinisikan: ${route}`);
  if (Array.isArray(r)) r = r[Math.min((calls[route] = (calls[route] ?? -1) + 1), r.length - 1)];

  if (r.throw) {
    const err = new TypeError("fetch failed");
    err.cause = { code: r.throw };
    throw err;
  }
  const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  return new Response(body, { status: r.status ?? 200 });
};
