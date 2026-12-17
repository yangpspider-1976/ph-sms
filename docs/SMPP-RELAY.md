# SMPP relay (Bliply)

Bliply accepts messages only over SMPP, and only from a whitelisted fixed IP
address. The platform runs on serverless hosting with no fixed address and no
long-lived connections, so it cannot talk to Bliply directly.

The relay in [`relay/`](../relay) bridges the two. It is a small Node process
on a server with a static IP. It keeps one SMPP connection open to Bliply. The
platform hands it messages over HTTPS, and it sends delivery receipts back to
the platform, signed.

```
platform (Vercel)  --HTTPS POST /messages-->  relay (static IP)  --SMPP-->  Bliply
platform  <--signed POST /api/webhooks/sms--  relay  <--deliver_sm (receipts)--
```

The relay stores no phone numbers and no message text. It keeps only the
platform's message key, Bliply's message ids, and receipt states, for 7 days.

## What the platform does with Bliply

Set `SMS_PROVIDER=bliply` and the platform uses
[`BliplySmsProvider`](../src/server/providers/bliply.ts). It differs from the
generic partner in these ways:

| | Behaviour |
|---|---|
| Emoji | Refused in the composer, templates and quotes ("emoji not supported"). Bliply does not carry them |
| Korean, Filipino accents and other non-GSM text | Allowed as Unicode (70/67 characters a part) while `BLIPLY_SUPPORTS_UNICODE=true` |
| Promotional sending hours | 7:00 AM to 9:00 PM Manila time by default (Admin → Settings). A promotional send outside them is refused at quote time. A campaign still running at 9 PM pauses and resumes at 7 AM |
| Transactional messages | Not limited by the hours |
| Message length | Up to 6 parts |
| Bliply refuses an accepted message (REJECTD receipt) | The customer is refunded for it automatically |
| Bliply reports our balance is empty (error 007) | The `provider_balance` health check fails and raises a critical alert |
| No receipt arrives | After 72 hours (Admin → Settings) the message shows delivery "not available" instead of waiting forever. Bliply does not resend receipts lost while the connection was down |

## The relay's HTTP interface

Every request except `/health` needs `Authorization: Bearer <RELAY_API_TOKEN>`.

`POST /messages` with `{ "key", "to", "from", "text" }`:

- `key` is the platform's stable message key. A repeated key never sends
  twice. A key already accepted gets the same answer again, and a key whose
  outcome is unknown gets `UNKNOWN`. Only a key Bliply refused is tried
  again.
- `to` is `639XXXXXXXXX` (a leading `+` is removed).
- The answer is one of:
  - `{ outcome: "ACCEPTED", reference, parts }`
  - `{ outcome: "REJECTED", commandStatus, code, message, retryable }`
  - `{ outcome: "UNKNOWN", code, message }`

`UNKNOWN` means the message may have gone out: no answer from Bliply, a
system error, or a failure after part 1 of a long message. The platform never
resends those automatically.

`GET /messages/:key` returns what happened to an earlier key.

`GET /health` returns `{ ok, bound, lastBindError, receiptsWaiting,
unmatchedReceipts }`. Point an uptime monitor at it. Alert if `bound` stays
false or `receiptsWaiting` keeps growing.

Receipts go to `RELAY_DELIVERY_URL` as JSON:
`{ eventId, reference, stat, err, doneDate }`. They carry two headers:

- `x-relay-timestamp`: Unix seconds
- `x-relay-signature`: `sha256=` + HMAC-SHA256(`RELAY_SIGNING_SECRET`,
  `"<timestamp>.<body>"`)

The platform refuses a receipt with a bad signature, or more than 5 minutes
old. A long message produces one receipt, sent once every part has a final
state. A receipt the platform does not answer with 2xx is retried, with
backoff of up to 10 minutes, for 7 days.

## Server

Any small Linux VPS with a **static public IPv4** will do; 1 vCPU and 1 GB is
plenty. Bliply has to whitelist that IP, and SMPP has no TLS, so pick a host
whose IP will not change. Pick one in or near the Philippines if offered.

1. Install Node 24 (it runs the TypeScript files directly) and Caddy.
2. Create a user and folders:
   ```sh
   sudo useradd --system --home /opt/sms-relay sms-relay
   sudo mkdir -p /opt/sms-relay /var/lib/sms-relay /etc/sms-relay
   sudo chown sms-relay /var/lib/sms-relay
   ```
3. Copy the `relay/` folder into `/opt/sms-relay/`. It has no npm
   dependencies.
4. Copy `relay/relay.env.example` to `/etc/sms-relay/relay.env` and fill it
   in. Then run:
   ```sh
   sudo chown root:sms-relay /etc/sms-relay/relay.env
   sudo chmod 640 /etc/sms-relay/relay.env
   ```
   Generate the token and the secret with `openssl rand -hex 32`. Never put
   Bliply's system ID or password in the repository, a chat, or a ticket.
