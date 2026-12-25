# Guarded Bybit MCP server v0.1.0

## Goal

Expose Bybit v5 market data, account reads and guarded orders through MCP using the official `bybit-api` RestClientV5 on Node.js 20+. Support JSON-RPC over stdio and Streamable HTTP.

## Decisions

- Use the SDK for every exchange call, with its signing, routing and referral defaults. Allow an explicit base URL for fixtures and custom endpoints.
- Validate strict tool inputs. Use decimal arithmetic for venue increments, order valuation and book walks. Respect spot, linear and inverse units.
- Preview writes by default. Require both live switches and credentials to submit. Enforce bounded USD exposure and count open orders before live placement. Serialize writes within the process. Let cancellations and reduce-only exits through the open-order cap.
- Default HTTP to loopback with optional bearer authentication. Keep logs off protocol stdout and release resources on shutdown.

## Acceptance criteria

- Both transports expose all fifteen annotated tools, return actionable errors and support reads, previews and gated writes.
- Loopback tests exercise actual SDK wire requests, signatures and the unmodified SDK referral header. Verify caps, rounding, authentication and shutdown.
- GitHub and tarball installations expose an executable CLI. Include client configuration, tool reference, opt-in keyless workflow and package verification commands.

## Test plan

Run strict typechecking, build and Vitest. Spawn the built CLI on both transports against a loopback v5 fixture. Exercise the keyless workflow on the fixture and verify a packed installation in a temporary directory. Keep production exchange endpoints out of development and verification runs.

## Implementation details

- Scope cancel-all to one category and symbol. Count open orders across spot, inverse and each linear settlement coin, following exchange cursors. Use the complete effective order when checking an amendment.
- Value spot market quantities in base coin, inverse quantities as USD contracts and other spot quotes through a USDT cross. Return a partial fill indicator for slippage and reject insufficient depth for market-order valuation.
- Compare referral headers to a direct SDK control order on the same fixture. The pinned SDK emits `x-referer`.
- Value marketable sell limits conservatively at the higher of the limit and best bid. Preserve the venue minimum-notional check at the submitted price.
- Pin the official SDK at 4.7.0. Its dependency ranges allow the same patched HTTP client in source, Git and tarball installs without relying on npm root-only overrides.
