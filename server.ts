#!/usr/bin/env bun
/**
 * @agiterra/wallet-claude-code — CC plugin server.
 *
 * Stdio MCP server. Two surfaces:
 *
 *   1. Sign-decision tools (v0.2.0): wallet_approve / wallet_refuse /
 *      wallet_reject_with_error — JWT-signed publish of wallet.sign.response
 *      directed at the wallet-vault Wire integration.
 *
 *   2. Vault management tools (v0.3.0): wallet_list / wallet_use /
 *      wallet_grant / wallet_revoke / wallet_set_access_mode — read
 *      and (operator-only for grant/revoke/mode) edit the wallet
 *      directory stored in Wire's plugin_settings under the vault's
 *      namespace (default "wallet-vault"). Since v0.8.0 (ENG-3313)
 *      each wallet lives under its own `wallet:<lowercase-address>`
 *      key — concurrent writers touch distinct rows, so creates can't
 *      clobber each other. Reads merge the legacy whole-roster
 *      `wallets` blob (per-key wins) until every writer has migrated;
 *      writes are per-key only. wallet_use publishes a tab-claim so
 *      subsequent sign requests originating in that browser tab route
 *      to the calling agent.
 *
 * Identity: this MCP server runs as the current Claude Code agent
 * (AGENT_ID + AGENT_PRIVATE_KEY + WIRE_URL from env, set by
 * ~/.wire/cc-launch.sh). Operator-gated tools additionally require
 * WIRE_DASHBOARD_TOKEN in env.
 *
 * Deferred to v0.3.x: wallet_create / wallet_rename — these need a
 * round-trip channel handler in the extension that publishes back the
 * new wallet's address. The MCP server doesn't own its own SSE
 * subscription yet, so the tool can't easily await the response.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  WALLET_SIGN_RESPONSE,
  WALLET_VAULT_TAB_CLAIM,
  WALLET_VAULT_TAB_RELEASE,
  WALLET_VAULT_CREATE_REQUEST,
  mergeWalletDirectory,
  walletSettingKey,
  tabClaimSettingKey,
} from "@agiterra/wallet-tools";
import type {
  WalletAccessMode,
  WalletDirectory,
  WalletMeta,
  WalletTabClaimStatus,
} from "@agiterra/wallet-tools";
import { createAuthJwt, importKeyPair } from "@agiterra/wire-tools/crypto";

const WALLET_VAULT_DEST = "wallet-vault";
// The DISPENSE custodian is the headless wallet-vault-service. Since the 2026-09-02 cutover (AGI-86) it owns the canonical Wire id "wallet-vault"; "wallet-vault-plugin" was its temp id (
// j:1098-1100), NOT the browser extension ("wallet-vault"). 2026-09-02: dispense requests sent
// to the extension id were dropped as forward_no_peer with no reply. Override via env.
const WALLET_DISPENSE_DEST = process.env.WALLET_VAULT_SERVICE_ID?.trim() || "wallet-vault";
const WALLET_VAULT_NAMESPACE = "wallet-vault";

// ----- Env helpers -----

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} env var not set`);
  return v;
}

let cachedPrivateKey: CryptoKey | null = null;

async function getPrivateKey(): Promise<CryptoKey> {
  if (cachedPrivateKey) return cachedPrivateKey;
  const { privateKey } = await importKeyPair(requireEnv("AGENT_PRIVATE_KEY"));
  cachedPrivateKey = privateKey;
  return privateKey;
}

// The Wire this plugin talks to. WALLET_WIRE_URL, when set, wins over the
// session-wide WIRE_URL: it lets one agent reach a wallet-vault on another
// Wire (for example through a federation tunnel) while its own Wire, IPC and
// channel plugins keep WIRE_URL. Unset or empty, nothing changes.
function wireUrl(): string {
  const override = process.env.WALLET_WIRE_URL?.trim();
  return (override ? override : requireEnv("WIRE_URL")).replace(/\/$/, "");
}

function operatorToken(): string {
  const t = process.env.WIRE_DASHBOARD_TOKEN;
  if (!t) {
    throw new Error(
      "WIRE_DASHBOARD_TOKEN env var not set — this tool requires operator credentials. " +
      "Add WIRE_DASHBOARD_TOKEN to your shell environment to enable operator-gated wallet management tools.",
    );
  }
  return t;
}

// ----- Wire publish helpers -----

async function jwtHeaders(body: string): Promise<Record<string, string>> {
  const privateKey = await getPrivateKey();
  const token = await createAuthJwt(privateKey, requireEnv("AGENT_ID"), body);
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

// `dest` is the Wire id of the target wallet-vault EXTENSION instance. Defaults
// to the canonical "wallet-vault"; pass a non-default id to drive a specific
// instance (e.g. a browser-use launch registered as "wallet-vault-e2e"). This
// is what lets the wallet work across more than one live extension — the
// extension's Wire id is now configurable (wallet-extension wire-identity.ts),
// so the MCP can no longer assume a single "wallet-vault". For sign responses
// the caller passes the request's ENVELOPE source (the vault id that published
// the sign.request); for create/tab-claim it names the target instance.
async function publishDirected(topic: string, payload: unknown, dest: string = WALLET_VAULT_DEST): Promise<{ seq: number }> {
  const url = wireUrl();
  const body = JSON.stringify(payload);
  const endpoint = `${url}/webhooks/${dest}/${topic}`;

  // Retry transient failures (ngrok blips, brief 5xx, JWT body-hash mismatch
  // on clock skew). Total wait ≤ ~7s before giving up. Real auth errors
  // (401/403) and validation errors (4xx not 408/429) fail fast — they
  // won't get better with retry.
  let lastError = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) {
      const wait = 300 * Math.pow(2, attempt - 1); // 300, 600, 1200ms
      await new Promise((r) => setTimeout(r, wait));
    }
    try {
      // Re-sign on each attempt: JWT iat shifts forward, body_hash stays
      // identical, so a clock-skew retry actually has a chance to succeed.
      const headers = await jwtHeaders(body);
      const res = await fetch(endpoint, { method: "POST", headers, body });
      if (res.ok) return (await res.json()) as { seq: number };
      const text = await res.text().catch(() => "");
      lastError = `${res.status}: ${text.slice(0, 200)}`;
      const transient = res.status >= 500 || res.status === 408 || res.status === 429 || res.status === 404 /* ngrok endpoint-offline can show as 404 */;
      if (!transient) throw new Error(`Wire publish failed (${lastError})`);
    } catch (e) {
      // Network / DNS / fetch-throw — retry.
      lastError = (e as Error).message;
    }
  }
  throw new Error(`Wire publish failed after retries (${lastError})`);
}