5. Add `/etc/systemd/system/sms-relay.service`:
   ```ini
   [Unit]
   Description=SMS SMPP relay
   After=network-online.target
   Wants=network-online.target

   [Service]
   User=sms-relay
   WorkingDirectory=/opt/sms-relay
   Environment=RELAY_ENV_FILE=/etc/sms-relay/relay.env
   ExecStart=/usr/bin/node /opt/sms-relay/main.ts
   Restart=always
   RestartSec=5
   # Lets it unbind cleanly before being killed.
   TimeoutStopSec=30
   NoNewPrivileges=true
   ProtectSystem=strict
   ReadWritePaths=/var/lib/sms-relay

   [Install]
   WantedBy=multi-user.target
   ```
   Then run `sudo systemctl enable --now sms-relay`, and read the logs with
   `journalctl -u sms-relay -f`.
6. Point a DNS name (for example `relay.<your domain>`) at the server. Then
   add to `/etc/caddy/Caddyfile`:
   ```
   relay.example.com {
       reverse_proxy 127.0.0.1:8080
   }
   ```
   Caddy gets and renews the HTTPS certificate on its own.
7. Firewall: allow inbound 22 (SSH, ideally from your own address only), 80
   and 443. Nothing else needs to be open. The SMPP connection is outbound.
8. Send Bliply the server's IP address for whitelisting.

## Platform settings

On the platform (Vercel → Settings → Environment Variables):

```
APP_MODE=LIVE                      # or PARTNER_SANDBOX for a first trial
SMS_PROVIDER=bliply
PARTNER_SMS_BASE_URL=https://relay.example.com
PARTNER_SMS_API_KEY=<same value as RELAY_API_TOKEN>
PARTNER_SMS_WEBHOOK_SECRET=<same value as RELAY_SIGNING_SECRET>
BLIPLY_SUPPORTS_UNICODE=true
```

Leave the demo in `MOCK` mode. A MOCK deployment always uses the mock
provider, whatever `SMS_PROVIDER` says.

## First tests (to your own phone)

Run these before any customer sends:

1. `GET https://relay.example.com/health` shows `"bound": true`.
2. Send a short plain message. It arrives, and the campaign shows
   **Delivered** within a minute or two.
3. **Charset test:** send `Test @ $ _ £ € { } [ ] ~ \ ^ |`. Every character
   should arrive unchanged. If `@`, `_` or `$` come out wrong, set
   `SMPP_GSM_CHARSET=ascii`, restart, and send it again.
4. Send a message over 160 characters. It should arrive as one message in the
   right order.
5. Send a Korean or accented message (`Salamat po — 감사합니다`). If it
   arrives garbled, set `BLIPLY_SUPPORTS_UNICODE=false`. The composer will
   then refuse non-GSM text.
6. Check that the sender name shows as the approved name.
7. Stop the relay for a minute (`systemctl stop sms-relay`), then start it.
   `/health` should show it bound again, with nothing lost from the queue.

## Running it

- **Restarting is safe.** It unbinds cleanly. Receipts not yet passed on are
  kept on disk and sent after the restart.
- **Receipts lost during a disconnection** are not resent by Bliply. Those
  messages show "not available" after the cutoff. That is expected, not a
  fault.
- **Throttling:** when Bliply says "throttled", the relay waits 1, 2, 4 and
  then 8 seconds before trying again. If it still fails, the platform retries
  later. Lower `SMPP_TPS` if it happens often.
- **`unmatchedReceipts` above 0** for a long time usually means another
  system shares the same Bliply account. That is harmless, but worth knowing.
- **Back-up:** `/var/lib/sms-relay` holds only short-lived state. Losing it
  loses only receipts not yet passed on.

## Testing locally

`relay/fake-smsc.ts` is a scripted SMPP server. The last four digits of the
number choose what happens:

| Last digits | Result |
|---|---|
| `0001` | Invalid destination |
| `0002` | No answer |
| `0004` | Undelivered |
| `0007` | Refused, balance |
| `0013` | Refused, blocked number |
| `0058` | Throttled once |
| `0099` | Never sends a receipt |
| anything else | Delivered |

`npx vitest run relay src/server/providers/bliply.test.ts` runs the relay
against it, and the platform against both.

## Still open with Bliply

The code assumes these until Bliply answers. Each is one setting or one line
to change:

- whether one account can hold many sender names (one per client)
- whether a refused (REJECTD) message is billed. The platform refunds the
  customer either way
- whether Unicode (Korean) is supported on every network
- the agreed sending rate (`SMPP_TPS`)
- prices
