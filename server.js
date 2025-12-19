import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";

import {
  Connection,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
  createSyncNativeInstruction,
  createCloseAccountInstruction,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT
} from "@solana/spl-token";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());

// Robust JSON parsing for PowerShell / proxies.
app.use(express.text({ type: "*/*", limit: "1mb" }));
app.use((req, _res, next) => {
  if (req.method === "POST" || req.method === "PUT") {
    if (typeof req.body === "string" && req.body.trim().length) {
      try { req.body = JSON.parse(req.body); } catch { /* keep string */ }
    }
  }
  next();
});

const VERSION = "1.6.8-fix26-operational";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function nowIso() { return new Date().toISOString(); }
function mustString(x, name) {
  if (typeof x !== "string" || !x.trim()) throw new Error(`${name} must be a string`);
  return x.trim();
}
function mustInt(x, name) {
  const n = Number(x);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) throw new Error(`${name} must be an integer >= 0`);
  return n;
}
function toPubkey(s, name) {
  try { return new PublicKey(mustString(s, name)); } catch { throw new Error(`invalid public key for ${name}`); }
}

function getRpcUrl() {
  return (process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com").trim();
}
function getConn() {
  return new Connection(getRpcUrl(), "confirmed");
}

// Rate limiter (per IP)
const RATE_LIMIT_RPM = Math.max(10, Number(process.env.RATE_LIMIT_RPM || 60));
const windowMs = 60_000;
const hits = new Map();
app.use((req, res, next) => {
  const ip = (req.headers["x-forwarded-for"]?.toString().split(",")[0] || req.socket.remoteAddress || "unknown").trim();
  const t = Date.now();
  const rec = hits.get(ip) || { t, c: 0 };
  if (t - rec.t > windowMs) { rec.t = t; rec.c = 0; }
  rec.c++;
  hits.set(ip, rec);
  if (rec.c > RATE_LIMIT_RPM) {
    return res.status(429).json({ ok: false, error: "rate limit exceeded", rpm: RATE_LIMIT_RPM });
  }
  next();
});

// Cached blockhash (reduce 429)
let cached = null; // {blockhash,lastValidBlockHeight,fetchedAt}
async function getCachedBlockhash(connection) {
  const ttlMs = 12_000;
  if (cached && (Date.now() - cached.fetchedAt) < ttlMs) return cached;

  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      const bh = await connection.getLatestBlockhash("confirmed");
      cached = { ...bh, fetchedAt: Date.now() };
      return cached;
    } catch (e) {
      lastErr = e;
      const wait = 400 * Math.pow(2, i);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw new Error("failed to get recent blockhash: " + String(lastErr));
}

// Fetch helper (timeouts + retries)
async function fetchJson(url, opts = {}) {
  const timeoutMs = Number(process.env.JUPITER_TIMEOUT_MS || 25000);
  const tries = opts.tries || 3;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    const controller = new AbortController();
    const to = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...opts,
        signal: controller.signal,
        headers: {
          "accept": "application/json",
          "user-agent": "solana-hosted-api-operational/1.0",
          ...(opts.headers || {})
        },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 220)}`);
      try { return JSON.parse(text); } catch { throw new Error("Invalid JSON from upstream: " + text.slice(0, 180)); }
    } catch (e) {
      lastErr = e;
      const wait = 500 * Math.pow(2, i);
      await new Promise(r => setTimeout(r, wait));
    } finally {
      clearTimeout(to);
    }
  }
  throw new Error("fetch failed: " + String(lastErr?.message || lastErr));
}

function b64FromTx(tx) {
  return Buffer.from(tx.serialize()).toString("base64");
}

app.get("/version", (_req, res) => res.json({ ok: true, version: VERSION, time: nowIso(), rpc: getRpcUrl() }));

app.get("/derive/:wallet", (req, res) => {
  try {
    const owner = toPubkey(req.params.wallet, "wallet");
    const usdcAta = getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), owner);
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, owner);
    res.json({ ok: true, owner: owner.toBase58(), usdcAta: usdcAta.toBase58(), wsolAta: wsolAta.toBase58() });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/setup-tx", async (req, res) => {
  const debug = { rawBody: typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}), parsedBody: req.body };
  try {
    const body = req.body || {};
    const owner = toPubkey(body.userPublicKey, "userPublicKey");
    const wrapLamports = mustInt(body.wrapLamports ?? 1_000_000, "wrapLamports");

    const connection = getConn();
    const { blockhash } = await getCachedBlockhash(connection);

    const usdcMint = new PublicKey(USDC_MINT);
    const usdcAta = getAssociatedTokenAddressSync(usdcMint, owner);
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, owner);

    const ixs = [];
    ixs.push(createAssociatedTokenAccountInstruction(owner, usdcAta, owner, usdcMint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));
    ixs.push(createAssociatedTokenAccountInstruction(owner, wsolAta, owner, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));

    if (wrapLamports > 0) {
      ixs.push(SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsolAta, lamports: wrapLamports }));
      ixs.push(createSyncNativeInstruction(wsolAta));
    }

    const msg = new TransactionMessage({
      payerKey: owner,
      recentBlockhash: blockhash,
      instructions: ixs
    }).compileToV0Message();

    const tx = new VersionedTransaction(msg);

    res.json({
      ok: true,
      version: VERSION,
      usdcAta: usdcAta.toBase58(),
      wsolAta: wsolAta.toBase58(),
      wrapLamports,
      tx: b64FromTx(tx),
      note: "Sign+send in Phantom. If ATA already exists, Phantom may show a sim warning; it’s OK."
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e), debug });
  }
});

app.post("/swap-tx", async (req, res) => {
  const debug = { rawBody: typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}), parsedBody: req.body };
  try {
    const body = req.body || {};
    const owner = toPubkey(body.userPublicKey, "userPublicKey");
    const amountInLamports = mustInt(body.amountInLamports, "amountInLamports");
    const slippageBps = mustInt(body.slippageBps ?? 30, "slippageBps");
    const closeWsol = !!body.closeWsol;

    const quoteUrl = new URL("https://quote-api.jup.ag/v6/quote");
    quoteUrl.searchParams.set("inputMint", WSOL_MINT);
    quoteUrl.searchParams.set("outputMint", USDC_MINT);
    quoteUrl.searchParams.set("amount", String(amountInLamports));
    quoteUrl.searchParams.set("slippageBps", String(slippageBps));
    quoteUrl.searchParams.set("onlyDirectRoutes", "false");

    const quote = await fetchJson(quoteUrl.toString(), { tries: 3 });
    const route = quote?.data?.[0];
    if (!route) throw new Error("Jupiter quote returned no routes");

    const swapResp = await fetchJson("https://quote-api.jup.ag/v6/swap", {
      method: "POST",
      tries: 3,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        quoteResponse: route,
        userPublicKey: owner.toBase58(),
        wrapAndUnwrapSol: false,
        dynamicComputeUnitLimit: true,
      })
    });

    const swapTxB64 = swapResp?.swapTransaction;
    if (!swapTxB64) throw new Error("Jupiter swap missing swapTransaction");

    if (!closeWsol) {
      return res.json({
        ok: true,
        version: VERSION,
        routeSummary: {
          inAmountLamports: amountInLamports,
          outAmountUsdc: Number(route.outAmount || 0) / 1e6,
          priceImpactPct: route.priceImpactPct,
          slippageBps
        },
        tx: swapTxB64,
        note: "Sign+send in Phantom (b64 versioned tx)."
      });
    }

    const connection = getConn();
    const { blockhash } = await getCachedBlockhash(connection);
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, owner);
    const closeIx = createCloseAccountInstruction(wsolAta, owner, owner);

    const closeMsg = new TransactionMessage({
      payerKey: owner,
      recentBlockhash: blockhash,
      instructions: [closeIx]
    }).compileToV0Message();

    const closeTx = new VersionedTransaction(closeMsg);

    return res.json({
      ok: true,
      version: VERSION,
      routeSummary: {
        inAmountLamports: amountInLamports,
        outAmountUsdc: Number(route.outAmount || 0) / 1e6,
        priceImpactPct: route.priceImpactPct,
        slippageBps
      },
      tx: swapTxB64,
      closeTx: b64FromTx(closeTx),
      note: "Send SWAP first, then send CLOSE as a separate tx."
    });

  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e), debug });
  }
});

app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

const port = process.env.PORT || 10000;
app.listen(port, "0.0.0.0", () => {
  console.log(`solana-hosted-api-operational listening on 0.0.0.0:${port}`);
  console.log(`RPC: ${getRpcUrl()}`);
  console.log(`RATE_LIMIT_RPM: ${RATE_LIMIT_RPM}`);
});