// ----- plugin_settings read / write -----

// Read the whole vault namespace and merge both storage generations:
// legacy `wallets` blob first, per-key `wallet:<addr>` entries winning
// per address (see @agiterra/wallet-tools/directory for the convention).
async function readDirectory(vaultId: string = WALLET_VAULT_NAMESPACE): Promise<WalletDirectory> {
  const url = wireUrl();
  const res = await fetch(`${url}/plugin_settings/${vaultId}`);
  if (res.status === 404) return {};
  if (!res.ok) {
    throw new Error(`plugin_settings GET failed (${res.status}): ${await res.text().catch(() => "")}`);
  }
  const settings = (await res.json()) as Record<string, unknown>;
  return mergeWalletDirectory(settings);
}

// Upsert ONE wallet under its own key. Never writes the legacy blob —
// a whole-roster PUT is exactly the race that clobbered concurrent
// creates (ENG-3313). Editing a legacy-blob wallet through here
// migrates it: the per-key copy shadows the stale blob entry on read.
async function writeWalletAsOperator(address: string, meta: WalletMeta, vaultId: string = WALLET_VAULT_NAMESPACE): Promise<void> {
  const url = wireUrl();
  const token = operatorToken();
  const body = JSON.stringify({ value: meta });
  const res = await fetch(`${url}/plugin_settings/${vaultId}/${encodeURIComponent(walletSettingKey(address))}?token=${encodeURIComponent(token)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!res.ok) {
    throw new Error(`plugin_settings PUT failed (${res.status}): ${await res.text().catch(() => "")}`);
  }
}

// ----- Tab-claim ack polling (AGI-16 fail-loud binding) -----

// The extension writes every claim outcome (accepted | refused+reason) to
// plugin_settings under tab_claim:<tab_id>, and DELETEs it on release. The
// namespace GET is public, so polling needs no auth.
async function readTabClaimStatus(vaultId: string, tabId: string): Promise<WalletTabClaimStatus | null> {
  const url = wireUrl();
  const res = await fetch(`${url}/plugin_settings/${vaultId}`);
  if (!res.ok) {
    throw new Error(`plugin_settings GET failed (${res.status}): ${await res.text().catch(() => "")}`);
  }
  const all = (await res.json()) as Record<string, unknown>;
  return (all[tabClaimSettingKey(tabId)] as WalletTabClaimStatus | undefined) ?? null;
}

// ----- Access helpers -----

function callerAccessibleWallets(dir: WalletDirectory, callerAgentId: string): WalletDirectory {
  const out: WalletDirectory = {};
  for (const addr of Object.keys(dir)) {
    const meta = dir[addr]!;
    if (meta.access.mode === "all" || meta.access.agents.includes(callerAgentId)) {
      out[addr] = meta;
    }
  }
  return out;
}

function findWalletByNameOrAddress(
  dir: WalletDirectory,
  nameOrAddress: string,
): { address: string; meta: WalletMeta } | null {
  const lower = nameOrAddress.toLowerCase();
  if (dir[lower]) return { address: lower, meta: dir[lower] };
  // Fuzzy name match: exact (case-insensitive) on name or operator_name.
  for (const addr of Object.keys(dir)) {
    const meta = dir[addr]!;
    if (meta.name.toLowerCase() === lower) return { address: addr, meta };
    if (meta.operator_name && meta.operator_name.toLowerCase() === lower) return { address: addr, meta };
  }
  return null;
}

// ----- Sign-response publish (kept from v0.2.0) -----

interface SignResponseApprove { request_id: string; action: "approve" }
interface SignResponseRefuse  { request_id: string; action: "refuse"; reason?: string }
interface SignResponseReject  { request_id: string; action: "reject_with_error"; code: number; message: string; data?: unknown }
type SignResponse = SignResponseApprove | SignResponseRefuse | SignResponseReject;

async function publishSignResponse(payload: SignResponse, dest: string = WALLET_VAULT_DEST): Promise<{ seq: number }> {
  return publishDirected(WALLET_SIGN_RESPONSE, payload, dest);
}

// Resolve the target wallet-vault instance from a tool call's optional
// `vault_id`. Defaults to the canonical "wallet-vault" (backward-compatible);
// a non-default value routes to a specific extension instance. For sign
// decisions the caller passes the request's channel-event source (the vault id
// that published the sign.request); for create/tab-claim it names the instance.
function destFromArgs(args: Record<string, unknown>): string {
  const v = args.vault_id;
  return typeof v === "string" && v.trim() ? v.trim() : WALLET_VAULT_DEST;
}


// Which instance did this call talk to, and does the caller ALSO have a per-lane instance? During the
// 2026-09-04 4100 outage a lane created three wallets on the shared vault without vault_id while its
// provisioned wallet lived on wallet-vault-<lane>, and could not tell which instance it was on — 25 min
// of diagnosis (Brioche 601018, tortelli postmortem). Every list/create answer now names the instance.
async function vaultContext(dest: string, callerAgentId: string): Promise<{ vault: string; per_lane_vault?: string; note?: string }> {
  const perLane = `wallet-vault-${callerAgentId}`;
  let hasPerLane = false;
  try { hasPerLane = Object.keys(await readDirectory(perLane)).length > 0; } catch { hasPerLane = false; }
  const out: { vault: string; per_lane_vault?: string; note?: string } = { vault: dest };
  if (hasPerLane) out.per_lane_vault = perLane;
  if (hasPerLane && dest === WALLET_VAULT_DEST) out.note = `You also have a per-lane extension instance '${perLane}' (browser/dApp signing via wallet_use). '${dest}' is the shared vault: agent-direct signing (wallet_send) and the dispense pool. Pass vault_id to choose.`;
  return out;
}

// ----- MCP server -----

// ----- Faucet helper (Circle testnet) -----

const CIRCLE_FAUCET_ENDPOINT = "https://api.circle.com/v1/faucet/drips";

/**
 * Map a chain_id to the Circle "blockchain" string the faucet accepts.
 * Reference: https://developers.circle.com/w3s/developer-console-faucet
 */
function chainIdToCircleBlockchain(chainId: number): string | null {
  switch (chainId) {
    case 11155111: return "ETH";            // Ethereum Sepolia
    case 84532:    return "BASE";           // Base Sepolia
    case 421614:   return "ARB";            // Arbitrum Sepolia
    case 11155420: return "OP";             // Optimism Sepolia
    case 80002:    return "MATIC";          // Polygon Amoy
    case 1301:     return "UNI";            // Unichain Sepolia
    default: return null;
  }
}

async function dripCircleUsdc(address: string, chainId: number): Promise<{ ok: true; raw: unknown } | { ok: false; error: string }> {
  const apiKey = process.env.CIRCLE_FAUCET_API_KEY;
  if (!apiKey) {
    return {
      ok: false,
      error:
        "CIRCLE_FAUCET_API_KEY env var not set. Get a free testnet API key at https://console.circle.com (sandbox accounts only need an email). Key format: TEST_API_KEY:abc...:xyz...",
    };
  }
  const blockchain = chainIdToCircleBlockchain(chainId);
  if (!blockchain) {
    return { ok: false, error: `Circle faucet doesn't support chain_id ${chainId} (supported: 11155111, 84532, 421614, 11155420, 80002, 1301)` };
  }
  const body = JSON.stringify({ address, blockchain, native: false, usdc: true });
  try {
    const res = await fetch(CIRCLE_FAUCET_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `Circle faucet HTTP ${res.status}: ${text.slice(0, 400)}` };
    }
    let raw: unknown = text;
    try { raw = JSON.parse(text); } catch { /* keep as text */ }
    return { ok: true, raw };
  } catch (e) {
    return { ok: false, error: `Circle faucet network error: ${(e as Error).message}` };
  }
}

