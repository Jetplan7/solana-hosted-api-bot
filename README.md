# solana-hosted-api-operational (SOL → USDC)

Deploy as **Render Web Service**.

## Render Settings
- Build Command: `npm install`
- Start Command: `npm start`
- Env:
  - `SOLANA_RPC` = paid Solana RPC (recommended to avoid 429)
  - `JUPITER_TIMEOUT_MS` = 25000 (or higher if needed)

## Endpoints
- UI: `/`
- GET `/version`
- GET `/derive/:wallet`
- POST `/setup-tx`
- POST `/swap-tx`
