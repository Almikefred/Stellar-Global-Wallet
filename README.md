# Stellar Global Wallet

Monorepo containing the wallet app, backend API, contracts, and SDK.

## Getting started

```bash
git clone https://github.com/Genghis-codes/Stellar-Global-Wallet.git
cd Stellar-Global-Wallet/backend
cp .env.example .env          # testnet defaults + a live demo contract ID
npm install
npm run dev                   # API on http://localhost:4000
npm test                      # Jest suite
npm run type-check
# contracts
cd ../contract && cargo test --workspace
```

The `.env.example` points at a real testnet contract with a demo user, so read endpoints work without deploying anything.

## CI and nightly smoke tests

- `.github/workflows/sdk-smoke-nightly.yml` runs the SDK smoke tests every night.
- On failure, the workflow opens or updates a tracking issue (label `nightly-failure`) and posts a Slack notification to the maintainers channel.
- To enable Slack alerts, configure the `SLACK_WEBHOOK_URL` repository secret. Without it, the issue is still opened/updated so failures remain visible.