// ----- MCP server -----

const server = new Server(
  { name: "wallet", version: "0.8.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    // ---- Sign-decision tools (v0.2 surface) ----
    {
      name: "wallet_approve",
      description:
        "Approve a pending wallet.sign.request. The wallet-vault extension will sign with its vault key and return the signed payload to the dApp. Pass the request_id from the incoming wallet.sign.request channel event.",
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string", description: "request_id from the incoming wallet.sign.request channel event." },
          vault_id: { type: "string", description: "Optional. Wire id of the wallet-vault instance to respond to — pass the SOURCE of the incoming wallet.sign.request channel event when it's a non-default instance (e.g. 'wallet-vault-e2e'). Defaults to 'wallet-vault'." },
        },
        required: ["request_id"],
      },
    },
    {
      name: "wallet_refuse",
      description:
        "Refuse a pending wallet.sign.request. The dApp receives a standard EIP-1193 4001 \"User rejected the request.\" error. Optional reason rides in data for audit; dApp sees only the 4001 sentinel.",
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string" },
          reason: { type: "string" },
          vault_id: { type: "string", description: "Optional. Wire id of the wallet-vault instance to respond to (the sign.request's source). Defaults to 'wallet-vault'." },
        },
        required: ["request_id"],
      },
    },
    {
      name: "wallet_reject_with_error",
      description:
        "Reject a pending wallet.sign.request with a custom JSON-RPC error code + message. Useful for testing dApp handling of non-standard wallet errors.",
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string" },
          code: { type: "number" },
          message: { type: "string" },
          data: {},
          vault_id: { type: "string", description: "Optional. Wire id of the wallet-vault instance to respond to (the sign.request's source). Defaults to 'wallet-vault'." },
        },
        required: ["request_id", "code", "message"],
      },
    },
    // ---- Faucet tools (v0.4) ----
    {
      name: "faucet_usdc",
      description: "RETIRED (2026-09-03): the Circle faucet is dead. Use wallet_dispense for testnet USDC/ETH from the shared custodian pool; wallet_pool_inventory shows what it holds.",
      inputSchema: {
        type: "object",
        properties: {
          address: { type: "string", description: "0x-prefixed Ethereum address to receive USDC." },
          chain_id: { type: "number", description: "Target chain. Defaults to Sepolia (11155111)." },
        },
        required: ["address"],
      },
    },
    {
      name: "wallet_pool_inventory",
      description:
        "Read what the shared custodian pool can dispense: SepoliaETH and USDC balances plus the PROPERTIES (ERC-721 test tokens) the pool owns, banked by lanes at wrap-up (Tim 2026-09-03). Instant and local: returns the pool meter's snapshot (refreshed every 5 min; holdings tailed from on-chain transfer events, so the count is exact however large). Page through token ids with limit/offset; set with_metadata to fetch name/address/acres/value/loan state for the page (one single-token query each, max 20) so you can pick a property that fits, then request it with wallet_dispense(token_contract, token_id). IN A LANE POD: run `pool-snapshot` (pod-tools) first; a pod has its own /tmp, and that command copies the host's snapshot in.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Page size for token ids (default 20, max 20 when with_metadata)." },
          offset: { type: "number", description: "Page offset into the sorted token id list (default 0)." },
          with_metadata: { type: "boolean", description: "Fetch per-token metadata for the page from the staging property index (default false)." },
        },
      },
    },
    {
      name: "wallet_send",
      description:
        "⛔ REACHES THE SHARED VAULT ONLY ('wallet-vault'). There is NO vault_id parameter: a wallet living in a PER-LANE vault (wallet_create/wallet_list with vault_id='wallet-vault-<lane>') is unreachable here and fails 4100 'no wallet … in this vault's directory' — the error arrives from source 'wallet-vault', which is how you tell. For a per-lane wallet use the browser path instead: wallet_use(tab_id, wallet, vault_id) then window.ethereum.request(...) from the page, approved with wallet_approve(request_id, vault_id). Reported by eng-3586-transfer 2026-09-22 (ENG-3586) after losing a run to it. " +
        "Sign and broadcast a transaction (or sign a message) with a VAULT-custodied wallet you have a grant on, through the wallet-vault service — no browser, no extension (2026-09-03: lane wallets created IN THE SHARED VAULT are vault-custodied; the fleet browser has no window.ethereum). Publishes a wallet.sign.request; the service authorizes (creator or access list), signs with the vault key, broadcasts, and posts the tx hash back as a 'wallet.sign.result' channel event addressed to you (this tool returns after dispatch — read your channel). method eth_sendTransaction with params [{to, value?, data?, gas?}] (from is your wallet); personal_sign / eth_signTypedData_v4 also accepted. Sepolia default.",
      inputSchema: {
        type: "object",
        properties: {
          wallet_address: { type: "string", description: "0x-prefixed 20-byte address of a vault wallet you may use (your wallet_create result)." },
          method: { type: "string", description: "EIP-1193 method: eth_sendTransaction (default), personal_sign, eth_signTypedData_v4." },
          params: { type: "array", items: {}, description: "Method params. For eth_sendTransaction: [{ to, value?: '0x..' wei, data?: '0x..', gas?: '0x..' }]." },
          chain_id: { type: "number", description: "Target chain. Defaults to Sepolia (11155111)." },
        },
        required: ["wallet_address", "params"],
      },
    },
    {
      name: "wallet_deploy",
      description:
        "Deploy a contract from a VAULT-custodied wallet (CREATE tx signed by the wallet-vault service). Give the creation bytecode as a FILE (raw hex or a Foundry artifact JSON — .bytecode.object) plus, if the constructor takes arguments, their ABI encoding from `cast abi-encode 'constructor(...)' ...`; the tool appends args to bytecode, checks hex/size (EIP-3860 ≤ 49152 bytes), and reports bytecode_bytes / args_bytes / sha256(init_code) BEFORE anything is signed — cross-check them against cast. Results arrive as two wallet.deploy.result events on your Wire channel: phase 'accepted' (pinned nonce + predicted_address, within seconds) then 'mined' (contract_address, status, gas_used) — or 'pending'/'failed'. Every attempt, status 0 included, is in the vault's deploy ledger; the result names repo_record_path (broadcast/wallet-vault/<chain_id>/<label>.json) — write the mined record there.",
      inputSchema: {
        type: "object",
        properties: {
          wallet_address: { type: "string", description: "0x-prefixed 20-byte address of a vault wallet you may use (deployer)." },
          bytecode_file: { type: "string", description: "Path (readable by you) to the creation bytecode: raw hex (0x-prefixed or not) or a Foundry artifact JSON (out/<C>.sol/<C>.json)." },
          constructor_args_hex: { type: "string", description: "Optional. ABI-encoded constructor args, 0x hex — e.g. $(cast abi-encode 'constructor(address,uint256)' 0x.. 42). Appended to the bytecode verbatim." },
          label: { type: "string", description: "REQUIRED. Short name for the ledger + repo record, e.g. 'ImmutableAggregator round-2' (≤80 chars, [A-Za-z0-9 ._-])." },
          value: { type: "string", description: "Optional wei as 0x hex, for payable constructors." },
          gas: { type: "string", description: "Optional gas limit override, 0x hex (default: estimateGas)." },
          chain_id: { type: "number", description: "Target chain. Defaults to Sepolia (11155111)." },
        },
        required: ["wallet_address", "bytecode_file", "label"],
      },
    },
    {
      name: "wallet_dispense",
      description:
        "Fund a wallet with testnet SepoliaETH + USDC from the shared custodian pool (WALLET_DISPENSE, supersedes the dead Circle faucet_usdc). The wallet-vault service is the sole pool custodian: it signs+broadcasts TWO nonce-sequenced txs (ETH then USDC) to your address and posts the two tx hashes back as a 'wallet.dispense.result' event on your Wire channel (this tool returns immediately after dispatch — read your channel for the hashes). No metering. Sepolia only for now (11155111). Default drip per call: 0.05 SepoliaETH + 20 USDC. eth_amount sends an EXACT ETH amount instead (up to 1.0 per call, e.g. to fund a signer); usdc_amount draws less USDC. Use to fund fresh agent EOAs/smart-accounts for marketplace + onboarding tests.",
      inputSchema: {
        type: "object",
        properties: {
          agent_address: { type: "string", description: "0x-prefixed 20-byte address to fund with ETH+USDC." },
          chain_id: { type: "number", description: "Target chain. Defaults to Sepolia (11155111)." },
          assets: { type: "array", items: { type: "string", enum: ["eth", "usdc"] }, description: "Optional. Which legs to dispense (default both). Each leg is sent if the pool can afford it; a leg the pool cannot afford is reported in result.skipped rather than failing the whole request." },
          eth_amount: { type: "string", description: "Optional. Send an EXACT amount of SepoliaETH instead of the standard 0.05 drip — a decimal ETH string like \"0.5\", > 0 and <= 1.0 per call (ether, never wei: a wei integer is refused). For funding a signer with a precise balance. Pair with assets [\"eth\"] to skip the USDC leg. Out of range or unaffordable → refused or reported in result.skipped, nothing sent." },
          usdc_amount: { type: "string", description: "Optional. Draw LESS USDC than the standard drip (20 USDC): a decimal like \"5\" or \"2.5\", > 0 and <= 20. Take only what your FV needs — the pool is shared and refills by hand. Out of range → refused with an error, nothing sent." },
          token_contract: { type: "string", description: "Optional, with token_id: dispense a PROPERTY (ERC-721) from the shared pool instead of ETH+USDC — the pool custodies test property banked by lanes at wrap-up (Tim 2026-09-03). 0x-prefixed contract address." },
          token_id: { type: "string", description: "Optional, with token_contract: decimal token id the pool owns. Result carries token_tx." },
        },
        required: ["agent_address"],
      },
    },
    // ---- Vault tools (v0.3) ----
    {
      name: "wallet_create",
      description:
        "Provision a new EOA wallet. The extension generates a fresh secp256k1 keypair, stores the private key encrypted in its vault, registers the wallet in the directory under your agent_id as creator (mode='specific', access=[you]), and returns the new public address. The agent never sees the private key. Names must be unique per calling agent. Optional chain_id sets the default network (Sepolia 11155111 if omitted).",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Human-readable wallet name (per-agent unique)." },
          chain_id: { type: "number", description: "Default chain (e.g. 11155111 for Sepolia)." },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault extension instance. Defaults to 'wallet-vault'." },
        },
        required: ["name"],
      },
    },
    {
      name: "wallet_list",
      description:
        "List the wallets this agent has access to. Returns name, address, chain_id, creator, and access mode for each. Wallets where the caller isn't in the access list (and the mode isn't 'all') are omitted.",
      inputSchema: { type: "object", properties: { vault_id: { type: "string", description: "Optional. Wire id of the wallet-vault instance to list from. Defaults to 'wallet-vault'." } } },
    },
    {
      name: "wallet_use",
      description:
        "Bind a wallet to a browser tab and AWAIT the vault's explicit claim outcome — errors loudly on refusal (no access, unknown wallet, wallet not signable by that vault instance) or 15s timeout. ⛔ The wallet must live on the SAME instance as the tab: a lane's browser tabs belong to its per-lane instance 'wallet-vault-<lane>', so a SHARED-vault ('wallet-vault') wallet cannot be bound there (the claim times out). Move the assets to a per-lane wallet with wallet_send first.Subsequent EIP-1193 sign requests originating in that tab route to the calling agent for approval. `tab_id` must be the REAL chrome.tabs tab id: get it from the page itself via window.ethereum.request({method:'agiterra_getTabId'}) (works under any driver, incl. playwright-mcp browser_evaluate — a Playwright page INDEX is NOT a tab id), or from Chrome MCP's tab list. The wallet may be referenced by name (case-insensitive) or 0x-address.",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: { type: "string", description: "REAL Chrome tab id, stringified (from agiterra_getTabId or Chrome MCP — never a Playwright page index)." },
          wallet: { type: "string", description: "Wallet name or 0x-address." },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault extension instance. Defaults to 'wallet-vault'." },
        },
        required: ["tab_id", "wallet"],
      },
    },
    {
      name: "wallet_release",
      description:
        "Release a tab's wallet binding (the inverse of wallet_use). Only the claim's owner may release it. Awaits confirmation (the vault deletes the claim ack) and errors on 15s timeout. Use in teardown so stale claims never outlive a session.",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: { type: "string", description: "The tab id whose binding to release." },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault extension instance. Defaults to 'wallet-vault'." },
        },
        required: ["tab_id"],
      },
    },
    {
      name: "wallet_grant",
      description:
        "OPERATOR ONLY. Grant an agent access to a wallet. Adds the agent to the wallet's access list. If the wallet was mode:'creator-only', it switches to mode:'specific'. Requires WIRE_DASHBOARD_TOKEN in env.",
      inputSchema: {
        type: "object",
        properties: {
          wallet: { type: "string", description: "Wallet name or address." },
          agent_id: { type: "string", description: "Agent to grant access to." },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault instance. Defaults to 'wallet-vault'." },
        },
        required: ["wallet", "agent_id"],
      },
    },
    {
      name: "wallet_revoke",
      description:
        "OPERATOR ONLY. Revoke an agent's access to a wallet. Requires WIRE_DASHBOARD_TOKEN in env.",
      inputSchema: {
        type: "object",
        properties: {
          wallet: { type: "string" },
          agent_id: { type: "string" },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault instance. Defaults to 'wallet-vault'." },
        },
        required: ["wallet", "agent_id"],
      },
    },
    {
      name: "wallet_set_access_mode",
      description:
        "OPERATOR ONLY. Change a wallet's access mode. 'creator-only' = only the creator agent; 'specific' = only listed agents (use wallet_grant/revoke to manage the list); 'all' = any registered Wire agent. Requires WIRE_DASHBOARD_TOKEN in env.",
      inputSchema: {
        type: "object",
        properties: {
          wallet: { type: "string" },
          mode: { type: "string", enum: ["creator-only", "specific", "all"] },
          vault_id: { type: "string", description: "Optional. Wire id of the target wallet-vault instance. Defaults to 'wallet-vault'." },
        },
        required: ["wallet", "mode"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  const callerAgentId = requireEnv("AGENT_ID");

  switch (name) {
    // ---- Sign decisions ----
    case "wallet_approve": {
      const rid = String(args.request_id ?? "").trim();
      if (!rid) throw new Error("request_id required");
      const { seq } = await publishSignResponse({ request_id: rid, action: "approve" }, destFromArgs(args));
      return { content: [{ type: "text", text: `Approved ${rid} (Wire seq ${seq}).` }] };
    }
    case "wallet_refuse": {
      const rid = String(args.request_id ?? "").trim();
      if (!rid) throw new Error("request_id required");
      const reason = args.reason ? String(args.reason) : undefined;
      const { seq } = await publishSignResponse({
        request_id: rid,
        action: "refuse",
        ...(reason ? { reason } : {}),
      }, destFromArgs(args));
      return { content: [{ type: "text", text: `Refused ${rid} (Wire seq ${seq})${reason ? ` — reason: ${reason}` : ""}.` }] };
    }
    case "wallet_reject_with_error": {
      const rid = String(args.request_id ?? "").trim();
      if (!rid) throw new Error("request_id required");
      const code = Number(args.code);
      if (!Number.isFinite(code)) throw new Error("code must be a number");
      const message = String(args.message ?? "");
      if (!message) throw new Error("message required");
      const { seq } = await publishSignResponse({
        request_id: rid,
        action: "reject_with_error",
        code,
        message,
        ...(args.data !== undefined ? { data: args.data } : {}),
      }, destFromArgs(args));
      return { content: [{ type: "text", text: `Rejected ${rid} with code ${code} (Wire seq ${seq}): ${message}` }] };
    }

    // ---- Faucet ----
    case "faucet_usdc": {
      // RETIRED 2026-09-03: the Circle faucet is dead (j:1098) and every lane that tried it stalled on
      // CIRCLE_FAUCET_API_KEY. The shared custodian pool is the only USDC source: wallet_dispense.
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, retired: true, error: "faucet_usdc is retired: the Circle faucet is dead. Testnet USDC (and ETH, and banked properties) come from the shared custodian pool: call wallet_dispense(agent_address) — check wallet_pool_inventory first; if the pool is short the dispense reply says so and the fleet meter flags it for the operator." }) }] };
    }
    case "faucet_usdc_retired_original": {
      const address = String(args.address ?? "").trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("address must be a 0x-prefixed 20-byte hex address");
      const chainId = args.chain_id != null ? Number(args.chain_id) : 11155111;
      if (!Number.isFinite(chainId)) throw new Error("chain_id must be a number");
      const result = await dripCircleUsdc(address, chainId);
      if (!result.ok) throw new Error(result.error);
      return {
        content: [{
          type: "text",
          text: `Requested USDC from Circle faucet for ${address} on chain ${chainId}. Funds typically arrive within seconds.\n\nResponse:\n${JSON.stringify(result.raw, null, 2)}`,
        }],
      };
    }

    case "wallet_pool_inventory": {
      const { readFileSync, statSync } = await import("fs");
      const file = process.env.WALLET_POOL_METER_FILE?.trim() || "/tmp/pool-usage.json";
      let snap: any;
      try { snap = JSON.parse(readFileSync(file, "utf8")); }
      catch (e) { return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: `pool meter snapshot unreadable at ${file}: ${String(e)} — the com.agiterra.pool-usage job publishes it every 5 min on the HOST. In a lane pod, run pool-snapshot (pod-tools) first: it copies the host snapshot into this pod's /tmp; then call this tool again` }) }] }; }
      const ageS = Math.round((Date.now() - statSync(file).mtimeMs) / 1000);
      const props = snap.properties || {};
      const ids: string[] = Array.isArray(props.token_ids) ? props.token_ids : [];
      const withMeta = args.with_metadata === true;
      const limit = Math.max(1, Math.min(Number(args.limit ?? 20) || 20, withMeta ? 20 : 200));
      const offset = Math.max(0, Number(args.offset ?? 0) || 0);
      const page = ids.slice(offset, offset + limit);
      let items: unknown[] = page.map((id) => ({ token_id: id }));
      if (withMeta && page.length) {
        const url = process.env.PROPERTY_INDEX_URL?.trim() || "https://api-test.fabrica.land/graphql";
        items = await Promise.all(page.map(async (id) => {
          try {
            const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "query($n:String!,$c:String!,$t:String!){ token(network:$n, contractAddress:$c, tokenId:$t){ tokenId name street locality region countryCode acres estimatedValue propertyLink isPremint supplyUnderLoan supplyInDefault supplyLiquidating } }", variables: { n: props.network || "sepolia", c: props.contract, t: id } }) });
            const j: any = await r.json(); const t = j?.data?.token;
            return t ? { ...t, under_loan: !!(t.supplyUnderLoan && String(t.supplyUnderLoan) !== "0") } : { token_id: id, metadata: "not in index" };
          } catch (e) { return { token_id: id, metadata_error: String(e).slice(0, 120) }; }
        }));
      }
      // Explicit freshness so a lane can tell fresh from stale without doing arithmetic (Brioche 603603:
      // the meter had died and served an 8064 s snapshot). Stale = older than 2x the 5-min meter interval.
      const STALE_S = Number(process.env.WALLET_POOL_STALE_S ?? 600);
      const fresh = ageS <= STALE_S;
      const out = { ok: true, fresh, stale: !fresh, stale_warning: fresh ? undefined : `pool snapshot is ${ageS}s old (> ${STALE_S}s) — in a lane pod, run pool-snapshot again; on the host the meter may be wedged; verify pool state from receipts + on-chain balanceOf before acting`, as_of: snap.as_of, snapshot_age_s: ageS, pool: snap.pool, eth: snap.eth, usdc: snap.usdc, flags: snap.flags || [],
        properties: { status: props.status, contract: props.contract, network: props.network, count: props.count, last_block: props.last_block, error: props.error || null, offset, limit, items,
          note: "the meter file lists the first 25 ids; the full ledger is /opt/agiterra/watch/state/pool-properties.json" } };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    }
    case "wallet_send": {
      const walletAddress = String(args.wallet_address ?? "").trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) throw new Error("wallet_address must be a 0x-prefixed 20-byte hex address");
      const method = String(args.method ?? "eth_sendTransaction").trim();
      const params = Array.isArray(args.params) ? args.params : [];
      const chainId = typeof args.chain_id === "number" ? args.chain_id : 11155111;
      const requestId = crypto.randomUUID();
      const { seq } = await publishDirected("wallet.sign.request", { request_id: requestId, wallet_address: walletAddress, method, params, chain_id: chainId }, WALLET_VAULT_DEST);
      return { content: [{ type: "text", text: `Sign request ${requestId} dispatched (seq ${seq}) for ${walletAddress} on chain ${chainId}: ${method}. The wallet-vault service authorizes against the wallet's access list, signs with the vault key, broadcasts if it is a transaction, and posts a 'wallet.sign.result' channel event to you with { result: <txHash|signature> } or { error }. Read your channel for it.` }] };
    }
    case "wallet_deploy": {
      const walletAddress = String(args.wallet_address ?? "").trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) throw new Error("wallet_address must be a 0x-prefixed 20-byte hex address");
      const label = String(args.label ?? "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/.test(label)) throw new Error("label is required: 1–80 chars of [A-Za-z0-9 ._-], starting alphanumeric");
      const file = String(args.bytecode_file ?? "").trim();
      if (!file) throw new Error("bytecode_file required");
      const { readFileSync } = await import("fs");
      const { createHash } = await import("crypto");
      let raw: string;
      try { raw = readFileSync(file, "utf8"); } catch (e) { throw new Error(`cannot read bytecode_file ${file}: ${(e as Error).message}`); }
      let bytecode = raw.trim();
      if (bytecode.startsWith("{")) {
        // Foundry artifact: { bytecode: { object: "0x..." } } (also accept { bytecode: "0x..." } / { object: "0x..." })
        let art: Record<string, unknown>;
        try { art = JSON.parse(bytecode) as Record<string, unknown>; } catch { throw new Error(`${file} looks like JSON but does not parse`); }
        const bc = art.bytecode as Record<string, unknown> | string | undefined;
        const obj = typeof bc === "string" ? bc : (bc && typeof bc.object === "string" ? bc.object : (typeof art.object === "string" ? art.object : undefined));
        if (!obj) throw new Error(`${file}: no .bytecode.object (Foundry artifact) found`);
        bytecode = String(obj).trim();
      }
      if (!bytecode.startsWith("0x")) bytecode = "0x" + bytecode;
      if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode)) throw new Error(`${file}: creation bytecode is not even-length hex (unlinked library placeholders like __$...$__ must be resolved first)`);
      let argsHex = String(args.constructor_args_hex ?? "").trim();
      if (argsHex) {
        if (!argsHex.startsWith("0x")) argsHex = "0x" + argsHex;
        if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(argsHex)) throw new Error("constructor_args_hex must be even-length 0x hex (use `cast abi-encode 'constructor(...)' ...`)");
        if ((argsHex.length - 2) % 64 !== 0) throw new Error(`constructor_args_hex is ${(argsHex.length - 2) / 2} bytes — ABI-encoded constructor args are a multiple of 32 bytes; do not hand-trim or hand-pad`);
      }
      const initCode = (bytecode + (argsHex ? argsHex.slice(2) : "")).toLowerCase();
      const bytecodeBytes = (bytecode.length - 2) / 2; const argsBytes = argsHex ? (argsHex.length - 2) / 2 : 0; const initBytes = bytecodeBytes + argsBytes;
      if (initBytes > 49152) throw new Error(`init code is ${initBytes} bytes; EIP-3860 caps it at 49152`);
      const initSha = createHash("sha256").update(Buffer.from(initCode.slice(2), "hex")).digest("hex");
      const chainId = typeof args.chain_id === "number" ? args.chain_id : 11155111;
      const value = args.value != null ? String(args.value).trim() : undefined;
      if (value !== undefined && !/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("value must be 0x hex wei");
      const gas = args.gas != null ? String(args.gas).trim() : undefined;
      if (gas !== undefined && !/^0x[0-9a-fA-F]+$/.test(gas)) throw new Error("gas must be 0x hex");
      const requestId = crypto.randomUUID();
      const { seq } = await publishDirected("wallet.deploy.request", {
        request_id: requestId, wallet_address: walletAddress, chain_id: chainId, init_code: initCode, label,
        bytecode_bytes: bytecodeBytes, args_bytes: argsBytes, ...(value ? { value } : {}), ...(gas ? { gas } : {}),
      }, WALLET_VAULT_DEST);
      const slug = label.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "deploy";
      return {
        content: [{
          type: "text",
          text: `Deploy request ${requestId} dispatched (seq ${seq}): deployer ${walletAddress} on chain ${chainId}, label '${label}'.\n` +
            `init code = ${initBytes} bytes (bytecode ${bytecodeBytes} + constructor args ${argsBytes}); sha256(init_code) ${initSha}. Cross-check: \`cast\` byte counts must match BEFORE you trust the result.\n` +
            `Watch your Wire channel for wallet.deploy.result request_id ${requestId}: phase 'accepted' (pinned nonce + predicted_address — you may pre-write it, and must fail loudly if the mined address differs), then 'mined' (contract_address, status, gas_used, block) or 'pending' (no receipt in 90 s; tx_hash given) or 'failed' (error). ` +
            `Write the mined record verbatim to broadcast/wallet-vault/${chainId}/${slug}.json in the repo you deploy from; the vault keeps its own ledger line.`,
        }],
      };
    }
    case "wallet_dispense": {
      const agentAddress = String(args.agent_address ?? "").trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(agentAddress)) throw new Error("agent_address must be a 0x-prefixed 20-byte hex address");
      const chainId = args.chain_id != null ? Number(args.chain_id) : 11155111;
      if (!Number.isFinite(chainId)) throw new Error("chain_id must be a number");
      const requestId = crypto.randomUUID();
      const assets = Array.isArray(args.assets) ? (args.assets as unknown[]).map(String) : undefined;
      const token = args.token_contract && args.token_id != null ? { contract: String(args.token_contract), token_id: String(args.token_id) } : undefined;
      // Validated again (and capped) by the service; checked here too so a typo fails before a Wire round trip.
      const usdcAmount = args.usdc_amount != null ? String(args.usdc_amount).trim() : undefined;
      const ethAmount = args.eth_amount != null ? String(args.eth_amount).trim() : undefined;
      if (ethAmount !== undefined && !/^\d{1,9}(\.\d{1,18})?$/.test(ethAmount)) throw new Error("eth_amount must be a positive decimal ETH amount, e.g. \"0.5\" (ether, not wei)");
      if (usdcAmount !== undefined && !/^\d{1,9}(\.\d{1,6})?$/.test(usdcAmount)) throw new Error("usdc_amount must be a positive decimal with at most 6 places, e.g. \"5\" or \"2.5\"");
      const { seq } = await publishDirected("wallet.dispense.request", { request_id: requestId, agent_address: agentAddress, chain_id: chainId, ...(assets ? { assets } : {}), ...(usdcAmount ? { usdc_amount: usdcAmount } : {}), ...(ethAmount ? { eth_amount: ethAmount } : {}), ...(token ? { token } : {}) }, WALLET_DISPENSE_DEST);
      return {
        content: [{
          type: "text",
          text: `Dispense requested for ${agentAddress} on chain ${chainId} (request_id ${requestId}, seq ${seq}). The pool custodian will drip SepoliaETH + USDC as two nonce-sequenced txs and post the two tx hashes as a 'wallet.dispense.result' channel event addressed to you. This tool returns after dispatch — read your Wire channel for the hashes.`,
        }],
      };
    }

    // ---- Vault provisioning ----
    case "wallet_create": {
      const walletName = String(args.name ?? "").trim();
      if (!walletName) throw new Error("name required");
      const chainId = args.chain_id != null ? Number(args.chain_id) : undefined;
      if (chainId != null && !Number.isFinite(chainId)) throw new Error("chain_id must be a number");

      const dest = destFromArgs(args);
      // Reject early if a wallet with this name already exists for this agent.
      const before = await readDirectory(dest);
      for (const meta of Object.values(before)) {
        if (meta.creator === callerAgentId && (meta.name === walletName || meta.operator_name === walletName)) {
          throw new Error(`agent '${callerAgentId}' already has a wallet named '${walletName}'`);
        }
      }

      const requestId = crypto.randomUUID();
      await publishDirected(WALLET_VAULT_CREATE_REQUEST, {
        request_id: requestId,
        name: walletName,
        ...(chainId != null ? { chain_id: chainId } : {}),
      }, dest);

      // Poll plugin_settings for the new entry. Extension publishes
      // wallet.vault.created back to us (and the directory updates via
      // plugin_settings.updated), so the directory cache reflects the new
      // wallet within a few hundred ms of the extension finishing.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const current = await readDirectory(dest);
        for (const [addr, meta] of Object.entries(current)) {
          if (before[addr]) continue;
          if (meta.creator !== callerAgentId) continue;
          if (meta.name !== walletName) continue;
          const ctx = await vaultContext(dest, callerAgentId);
          return {
            content: [{
              type: "text",
              text: `Created wallet '${walletName}' at ${addr} on vault '${dest}' (chain ${meta.chain_id}, creator=${callerAgentId}, access=specific:[${callerAgentId}]).${ctx.note ? ` NOTE: ${ctx.note}` : ""}`,
            }],
          };
        }
      }
      throw new Error(
        `wallet_create timed out after 15s waiting for the extension. Is the wallet-vault extension reloaded with v0.4 and connected to Wire?`,
      );
    }

    // ---- Vault listing / binding ----
    case "wallet_list": {
      const dir = await readDirectory(destFromArgs(args));
      const accessible = callerAccessibleWallets(dir, callerAgentId);
      const rows = Object.entries(accessible).map(([address, meta]) => ({
        address,
        name: meta.operator_name ?? meta.name,
        chain_id: meta.chain_id,
        creator: meta.creator,
        access_mode: meta.access.mode,
      }));
      const ctx = await vaultContext(destFromArgs(args), callerAgentId);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ ...ctx, wallets: rows, ...(rows.length === 0 ? { hint: `no wallets on '${ctx.vault}' — ${callerAgentId} isn't in any access list there and none are mode:'all'${ctx.per_lane_vault ? `; try vault_id='${ctx.per_lane_vault}'` : ""}.` } : {}) }, null, 2),
        }],
      };
    }
    case "wallet_use": {
      const tabId = String(args.tab_id ?? "").trim();
      if (!tabId) throw new Error("tab_id required");
      const walletQuery = String(args.wallet ?? "").trim();
      if (!walletQuery) throw new Error("wallet (name or address) required");

      const dest = destFromArgs(args);
      const dir = await readDirectory(dest);
      const found = findWalletByNameOrAddress(dir, walletQuery);
      if (!found) throw new Error(`no wallet matches '${walletQuery}'`);
      if (found.meta.access.mode !== "all" && !found.meta.access.agents.includes(callerAgentId)) {
        throw new Error(`agent ${callerAgentId} has no access to wallet ${found.address} (${found.meta.name}). Ask the operator to grant access via wallet_grant.`);
      }

      const publishedAt = Date.now();
      const { seq } = await publishDirected(WALLET_VAULT_TAB_CLAIM, {
        tab_id: tabId,
        wallet_address: found.address,
      }, dest);

      // Fail-loud (AGI-16): await the extension's explicit claim outcome
      // instead of reporting fire-and-forget success. 5s clock-skew grace on
      // `at` so a same-host restart clock nudge can't orphan a fresh ack.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const status = await readTabClaimStatus(dest, tabId).catch(() => null);
        if (!status) continue;
        if (status.agent_id !== callerAgentId) continue;
        if (status.wallet_address !== found.address.toLowerCase()) continue;
        if (status.at < publishedAt - 5_000) continue; // stale ack from an earlier claim
        if (status.status === "refused") {
          throw new Error(`tab_claim refused by vault '${dest}': ${status.reason ?? "(no reason given)"}`);
        }
        return {
          content: [{
            type: "text",
            text: `Bound tab ${tabId} to wallet ${found.address} (${found.meta.name}) — claim ACCEPTED by vault '${dest}' (wire seq ${seq}). Subsequent sign requests in this tab route to ${callerAgentId}. Verify from the page: window.ethereum.request({method:'eth_accounts'}) should return ${found.address}.`,
          }],
        };
      }
      // A tab belongs to the extension instance running in the caller's browser. A lane with a per-lane
      // instance (wallet-vault-<lane>) that claims one of its tabs for a SHARED-vault wallet sends the claim to
      // an extension that does not own that tab, so no ack ever comes (fvs2-4511, Baguette 655122, 2026-10-03:
      // two 15 s timeouts read as 'extension predates v0.5.0'). Name that cause first when it applies.
      const ctx = await vaultContext(dest, callerAgentId).catch(() => null);
      const crossVault = ctx?.per_lane_vault && ctx.per_lane_vault !== dest
        ? `Most likely cause: tab ${tabId} belongs to YOUR extension instance '${ctx.per_lane_vault}', but wallet ${found.address} lives on '${dest}', whose extension does not own that tab. A wallet can only be bound to a tab of the instance that holds it. Options: sign agent-direct with wallet_send (shared vault), or move the assets to a wallet on '${ctx.per_lane_vault}' (wallet_send to its address) and call wallet_use with vault_id='${ctx.per_lane_vault}'. `
        : "";
      throw new Error(
        `tab_claim published (seq ${seq}) to vault '${dest}' but no ack within 15s. ${crossVault}${crossVault ? "Other possible causes: " : "Either "}the vault extension predates v0.5.0 (no claim-ack support), or it isn't connected to Wire, or the claim was dropped. Verify in-page with window.ethereum.request({method:'eth_accounts'}).`,
      );
    }
    case "wallet_release": {
      const tabId = String(args.tab_id ?? "").trim();
      if (!tabId) throw new Error("tab_id required");
      const dest = destFromArgs(args);
      const { seq } = await publishDirected(WALLET_VAULT_TAB_RELEASE, { tab_id: tabId }, dest);

      // The extension deletes the tab_claim:<tab_id> key on release; poll for
      // absence. Only the claim owner may release — a refusal leaves the key
      // in place and we time out with that context.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        const status = await readTabClaimStatus(dest, tabId).catch(() => undefined);
        if (status === undefined) continue; // transient read failure — keep polling
        if (status === null) {
          return {
            content: [{
              type: "text",
              text: `Released tab ${tabId} binding on vault '${dest}' (wire seq ${seq}).`,
            }],
          };
        }
      }
      throw new Error(
        `tab_release published (seq ${seq}) but the claim ack for tab ${tabId} still exists after 15s. Only the claim's owner may release it — if another agent holds the claim, ask them (or re-claim with wallet_use). The extension may also predate v0.5.0 (no release support).`,
      );
    }

    // ---- Operator-gated permission edits ----
    case "wallet_grant":
    case "wallet_revoke":
    case "wallet_set_access_mode": {
      const dest = destFromArgs(args);
      const walletQuery = String(args.wallet ?? "").trim();
      if (!walletQuery) throw new Error("wallet (name or address) required");
      const dir = await readDirectory(dest);
      const found = findWalletByNameOrAddress(dir, walletQuery);
      if (!found) throw new Error(`no wallet matches '${walletQuery}'`);

      const meta = { ...found.meta, access: { ...found.meta.access, agents: [...found.meta.access.agents] } };

      if (name === "wallet_grant") {
        const grantee = String(args.agent_id ?? "").trim();
        if (!grantee) throw new Error("agent_id required");
        if (meta.access.mode === "creator-only") meta.access.mode = "specific";
        if (!meta.access.agents.includes(grantee)) meta.access.agents.push(grantee);
      } else if (name === "wallet_revoke") {
        const grantee = String(args.agent_id ?? "").trim();
        if (!grantee) throw new Error("agent_id required");
        meta.access.agents = meta.access.agents.filter((a) => a !== grantee);
      } else {
        const mode = String(args.mode ?? "") as WalletAccessMode;
        if (mode !== "creator-only" && mode !== "specific" && mode !== "all") {
          throw new Error(`invalid mode '${mode}'`);
        }
        meta.access.mode = mode;
      }

      await writeWalletAsOperator(found.address, meta, dest);
      return {
        content: [{
          type: "text",
          text: `Updated ${found.address} (${meta.name}). New access: mode=${meta.access.mode}, agents=[${meta.access.agents.join(", ")}].`,
        }],
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

// ----- Boot -----

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[wallet] MCP server connected (v0.8.0)");
}

main().catch((e) => {
  console.error("[wallet] fatal:", e);
  process.exit(1);
});
