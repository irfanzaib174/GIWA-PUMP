# GIWA PUMP

GIWA PUMP is a separate testnet launchpad frontend for GIWA Sepolia (chain ID 91342), using the exact Ammora SDK version `@ammora-protocol/sdk@0.4.4`.

## Install and run

Use Node.js 22 or 24 (Node 24 is recommended by Ammora's current launchpad guide).

```bash
npm install
npm run dev
```

Build and preview:

```bash
npm run build
npm run preview
```

## Included

- Responsive GIWA PUMP interface, live launch discovery and live launchpad leaderboard via Ammora Data API.
- Token logo selection/preview and downloadable metadata JSON template; permanent image/metadata hosting must be configured separately.
- Rabby / MetaMask connect, disconnect, account-change handling and GIWA Sepolia chain switching.
- Reads and verifies an enabled immutable V4 Config at a chain snapshot.
- Token launch transaction preparation, simulation, gas estimate, explicit confirmation, receipt parsing and Config identity reconciliation.
- Bonding-curve buy/sell quote preparation with curve/factory/fee-policy authentication, terminal-dust checks, minimum output and approval preview.
- SDK-prepared trade execution with wallet approval/signing and receipt-block output reconciliation.
- Separate Graduation preview, simulation, confirmation, migration receipt parsing and canonical-pool verification.
- Owner-fee preference display (1.5%); the actual fee schedule is always taken from the selected immutable Config. No unsupported fee is silently substituted.

## Important fee and Config boundary

Ammora launch Configs are immutable and contain the launch economics, recipients, fee schedule and graduation policy. This frontend asks the user to select an existing enabled Config and displays its actual on-chain settings. The 1.5% owner-fee preference is not forced into an immutable Config. If it is not supported by the selected Config/deployment policy, the operator must choose a verified supported preset or another Config explicitly.

## Safety

- No seed phrase or private key is requested or stored.
- All writes require an explicit user click and connected-wallet confirmation.
- Launch and migration transactions are simulated before confirmation.
- Curve trades are quoted at a snapshot and prepared through `PreparedExactInputSwap`; terminal-dust and unsafe partial fills are blocked.
- Testnet only. Do not use real funds. SDK releases are beta software; review the current Ammora deployment and security status before use.

## Official references

- https://docs.ammora.org/guides/launchpad
- https://docs.ammora.org/guides/sdk-quickstart
- https://www.npmjs.com/package/@ammora-protocol/sdk
- https://ammora-giwa-sepolia-data.fly.dev

## Deployment and important operator checks

- The app intentionally requires an existing enabled Config ID. Config registration UI is not included because fee recipients, quote asset, supply, curve economics and graduation policy must be explicitly chosen and reviewed by the operator.
- Token logo selection is a local preview only. The generated metadata template contains an IPFS image placeholder; upload the image and JSON to a permanent public storage provider before pasting the final metadata URI.
- Config #6 is blocked in the UI because Ammora's current launchpad guidance explicitly warns against using it for new launches. Do not replace it with another ID by guesswork; inspect the full Config and graduation reserves first.
- The 1.5% value is a preference only. A launch inherits the selected immutable Config's actual owner/fee policy. This frontend does not mutate Config economics or promise a 1.5% fee if the Config does not support it.
- Wallet switching also offers to add GIWA Sepolia when the wallet reports that the chain is unknown. Explorer URL is `https://sepolia.giwa.io`.

## Verification status

GitHub Actions production build and GitHub Pages deployment passed for commit `b0ac2af` on 2026-12-29. The subsequent logo-preview change is pending its own build/deploy verification. A successful frontend build is not proof of a successful on-chain launch. Start with read-only Config/deployment checks and use testnet funds only.
