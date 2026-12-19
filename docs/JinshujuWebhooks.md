# Jinshuju Multi-Tenant Webhook Routing (Hookdeck)

See Also: [Deployment.md](Deployment.md)

## Overview

Multiple white-label Yuantu deployments (`yuantu`, `ustc`, `xhef`, `demo`,
`x`, `yqd`, `sylp`) share a single set of Jinshuju (金数据) forms for uploads,
exams, and project applications. Because each Jinshuju form only pushes to a
single webhook URL, Yuantu embeds the tenant name (`WhiteLabel`) as the first
comma-separated segment of `entry.x_field_1` (see `encodeXField()` in
`src/api/jinshuju.ts`):

```text
<whiteLabel>,<userUrl>,<userId>,<timestamp>[,<extraFields>...],<hmac>
```

Previously, a Pipedream Workflows HTTP trigger parsed `entry.x_field_1` and
forwarded each submission to the corresponding tenant's endpoint:

```text
https://<tenant-domain>/api/v1/webhooks.<WEBHOOK_TOKEN>.jinshuju
```

With Pipedream Workflows being turned down, Yuantu replaces it with
**[Hookdeck Event Gateway](https://hookdeck.com)** (free **Developer** plan).

```mermaid
flowchart LR
    J["Jinshuju shared forms"] -->|"POST JSON (200 OK)"| S["Hookdeck Source: jinshuju"]
    S -->|"x_field_1 startsWith yuantu,"| T1["yuantuapp.com"]
    S -->|"x_field_1 startsWith ustc,"| T2["ustc.yuantuapp.com"]
    S -->|"x_field_1 startsWith xhef,"| T3["yuantu.xhef.org"]
    S -->|"x_field_1 startsWith demo,"| T4["demo.yuantuapp.com"]
    S -->|"x_field_1 startsWith x,"| T5["x.yuantuapp.com"]
    S -->|"x_field_1 startsWith yqd,"| T6["yqd.songdingchina.org"]
    S -->|"x_field_1 startsWith sylp,"| T7["sylp.songdingchina.org"]
```

## Why Hookdeck Event Gateway

- **Always free (no credit card required):** The Developer plan is permanently
  `$0/month` and includes 10,000 delivered events/month (automatic retries do
  not consume extra event quota), 100,000 discarded requests/month, unlimited
  connections, and 3-day event log retention.
- **Protects Jinshuju from auto-disabling webhooks:** Jinshuju requires an HTTP
  `2XX` response within **2 seconds** and stops pushing form webhooks after 6
  consecutive failures until re-saved manually (see [Jinshuju webhook
  docs](https://open.jinshuju.net/webhook/configuration/)). Hookdeck responds
  `200 OK` immediately upon ingesting the request into a durable queue and
  delivers asynchronously, so a slow or restarting tenant never disables shared
  forms for other tenants.
- **Built-in routing, retries, replay, and alerts:** Routing is declarative
  (one Source fanned out to one filtered Connection per tenant) with zero
  custom code to deploy or host. Failed deliveries are retried automatically,
  trigger email alerts, and can be inspected or replayed from the dashboard.
- **No DNS changes and reachable from mainland China:** Jinshuju's webhook
  servers run in mainland China, where default serverless domains such as
  `*.workers.dev`, `*.pages.dev`, `*.vercel.app`, and `*.run.app` are commonly
  DNS-poisoned or blocked. Hookdeck's `https://hkdk.events/<id>` URL works out
  of the box without migrating `yuantuapp.com` DNS records.

> **Free-tier limits to keep in mind:** The Developer plan supports 1 dashboard
> user (use a shared ops account if needed), 10,000 delivered events/month, and
> 3-day log retention. A request that matches 1 of 7 tenant connections counts
> as 1 delivered event and 0 discarded requests.

## Prerequisites

1. A free Hookdeck account at https://hookdeck.com (select the **Developer**
   plan; no credit card is required).
1. Each tenant's `WEBHOOK_TOKEN` from `~/app/.env.<white_label>` on the
   production hosts (see `.env.template`).
1. **Important note for `xhef`:** Use `https://yuantu.xhef.org` rather than
   `https://xhef.yuantuapp.com`. In `nginx.host0.conf`, `xhef.yuantuapp.com`
   returns HTTP `301` to `yuantu.xhef.org`, which breaks `POST` webhook
   delivery.

## Step 1: Create the Hookdeck Project and Enable Alerts

1. Sign up or log in at https://hookdeck.com and open your project (or create a
   dedicated project such as `yuantu-prod`).
1. Go to **Project Settings** > **Notifications** and confirm **Email
   Notifications** is enabled so failed deliveries trigger email alerts
   (replacing Pipedream's `error_notification: true`).
1. Under **Issues** > **Issue Triggers**, keep the default **Delivery** issue
   trigger enabled (alerts on delivery failures for all connections).

## Step 2: Configure the Source, Destinations, and Connections

You can configure Hookdeck automatically with the included script (recommended)
or manually in the Hookdeck Dashboard.

### Option A (Recommended): Automated Setup Script

1. Copy the routes template to a local, gitignored file and restrict its
   permissions:

   ```bash
   cp tools/jinshujuWebhookRoutes.template.json tools/jinshujuWebhookRoutes.json
   chmod 600 tools/jinshujuWebhookRoutes.json
   ```

1. Edit `tools/jinshujuWebhookRoutes.json` and replace each `<TOKEN>`
   placeholder with that tenant's `WEBHOOK_TOKEN`:

   ```json
   {
     "yuantu": "https://yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
     "ustc": "https://ustc.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
     "xhef": "https://yuantu.xhef.org/api/v1/webhooks.<TOKEN>.jinshuju",
     "demo": "https://demo.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
     "x": "https://x.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju",
     "yqd": "https://yqd.songdingchina.org/api/v1/webhooks.<TOKEN>.jinshuju",
     "sylp": "https://sylp.songdingchina.org/api/v1/webhooks.<TOKEN>.jinshuju"
   }
   ```

   Never commit `tools/jinshujuWebhookRoutes.json` (it is ignored via
   `tools/.gitignore`).

1. Validate the file locally without calling Hookdeck:

   ```bash
   yarn setup-hookdeck-jinshuju --dry-run
   ```

1. Copy your Hookdeck project API key from **Project Settings** > **Secrets** >
   **API Key**, then run the sync script (the script is idempotent and can be
   re-run safely):

   ```bash
   HOOKDECK_API_KEY=<YOUR_HOOKDECK_API_KEY> yarn setup-hookdeck-jinshuju
   ```

1. Copy the printed **Source URL** (`https://hkdk.events/<id>`). You will paste
   this URL into Jinshuju in Step 3.

### Option B: Manual Setup in the Hookdeck Dashboard

1. Open **Connections** and create the shared Source:
   - **Name**: `jinshuju`
   - **Type**: `Webhook`
   - **Allowed HTTP Methods**: `POST`
1. Create one HTTP Destination and one Connection from `jinshuju` for each
   white-label tenant in the table below:

   | Tenant | Connection / Destination | Destination URL | Body Filter `$startsWith` |
   | --- | --- | --- | --- |
   | `yuantu` | `jinshuju-yuantu` | `https://yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju` | `yuantu,` |
   | `ustc` | `jinshuju-ustc` | `https://ustc.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju` | `ustc,` |
   | `xhef` | `jinshuju-xhef` | `https://yuantu.xhef.org/api/v1/webhooks.<TOKEN>.jinshuju` | `xhef,` |
   | `demo` | `jinshuju-demo` | `https://demo.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju` | `demo,` |
   | `x` | `jinshuju-x` | `https://x.yuantuapp.com/api/v1/webhooks.<TOKEN>.jinshuju` | `x,` |
   | `yqd` | `jinshuju-yqd` | `https://yqd.songdingchina.org/api/v1/webhooks.<TOKEN>.jinshuju` | `yqd,` |
   | `sylp` | `jinshuju-sylp` | `https://sylp.songdingchina.org/api/v1/webhooks.<TOKEN>.jinshuju` | `sylp,` |

   Note the trailing comma in every `$startsWith` value (e.g., `"x,"` vs
   `"xhef,"`) so prefixes never collide.

1. For each Destination, configure:
   - **Destination Type**: `HTTP`
   - **HTTP Method**: `POST`
   - **Disable Path Forwarding**: Enabled (`path_forwarding_disabled: true`)
1. For each Connection, add two rules:
   - **Filter rule (Body)**:
     ```json
     {
       "entry": {
         "x_field_1": {
           "$startsWith": "<tenant>,"
         }
       }
     }
     ```
   - **Retry rule**:
     - **Strategy**: `Exponential`
     - **Interval**: `30` seconds (`30000` ms)
     - **Count**: `5`
     - **Response Status Codes**: `>=500`

     > **Why this retry policy:** Yuantu's `validateAndDecodeXField()` rejects
     > payloads whose `x_field_1` timestamp is older than 30 minutes. Five
     > exponential retries starting at 30s (`30s`, `60s`, `120s`, `240s`,
     > `480s`, ~15.5 minutes total) recover transient restarts within that
     > window, and restricting retries to `>=500` avoids retrying invalid `4xx`
     > requests.

1. Copy the Source URL (`https://hkdk.events/<id>`) from the `jinshuju` source
   card.

## Step 3: Update Shared Jinshuju Forms

Update the webhook URL on every shared multi-tenant Jinshuju form (the forms
that pass `x_field_1` via `getJinshujuXField()`):

| Form ID | Purpose |
| --- | --- |
| `Bz3uSO` | User profile photo upload |
| `nhFsf1` | User / project video upload |
| `zF1xqk` | Project reference material upload |
| `w02l95` | Mentee interviewer exam (`/study/interview`) |
| `wqPdKE` | Handbook exam (`/study/handbook`) |
| `nsnx4G` | Comms exam (`/study/comms`) |
| `j6iUMC` | Project application (`/projects/[id]`) |

For each form in Jinshuju:

1. Open the form and go to **设置** > **数据推送**.
1. Under **将数据以 JSON 格式发送给第三方**, replace the old Pipedream URL
   with the Hookdeck Source URL (`https://hkdk.events/<id>`).
1. Click **保存**.

> **Note:** Single-tenant application forms (`FBTWTe`, `S74k0V`, `Z82u8w`,
> `OzuvWD`) do not include `x_field_1` and should continue pointing directly to
> their target Yuantu instance's `/api/v1/webhooks.<WEBHOOK_TOKEN>.jinshuju`
> URL rather than Hookdeck.

## Step 4: Verify End-to-End

1. Send a synthetic routing smoke test targeting `demo`:

   ```bash
   curl -i -X POST "https://hkdk.events/<YOUR_SOURCE_ID>" \
     -H "Content-Type: application/json" \
     -d '{"form":"Bz3uSO","entry":{"x_field_1":"demo,test,1,0,invalid","field_1":["https://example.com/a.jpg"]}}'
   ```

   - Hookdeck should immediately respond `HTTP/2 200`.
   - In the Hookdeck Dashboard under **Requests**, verify that only
     `jinshuju-demo` created an event and the other 6 connections recorded
     `FILTERED` (ignored).
   - Under **Events**, verify that `demo.yuantuapp.com` received the `POST`
     request and returned HTTP `400` (`Invalid HMAC in x_field_1`). An HTTP
     `400` (not `404`) confirms both Hookdeck routing and `WEBHOOK_TOKEN`
     matching succeeded without mutating database state.
1. Perform one real form submission on `demo.yuantuapp.com` (for example,
   uploading a profile photo) and confirm Hookdeck shows HTTP `200` and the
   profile updates in Yuantu.
1. Repeat a quick check on production tenants as needed, then delete the old
   Pipedream workflow once all shared Jinshuju forms point to Hookdeck.

## Ongoing Maintenance

- **Adding a new white-label tenant:** Add the tenant to `WHITE_LABELS` in
  `src/shared/WhiteLabel.ts` and `tools/jinshujuWebhookRoutes.template.json`,
  add the real URL to your local `tools/jinshujuWebhookRoutes.json`, and re-run
  `HOOKDECK_API_KEY=<key> yarn setup-hookdeck-jinshuju`.
- **Rotating a tenant's `WEBHOOK_TOKEN`:** Update `WEBHOOK_TOKEN` in the
  tenant's `~/app/.env.<white_label>`, restart its container, update the token
  in `tools/jinshujuWebhookRoutes.json`, and re-run
  `HOOKDECK_API_KEY=<key> yarn setup-hookdeck-jinshuju` (or edit the
  Destination URL directly in the Hookdeck Dashboard).
- **Inspecting or replaying failed deliveries:** Open **Issues** or **Events**
  in the Hookdeck Dashboard to inspect response errors and click **Retry** once
  a tenant recovers. Note that manual retries more than 30 minutes after the
  user opened the form will fail Yuantu's `x_field_1` timestamp check; for
  those, inspect the captured payload in Hookdeck and apply the update
  manually if needed.
- **Unmatched requests:** Submissions with a missing or unknown tenant in
  `x_field_1` appear under **Requests** as discarded requests so they can be
  inspected without triggering retries or disabling Jinshuju webhooks.
