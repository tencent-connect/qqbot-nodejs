# SDK capability verification

Runs the SDK against the real QQ Open Platform and reports pass / fail / skip per capability.

## Run

```bash
export QQBOT_APP_ID="..."
export QQBOT_APP_SECRET="..."
export QQBOT_TARGET_OPENID="..."

npm run example:verify 2>&1 | tee /tmp/qqbot-sdk-verify.log
```

Optional:

```bash
export QQBOT_GROUP_OPENID="..."          # group checks
export QQBOT_SEND_MARKDOWN=1             # proactive markdown check
export QQBOT_TEST_MEDIA_URL="https://..." # URL upload check
export QQBOT_LARGE_FILE_MB=200           # large chunked upload
export QQBOT_WEBHOOK_PORT=18080          # webhook startup check
export QQBOT_RATE_LIMIT_PROBE=1          # real 429 probe (opt-in)
export QQBOT_SKIP_MEDIA=1                # skip media checks
export QQBOT_SKIP_LARGE=1                # skip large-file checks
```

Filter checks:

```bash
export QQBOT_VERIFY_ONLY=media,stream
```

Write a JSON report:

```bash
export QQBOT_VERIFY_JSON=/tmp/qqbot-sdk-verify.json
```

## Inbound commands

Some APIs are passive and must be triggered by an inbound message. Send these to the bot while the verifier runs:

| Command | Verifies |
|---|---|
| `md` | Markdown message |
| `button` | Markdown inline keyboard + `INTERACTION_CREATE` + `acknowledgeInteraction` |
| `wakeup` | `sendWakeup()` with an inbound target |
| `stream:hello` | C2C streaming + DONE frame |
| any group message | group receive + passive reply |

## Capability matrix

| Category | Checks |
|---|---|
| lifecycle | Token, Gateway READY, Gateway restart |
| messaging | text, raw message, typing indicator, group echo, wakeup, API Gateway |
| stream | streaming frames + DONE |
| media | image buffer, `srvSendMsg=true`, Markdown image upload/list/delete, URL upload, large chunked upload, large `fileData`, upload cancellation |
| interaction | Markdown button message, button click + acknowledge |
| resilience | timeout classification, caller abort, rate-limit probe, log redaction |
| transport | Webhook startup (optional) |

Checks that need unavailable input are reported as `skip`, not `fail`.
