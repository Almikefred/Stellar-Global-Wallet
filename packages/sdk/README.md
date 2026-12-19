# @stellar-global-wallet/sdk

## Bundle size budget

The SDK is checked against a bundle size budget in CI using [`size-limit`](https://github.com/ai/size-limit). The budget is defined in `packages/sdk/.size-limit.json` and enforced by the `packages` workflow (`.github/workflows/packages.yml`).

- **Budget:** the SDK entry bundle must stay within the configured limit.
- **CI gate:** exceeding the budget fails the `size` job in CI.
- **Local check:** run `npx size-limit` from `packages/sdk` to verify the current bundle size before opening a PR.

## Tree-shaking

The SDK is marked side-effect-free (`"sideEffects": false` in `packages/sdk/package.json`) so bundlers can drop unused exports. Import only the symbols you need:

```ts
import { createWallet } from '@stellar-global-wallet/sdk';
```

Avoid barrel imports that pull in the entire SDK when a narrower entry point is available.
