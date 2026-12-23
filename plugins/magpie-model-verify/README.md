# Model verification for Magpie

This Bun community plugin checks which model answers on a Magpie route. Each check is one run of the [`lmfpd@latest`](https://www.npmjs.com/package/lmfpd) CLI ([Dubias](https://github.com/Ikaleio/dubias)). The plugin **never changes routing**.

lmfpd writes the prompts, collects the samples, retries and scores. The plugin picks the expected model, forwards the requests through Magpie, applies a 95% threshold, keeps history and runs the schedule.

## Install

Use Magpie with Bun community plugins and page service support. lmfpd needs Bun 1.5.0 or later, which is the runtime Magpie starts plugins with. There is nothing to build. Keep the installed folder in place.

For a local gateway, run as the Magpie user:

```sh
magpie plugin add "$PWD/plugins/magpie-model-verify"
```

For Docker, persist `/config` and use a fresh destination. This example assumes a container named `magpie` with the CLI on its path:

```sh
docker cp plugins/magpie-model-verify magpie:/config/magpie-model-verify &&
docker exec -it magpie magpie plugin add /config/magpie-model-verify
```

Enable the plugin and at least one text chat model in Magpie, then open **Model verification** in the sidebar. Leave loopback port `46783` unpublished; Magpie web proxies the page.

## lmfpd updates

The plugin runs `bun add lmfpd@latest` in its state directory when it starts, on **Refresh**, and before a check if the last update is over an hour old. If an update fails, the page shows the error and checks continue with the installed version. Each check records the version and bank it used.

**This runs newly published npm code as the Magpie user**, without a pinned version or hash. The process gets no Magpie keys in its environment, but it can read the files that user can read.

## Check a route

The page groups routes by provider and puts providers with a mismatch or a failed check first. It lists the text models picked in Magpie's provider settings on enabled accounts, by concrete route. Groups and bare aliases are not checked. Open a checked route for the closest models and its earlier runs. Checks started while another one runs are queued in the page.

**Check** is available when lmfpd's bank has the route's model. The match is exact on the last part of the route ID, ignoring case and one `@` parameter: `claude-opus-5-5` matches `claude-opus-5.5` and `grok-4.7@500k` matches `grok-4.7`, but `grok-4.7-build` matches nothing.

A check asks for three lists of about 300 numbers and retries each failed one once, so it sends **three to six billable requests**. There is no output limit, and reasoning tokens and prompts injected by the provider are billed too. If the bank has no samples at default effort, the check requests the lowest effort that it does have.

Magpie must report exactly one successful attempt on the requested route for each reply. Fallbacks are rejected. That confirms the path through the gateway, not the model behind it.

## Schedule and budget

**Check daily** is off by default. When it is on, every selected route with a reference is checked once a day. A scheduled check starts only if six more calls stay within 100 a day, counted from midnight UTC. Failed and manual calls count toward it, but it never blocks a manual check.

## Results

| Result | Meaning |
| --- | --- |
| Consistent | The expected model ranks first with at least 95% confidence. |
| Mismatch | Another model ranks first with at least 95% confidence. Stays visible until a decisive retest or for 48 hours. |
| Suspicious | The replies do not look like numbers chosen by a language model. |
| Unknown | Fewer than three usable replies, or confidence below 95%. |
| Error | No usable reply, or lmfpd failed. |
| Stale | The result is at least 48 hours old. |

Confidence is relative to the models in the bank. A model outside it can resemble one inside, and one round cannot prove identity.

## Data

Magpie stores `model-verify-data/` beside `gateway.json` (typically `/config/magpie/` in Docker). Keep it private. `monitor.sqlite` holds settings, usage, history and scores, never prompts or replies. `summary.json` contains status only. `lmfpd/` is the installed CLI, about 60 MB, and can be deleted while Magpie is stopped.

Upgrading from 0.5 keeps the history. Older runs show their saved result without details. The old schedule is not carried over, because it covered much cheaper checks.

## Test

```sh
bun test --timeout 30000
```

The tests use a mock gateway and make no model calls. To include the test that runs the real CLI, use Bun 1.5.0 or later and point `MAGPIE_VERIFY_TEST_LMFPD` at a directory where `lmfpd` is installed.
