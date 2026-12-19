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

<!-- handsoff-issue-426 -->
- #426: Route tests for `routes/assets.ts`

<!-- handsoff-issue-432 -->
- #432: Route tests for `routes/price.ts`

<!-- handsoff-issue-434 -->
- #434: Route tests for `routes/transactions.ts`

<!-- handsoff-issue-436 -->
- #436: Wallet routes: split `routes/wallet.ts` by concern
